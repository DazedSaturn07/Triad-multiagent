import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import {
  redactPayloadSecrets,
  sanitizeStreamText,
  type ExportLocation,
  type MissionDetail,
  type MissionMetrics,
  type Project,
} from '@triad/contracts';
import { projectDataPath } from './project-data.js';

function tableCell(value: string): string {
  return value
    .replaceAll('\\', '\\\\')
    .replaceAll('|', '\\|')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replace(/[\r\n]+/g, ' ');
}

function escapeMd(value: string): string {
  return value
    .replace(/[\r\n]+/g, ' ')
    .replaceAll('\\', '\\\\')
    .replaceAll('`', '\\`')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('[', '\\[')
    .replaceAll(']', '\\]');
}

export function exportMissionReport(params: {
  project: Project;
  detail: MissionDetail;
  format: 'json' | 'md';
  metrics?: MissionMetrics;
}): ExportLocation {
  const { project, detail, format, metrics } = params;
  const exportDir = projectDataPath(project.repoPath, 'exports');
  mkdirSync(exportDir, { recursive: true });

  const safeMission = detail.mission.id.replace(/[^a-zA-Z0-9._-]/g, '-');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const filePath = projectDataPath(
    project.repoPath,
    'exports',
    `mission-${safeMission}-${stamp}-${randomUUID().slice(0, 8)}.${format}`,
  );

  let content: string;
  if (format === 'json') {
    const scrubbed = redactPayloadSecrets({
      exportedAt: new Date().toISOString(),
      project,
      ...detail,
      ...(metrics ? { metrics } : {}),
    });
    content = JSON.stringify(scrubbed, null, 2);
  } else {
    const lines: string[] = [
      `# Triad Mission Report: ${escapeMd(detail.mission.id)}`,
      '',
      `- **Project:** ${escapeMd(project.name)} (\`${escapeMd(project.defaultBranch)}\`)`,
      `- **Status:** ${escapeMd(detail.mission.status)}`,
      `- **Approved Plan Revision:** ${detail.mission.approvedPlanRevision}`,
      `- **Created:** ${detail.mission.createdAt}`,
      `- **Updated:** ${detail.mission.updatedAt}`,
      '',
      '## Prompt',
      '',
      sanitizeStreamText(detail.mission.prompt),
      '',
      '## Tasks',
      '',
      '| Task | Title | Status | Provider | Branch | Base SHA |',
      '|---|---|---|---|---|---|',
      ...detail.tasks.map(
        (t) =>
          `| ${[t.id, t.title, t.status, t.providerPreference, t.branch ?? '-', t.baseSha?.slice(0, 8) ?? '-'].map(tableCell).join(' | ')} |`,
      ),
      '',
      '## Architecture Decisions',
      '',
      ...(detail.decisions.length > 0
        ? detail.decisions.map(
            (d) =>
              `- **${escapeMd(d.key)} (v${d.revision})**: ${escapeMd(d.question)} → **${escapeMd(d.choice)}** — ${escapeMd(d.rationale)} _(by ${escapeMd(d.approver)})_`,
          )
        : ['_No architecture decisions recorded._']),
      '',
      '## Approvals',
      '',
      ...(detail.approvals.length > 0
        ? detail.approvals.map(
            (a) =>
              `- \`${escapeMd(a.action)}\` (${escapeMd(a.status)}) ${a.taskId ? `for ${escapeMd(a.taskId)}` : ''} — resolved by ${escapeMd(a.actor ?? 'pending')}`,
          )
        : ['_No approvals recorded._']),
      '',
      '## Merge Attempts',
      '',
      ...(detail.mergeAttempts.length > 0
        ? detail.mergeAttempts.map(
            (m) =>
              `- Task \`${escapeMd(m.taskId)}\`: **${escapeMd(m.status)}** (before: \`${m.integrationShaBefore.slice(0, 8)}\`, after: \`${m.integrationShaAfter ? m.integrationShaAfter.slice(0, 8) : '-'}\`, conflicts: ${m.conflictFiles.map(escapeMd).join(', ') || 'none'})`,
          )
        : ['_No merge attempts recorded._']),
      '',
      '## Local Metrics',
      '',
      ...(metrics ? formatMetricsMarkdown(metrics) : ['_Metrics not computed._']),
      '',
      '## Context Records',
      '',
      ...(detail.contextRecords.length > 0
        ? detail.contextRecords.map(
            (c) =>
              `- [${escapeMd(c.kind)} | ${escapeMd(c.verificationStatus)} | rev ${c.revision}] **${escapeMd(c.title)}** (\`${c.sha256.slice(0, 12)}\`)`,
          )
        : ['_No context records._']),
      '',
    ];
    content = sanitizeStreamText(lines.join('\n'), 500_000);
  }

  writeFileSync(filePath, content, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  const sha256 = createHash('sha256').update(content).digest('hex');

  return {
    path: filePath,
    format,
    sha256,
    exportedAt: new Date().toISOString(),
  };
}

function formatMetricsMarkdown(m: MissionMetrics): string[] {
  const fmt = (v: number | null, unit: string) => (v === null ? '-' : `${v}${unit}`);
  const rate =
    m.verification.passRate === null ? '-' : `${Math.round(m.verification.passRate * 100)}%`;
  const failures = Object.entries(m.attempts.byErrorClass)
    .map(([k, v]) => `${k}: ${v}`)
    .join(', ');
  const providers = m.providerAvailability.map((p) => `${p.provider}=${p.status}`).join(', ');
  return [
    `- **Tasks:** ${m.tasks.done}/${m.tasks.total} done, ${m.tasks.failed} failed, ${m.tasks.blocked} blocked`,
    `- **Attempts:** ${m.attempts.total} (${m.attempts.retries} retries)${failures ? `; failures: ${failures}` : ''}`,
    `- **Task duration:** p50 ${fmt(m.taskDurationMs.p50, ' ms')}, p95 ${fmt(m.taskDurationMs.p95, ' ms')}, max ${fmt(m.taskDurationMs.max, ' ms')}`,
    `- **Verification pass rate:** ${rate} (${m.verification.merged} merged, ${m.verification.testFailed} test failures, ${m.verification.conflicts} conflicts)`,
    `- **Context packet size:** mean ${fmt(m.contextPacketChars.mean, ' chars')}, max ${fmt(m.contextPacketChars.max, ' chars')}`,
    `- **Provider availability:** ${providers || '-'}`,
  ];
}
