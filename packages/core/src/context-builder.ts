import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import {
  isProtectedPath,
  normalizeWorkerPath,
  redactSecrets,
  type DecisionRecord,
  type PlanRecord,
  type StoredContextRecord,
  type TaskRecord,
} from '@triad/contracts';
import type { TriadRepository } from './ports.js';

export interface ContextPacketItem {
  readonly id: string;
  readonly kind: string;
  readonly title: string;
  readonly revision: number;
  readonly verificationStatus: string;
  readonly sourceCommit: string | null;
  readonly content: string;
}

export interface ContextPacket {
  readonly packetHash: string;
  readonly missionId: string;
  readonly taskId: string;
  readonly planRevision: number;
  readonly decisionWatermark: Record<string, number>;
  readonly createdAt: string;
  readonly charCount: number;
  readonly maxChars: number;
  readonly included: ContextPacketItem[];
  readonly fileExcerpts: Array<{ path: string; excerpt: string }>;
  readonly omittedRefs: Array<{ id: string; title: string; kind: string }>;
  readonly renderedText: string;
}

const KIND_WEIGHT: Record<string, number> = {
  decision: 100,
  contract: 95,
  requirement: 90,
  test: 70,
  artifact: 65,
  research: 50,
  note: 30,
};

function realpathNative(p: string): string {
  return typeof realpathSync.native === 'function' ? realpathSync.native(p) : realpathSync(p);
}

/** Ensures a hinted file path has no symlink segments and stays canonically inside `realRoot`. */
function resolveSafeHintFile(
  realRoot: string,
  rawHint: string,
): { rel: string; full: string } | null {
  const norm = normalizeWorkerPath(rawHint);
  if (!norm) return null;
  const parts = norm.split('/');
  let current = realRoot;
  for (let i = 0; i < parts.length; i += 1) {
    current = join(current, parts[i] ?? '');
    let st;
    try {
      st = lstatSync(current);
    } catch {
      return null;
    }
    if (st.isSymbolicLink()) return null;
    if (i < parts.length - 1 && !st.isDirectory()) return null;
    if (i === parts.length - 1 && !st.isFile()) return null;
  }
  let realCandidate: string;
  try {
    realCandidate = realpathNative(current);
  } catch {
    return null;
  }
  const rel = relative(realRoot, realCandidate);
  if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) {
    return null;
  }
  const canonRel = rel.split(sep).join('/');
  if (isProtectedPath(canonRel) || !normalizeWorkerPath(canonRel)) {
    return null;
  }
  return { rel: canonRel, full: realCandidate };
}

function escapeFence(text: string): string {
  // Neutralize triple-backtick fences so excerpts/records cannot break out of their block.
  return text.replace(/`{3,}/g, (match) => match.replaceAll('`', '\\`'));
}

function scoreRecord(rec: StoredContextRecord, task: TaskRecord): number {
  let score = KIND_WEIGHT[rec.kind] ?? 20;
  if (rec.verificationStatus === 'verified') score += 50;
  else if (rec.verificationStatus === 'proposed') score += 5;
  else score -= 100;

  if (rec.taskId && task.dependencies.includes(rec.taskId)) {
    score += 40;
  }
  const lower = `${rec.title} ${rec.bodyOrPath}`.toLowerCase();
  for (const hint of task.fileOwnershipHints) {
    if (lower.includes(hint.toLowerCase())) {
      score += 25;
    }
  }
  score += Math.min(10, rec.revision);
  return score;
}

export function buildContextPacket(params: {
  repo: TriadRepository;
  projectId: string;
  repoRootPath: string;
  missionId: string;
  plan: PlanRecord;
  task: TaskRecord;
  decisions: DecisionRecord[];
  maxChars: number;
}): ContextPacket {
  const { repo, projectId, repoRootPath, missionId, plan, task, decisions, maxChars } = params;
  const safeMaxChars = Math.max(0, maxChars);

  // Latest verified decision watermark (key -> max revision)
  const decisionWatermark: Record<string, number> = {};
  for (const d of decisions) {
    decisionWatermark[d.key] = Math.max(decisionWatermark[d.key] ?? 0, d.revision);
  }

  const headerSection = [
    `# Triad Scoped Context Packet`,
    `- Mission: ${missionId} (Approved Plan Revision: ${plan.revision})`,
    `- Task: ${task.id} — ${task.title}`,
    `- Objective: ${task.objective}`,
    `- Acceptance Criteria:\n${task.acceptanceCriteria.map((c) => `  - ${c}`).join('\n')}`,
    `- Dependencies: ${task.dependencies.length > 0 ? task.dependencies.join(', ') : 'none'}`,
    `- Protected Paths Policy: NEVER read or edit .env, SSH keys, credential caches, or files outside your assigned worktree.`,
  ].join('\n');

  let remainingBudget = Math.max(0, safeMaxChars - headerSection.length - 8);

  const decisionLines: string[] = [];
  if (decisions.length > 0 && remainingBudget > 80) {
    const decisionCap = Math.floor(remainingBudget * 0.35);
    let dUsed = 0;
    for (const d of decisions) {
      const line = `- [${d.key}@v${d.revision}] ${redactSecrets(d.question)} -> ${redactSecrets(d.choice)} (${redactSecrets(d.rationale)})`;
      if (dUsed + line.length + 1 > decisionCap && decisionLines.length > 0) break;
      if (dUsed + line.length + 1 > remainingBudget) break;
      decisionLines.push(line);
      dUsed += line.length + 1;
    }
    if (decisionLines.length > 0) {
      remainingBudget = Math.max(
        0,
        remainingBudget - (`## Authoritative Decisions (L1)\n`.length + dUsed + 2),
      );
    }
  }

  // Reserve 20% of the remaining budget for task-specific file excerpts.
  const excerptBudget = Math.floor(remainingBudget * 0.2);
  const recordBudget = Math.max(0, remainingBudget - excerptBudget);

  // Gather mission context records + verified cross-mission FTS5 matches, dedupe by sha256.
  const missionRecords = repo.listContextRecords(missionId, undefined, false);
  const ftsQuery = `${task.title} ${task.objective} ${task.fileOwnershipHints.join(' ')}`;
  const ftsMatches = repo
    .searchContextRecords(projectId, ftsQuery, 15)
    .filter((rec) => rec.missionId === missionId || rec.verificationStatus === 'verified');

  const deduped = new Map<string, StoredContextRecord>();
  for (const rec of [...missionRecords, ...ftsMatches]) {
    if (rec.verificationStatus === 'rejected' || rec.verificationStatus === 'superseded') {
      continue;
    }
    if (!deduped.has(rec.sha256)) {
      deduped.set(rec.sha256, rec);
    }
  }

  const ranked = [...deduped.values()].sort((a, b) => scoreRecord(b, task) - scoreRecord(a, task));

  const included: ContextPacketItem[] = [];
  const omittedRefs: Array<{ id: string; title: string; kind: string }> = [];
  let usedChars = 0;

  for (const rec of ranked) {
    const safeTitle = escapeFence(redactSecrets(rec.title));
    const safeBody = escapeFence(redactSecrets(rec.bodyOrPath));
    const entrySize = safeTitle.length + safeBody.length + rec.id.length + 80;
    if (usedChars + entrySize <= recordBudget) {
      included.push({
        id: rec.id,
        kind: rec.kind,
        title: safeTitle,
        revision: rec.revision,
        verificationStatus: rec.verificationStatus,
        sourceCommit: rec.sourceCommit ?? null,
        content: safeBody,
      });
      usedChars += entrySize;
    } else if (omittedRefs.length < 30) {
      omittedRefs.push({ id: rec.id, title: safeTitle.slice(0, 120), kind: rec.kind });
    }
  }

  // Gather bounded safe file excerpts from ownership hints
  const fileExcerpts: Array<{ path: string; excerpt: string }> = [];
  let excerptUsed = 0;
  let realRoot: string | null = null;
  if (existsSync(repoRootPath)) {
    try {
      realRoot = realpathNative(repoRootPath);
    } catch {
      realRoot = null;
    }
  }
  if (realRoot) {
    for (const hint of task.fileOwnershipHints) {
      const resolvedHint = resolveSafeHintFile(realRoot, hint);
      if (!resolvedHint) continue;
      try {
        const st = statSync(resolvedHint.full);
        if (!st.isFile() || st.size > 200_000) continue;
        const remaining = excerptBudget - excerptUsed - resolvedHint.rel.length - 32;
        if (remaining <= 120) break;
        const buf = readFileSync(resolvedHint.full);
        if (buf.includes(0)) continue;
        const raw = escapeFence(redactSecrets(buf.toString('utf8')));
        const slice =
          raw.length > remaining ? `${raw.slice(0, remaining)}\n// ...[truncated]` : raw;
        fileExcerpts.push({ path: resolvedHint.rel, excerpt: slice });
        excerptUsed += slice.length + resolvedHint.rel.length + 32;
      } catch {
        // Skip unreadable files
      }
    }
  }

  const sections: string[] = [headerSection];

  if (decisionLines.length > 0) {
    sections.push(`## Authoritative Decisions (L1)\n${decisionLines.join('\n')}`);
  }

  if (included.length > 0) {
    sections.push(
      `## Scoped Context Records\n${included
        .map(
          (i) =>
            `### [${i.id}] (${i.kind} | ${i.verificationStatus} | rev ${i.revision}) ${i.title}\n${i.content}`,
        )
        .join('\n\n')}`,
    );
  }

  if (fileExcerpts.length > 0) {
    sections.push(
      `## Relevant Repository Excerpts\n${fileExcerpts
        .map((f) => `### ${f.path}\n\`\`\`\n${f.excerpt}\n\`\`\``)
        .join('\n\n')}`,
    );
  }

  let renderedText = sections.join('\n\n');
  if (omittedRefs.length > 0) {
    const omittedHeader = `\n\n## Omitted Low-Priority Context References\n`;
    const omittedLines: string[] = [];
    let omittedUsed = omittedHeader.length;
    for (const r of omittedRefs) {
      const line = `- [${r.id}] (${r.kind}) ${r.title}`;
      if (renderedText.length + omittedUsed + line.length + 1 > safeMaxChars) break;
      omittedLines.push(line);
      omittedUsed += line.length + 1;
    }
    if (omittedLines.length > 0) {
      renderedText += `${omittedHeader}${omittedLines.join('\n')}`;
    }
  }
  if (renderedText.length > safeMaxChars) {
    renderedText = renderedText.slice(0, safeMaxChars);
  }

  const packetHash = createHash('sha256').update(renderedText).digest('hex');

  return {
    packetHash,
    missionId,
    taskId: task.id,
    planRevision: plan.revision,
    decisionWatermark,
    createdAt: new Date().toISOString(),
    charCount: renderedText.length,
    maxChars: safeMaxChars,
    included,
    fileExcerpts,
    omittedRefs,
    renderedText,
  };
}

export function checkPacketStaleness(
  packet: Pick<ContextPacket, 'planRevision' | 'decisionWatermark'>,
  currentPlanRevision: number,
  currentDecisions: readonly DecisionRecord[],
): { stale: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (currentPlanRevision !== packet.planRevision) {
    reasons.push(`Plan revision changed from v${packet.planRevision} to v${currentPlanRevision}.`);
  }

  const latestByKey = new Map<string, number>();
  for (const d of currentDecisions) {
    latestByKey.set(d.key, Math.max(latestByKey.get(d.key) ?? 0, d.revision));
  }

  for (const [key, rev] of latestByKey.entries()) {
    const prev = packet.decisionWatermark[key] ?? 0;
    if (rev > prev) {
      reasons.push(`Decision "${key}" updated from v${prev} to v${rev}.`);
    }
  }

  return { stale: reasons.length > 0, reasons };
}
