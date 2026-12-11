import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  isProtectedPath,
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

  // Reserve 20% of the budget for task-specific file excerpts.
  const excerptBudget = Math.floor(maxChars * 0.2);
  const recordBudget = Math.max(1000, maxChars - excerptBudget);

  // Latest verified decision watermark (key -> max revision)
  const decisionWatermark: Record<string, number> = {};
  for (const d of decisions) {
    decisionWatermark[d.key] = Math.max(decisionWatermark[d.key] ?? 0, d.revision);
  }

  // Gather mission context records + FTS5 matches, dedupe by sha256
  const missionRecords = repo.listContextRecords(missionId, undefined, false);
  const ftsQuery = `${task.title} ${task.objective} ${task.fileOwnershipHints.join(' ')}`;
  const ftsMatches = repo.searchContextRecords(projectId, ftsQuery, 15);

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
    const entrySize = rec.title.length + rec.bodyOrPath.length + 80;
    if (usedChars + entrySize <= recordBudget) {
      included.push({
        id: rec.id,
        kind: rec.kind,
        title: rec.title,
        revision: rec.revision,
        verificationStatus: rec.verificationStatus,
        sourceCommit: rec.sourceCommit ?? null,
        content: rec.bodyOrPath,
      });
      usedChars += entrySize;
    } else {
      omittedRefs.push({ id: rec.id, title: rec.title, kind: rec.kind });
    }
  }

  // Gather bounded safe file excerpts from ownership hints
  const fileExcerpts: Array<{ path: string; excerpt: string }> = [];
  let excerptUsed = 0;
  for (const hint of task.fileOwnershipHints) {
    if (isProtectedPath(hint)) continue;
    const candidate = resolve(repoRootPath, hint);
    if (!candidate.toLowerCase().startsWith(resolve(repoRootPath).toLowerCase())) continue;
    if (!existsSync(candidate)) continue;
    try {
      const st = statSync(candidate);
      if (!st.isFile() || st.size > 200_000) continue;
      const remaining = excerptBudget - excerptUsed;
      if (remaining <= 120) break;
      const raw = readFileSync(candidate, 'utf8');
      const slice = raw.length > remaining ? `${raw.slice(0, remaining)}\n// ...[truncated]` : raw;
      fileExcerpts.push({ path: hint, excerpt: slice });
      excerptUsed += slice.length;
    } catch {
      // Skip unreadable files
    }
  }

  const sections: string[] = [
    `# Triad Scoped Context Packet`,
    `- Mission: ${missionId} (Approved Plan Revision: ${plan.revision})`,
    `- Task: ${task.id} — ${task.title}`,
    `- Objective: ${task.objective}`,
    `- Acceptance Criteria:\n${task.acceptanceCriteria.map((c) => `  - ${c}`).join('\n')}`,
    `- Dependencies: ${task.dependencies.length > 0 ? task.dependencies.join(', ') : 'none'}`,
    `- Protected Paths Policy: NEVER read or edit .env, SSH keys, credential caches, or files outside your assigned worktree.`,
  ];

  if (decisions.length > 0) {
    sections.push(
      `## Authoritative Decisions (L1)\n${decisions
        .map((d) => `- [${d.key}@v${d.revision}] ${d.question} -> ${d.choice} (${d.rationale})`)
        .join('\n')}`,
    );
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

  if (omittedRefs.length > 0) {
    sections.push(
      `## Omitted Low-Priority Context References\n${omittedRefs
        .map((r) => `- [${r.id}] (${r.kind}) ${r.title}`)
        .join('\n')}`,
    );
  }

  const renderedText = sections.join('\n\n');
  const packetHash = createHash('sha256').update(renderedText).digest('hex');

  return {
    packetHash,
    missionId,
    taskId: task.id,
    planRevision: plan.revision,
    decisionWatermark,
    createdAt: new Date().toISOString(),
    charCount: renderedText.length,
    maxChars,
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
