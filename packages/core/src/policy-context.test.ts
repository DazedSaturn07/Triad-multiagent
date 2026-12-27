import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { isProtectedPath } from '@triad/contracts';
import {
  buildContextPacket,
  buildStructuredPlan,
  checkPacketStaleness,
  evaluateTaskDiffReview,
  exportMissionReport,
  runIndependentCritiques,
} from './index.js';
import type { TriadRepository } from './ports.js';

describe('protected path guards', () => {
  it('blocks protected paths including .env, SSH keys, and .git/config', () => {
    expect(isProtectedPath('.env')).toBe(true);
    expect(isProtectedPath('apps/desktop/.env.local')).toBe(true);
    expect(isProtectedPath('.ssh/id_ed25519')).toBe(true);
    expect(isProtectedPath('.git/config')).toBe(true);
    expect(isProtectedPath('src/index.ts')).toBe(false);
  });
});

describe('planner, independent critics, and staleness detection', () => {
  it('flags equivalent ownership hints before scheduling', () => {
    const plan = buildStructuredPlan('M1', 'Update API', 1, ['codex']);
    const tasks = plan.tasks.slice(0, 2).map((task, i) => ({
      ...task,
      fileOwnershipHints: [i === 0 ? 'src/api/' : './SRC\\./api//users.ts'],
    }));
    const [review] = runIndependentCritiques({ ...plan, tasks });
    expect(review.findings.some((finding) => finding.evidence.includes('overlapping'))).toBe(true);
  });

  it('builds valid DAG plan and two independent critique reports', () => {
    const plan = buildStructuredPlan('M1', 'Build a task tracker', 1, [
      'codex',
      'claude',
      'gemini',
    ]);
    expect(plan.tasks.length).toBeGreaterThanOrEqual(4);

    const [c1, c2] = runIndependentCritiques(plan);
    expect(c1.criticId).not.toBe(c2.criticId);
    expect(c1.findings.length).toBeGreaterThan(0);
    expect(c2.findings.length).toBeGreaterThan(0);
  });

  it('detects stale packets when plan revision or ADR version advances', () => {
    const packet = { planRevision: 1, decisionWatermark: { auth: 1 } };
    expect(checkPacketStaleness(packet, 1, []).stale).toBe(false);

    const revChanged = checkPacketStaleness(packet, 2, []);
    expect(revChanged.stale).toBe(true);
    expect(revChanged.reasons[0]).toContain('v1 to v2');

    const adrChanged = checkPacketStaleness(packet, 1, [
      {
        id: 'd2',
        missionId: 'M1',
        key: 'auth',
        question: 'Auth?',
        choice: 'Session cookies',
        rationale: 'CSRF protected',
        approver: 'user',
        revision: 2,
        createdAt: '2026-11-18T10:00:00.000Z',
      },
    ]);
    expect(adrChanged.stale).toBe(true);
    expect(adrChanged.reasons[0]).toContain('auth');
  });

  it('rejects diff reviews with failing tests, missing commits, or protected path edits', () => {
    const task = {
      id: 'T1',
      missionId: 'M1',
      title: 'Test',
      objective: 'Test',
      acceptanceCriteria: ['pass'],
      fileOwnershipHints: [],
      status: 'review' as const,
      priority: 1,
      providerPreference: 'auto' as const,
      branch: 'triad/M1/T1',
      worktreePath: '/tmp/wt',
      baseSha: 'a'.repeat(40),
      dependencies: [],
      createdAt: '2026-11-18T10:00:00.000Z',
      updatedAt: '2026-11-18T10:00:00.000Z',
    };

    const rejectedTests = evaluateTaskDiffReview({
      task,
      workerProvider: 'codex',
      reviewerProvider: 'claude',
      headSha: 'b'.repeat(40),
      baseSha: 'a'.repeat(40),
      hasNewCommit: true,
      changedFiles: ['src/index.ts'],
      uncommittedFiles: [],
      diffPreview: '+export const x = 1;',
      workerReport: {
        changedPaths: ['src/index.ts'],
        commitSha: 'b'.repeat(40),
        testResults: [{ command: 'pnpm test', exitCode: 1, durationMs: 50, summary: 'failed' }],
        blockers: [],
        unresolvedRisks: [],
        citedPacketIds: [],
        proposedContext: [],
      },
    });
    expect(rejectedTests.verdict).toBe('reject');

    const rejectedSecret = evaluateTaskDiffReview({
      task,
      workerProvider: 'codex',
      reviewerProvider: 'claude',
      headSha: 'b'.repeat(40),
      baseSha: 'a'.repeat(40),
      hasNewCommit: true,
      changedFiles: ['.env'],
      uncommittedFiles: [],
      diffPreview: '+API_KEY=123',
      workerReport: null,
    });
    expect(rejectedSecret.verdict).toBe('reject');

    const approved = evaluateTaskDiffReview({
      task,
      workerProvider: 'codex',
      reviewerProvider: 'claude',
      headSha: 'b'.repeat(40),
      baseSha: 'a'.repeat(40),
      hasNewCommit: true,
      changedFiles: ['src/index.ts'],
      uncommittedFiles: [],
      diffPreview: '+export const x = 1;',
      workerReport: {
        changedPaths: ['src/index.ts'],
        commitSha: 'b'.repeat(40),
        testResults: [{ command: 'pnpm test', exitCode: 0, durationMs: 50, summary: 'ok' }],
        blockers: [],
        unresolvedRisks: [],
        citedPacketIds: [],
        proposedContext: [],
      },
    });
    expect(approved.verdict).toBe('approve');

    const review = (testResults: Array<{ command: string; exitCode: number }>) =>
      evaluateTaskDiffReview({
        task,
        workerProvider: 'codex',
        reviewerProvider: 'claude',
        headSha: 'b'.repeat(40),
        baseSha: 'a'.repeat(40),
        hasNewCommit: true,
        changedFiles: ['test/a.test.js'],
        uncommittedFiles: [],
        diffPreview: '+test()',
        workerReport: {
          changedPaths: ['test/a.test.js'],
          commitSha: 'b'.repeat(40),
          testResults: testResults.map((t) => ({ ...t, durationMs: 10, summary: '' })),
          blockers: [],
          unresolvedRisks: [],
          citedPacketIds: [],
          proposedContext: [],
        },
      }).verdict;
    // Observed with Codex on Windows: the sandbox blocks the first run, the rerun passes.
    expect(
      review([
        { command: 'node --test', exitCode: 1 },
        { command: 'node --test', exitCode: 0 },
      ]),
    ).toBe('approve');
    expect(
      review([
        { command: 'node --test', exitCode: 0 },
        { command: 'node --test', exitCode: 1 },
      ]),
    ).toBe('reject');
    expect(
      review([
        { command: 'npm test', exitCode: 0 },
        { command: 'npm run lint', exitCode: 2 },
      ]),
    ).toBe('reject');
  });

  it('bounds buildContextPacket, blocks sibling prefix traversal, and escapes Markdown exports', () => {
    const parent = mkdtempSync(join(tmpdir(), 'triad-ctx-'));
    try {
      const repoDir = join(parent, 'repo');
      const siblingDir = join(parent, 'repo-secret');
      mkdirSync(repoDir);
      mkdirSync(siblingDir);
      writeFileSync(join(siblingDir, 'keys.txt'), 'TOP_SECRET_VALUE', 'utf8');
      writeFileSync(join(repoDir, 'a.ts'), 'const x = "```breakout```";\n', 'utf8');

      const fakeRepo = {
        listContextRecords: vi.fn(() => [
          {
            id: 'r1',
            projectId: 'p1',
            missionId: 'm1',
            taskId: null,
            kind: 'note' as const,
            title: 'Note',
            bodyOrPath: 'hello ```fence``` world',
            sha256: 'a'.repeat(64),
            sourceEventId: null,
            sourceCommit: null,
            revision: 1,
            verificationStatus: 'proposed' as const,
            confidence: 0.5,
            createdAt: '2026-11-18T10:00:00.000Z',
            supersededBy: null,
          },
        ]),
        searchContextRecords: vi.fn(() => [
          {
            id: 'r2',
            projectId: 'p1',
            missionId: 'other-mission',
            taskId: null,
            kind: 'note' as const,
            title: 'Foreign Proposed',
            bodyOrPath: 'UNVERIFIED_FOREIGN',
            sha256: 'b'.repeat(64),
            sourceEventId: null,
            sourceCommit: null,
            revision: 1,
            verificationStatus: 'proposed' as const,
            confidence: 0.5,
            createdAt: '2026-11-18T10:00:00.000Z',
            supersededBy: null,
          },
        ]),
      } as unknown as TriadRepository;

      const siblingHint = `../${basename(siblingDir)}/keys.txt`;
      const packet = buildContextPacket({
        repo: fakeRepo,
        projectId: 'p1',
        repoRootPath: repoDir,
        missionId: 'm1',
        plan: {
          id: 'pl1',
          missionId: 'm1',
          revision: 1,
          markdown: '',
          planJson: { missionId: 'm1', revision: 1, summary: 's', questions: [], tasks: [] },
          critiques: [],
          status: 'approved',
          createdAt: '2026-11-18T10:00:00.000Z',
        },
        task: {
          id: 't1',
          missionId: 'm1',
          title: 'Task',
          objective: 'Obj',
          acceptanceCriteria: ['ok'],
          fileOwnershipHints: [siblingHint, 'a.ts'],
          status: 'leased',
          priority: 1,
          providerPreference: 'auto',
          branch: null,
          worktreePath: repoDir,
          baseSha: 'a'.repeat(40),
          dependencies: [],
          createdAt: '2026-11-18T10:00:00.000Z',
          updatedAt: '2026-11-18T10:00:00.000Z',
        },
        decisions: [],
        maxChars: 900,
      });
      expect(packet.renderedText).not.toContain('TOP_SECRET_VALUE');
      expect(packet.renderedText).not.toContain('UNVERIFIED_FOREIGN');
      expect(packet.renderedText.length).toBeLessThanOrEqual(900);

      // Export escapes Markdown control characters
      const exported = exportMissionReport({
        project: {
          id: 'p1',
          name: 'Demo <script>',
          repoPath: repoDir,
          defaultBranch: 'main',
          createdAt: '2026-11-18T10:00:00.000Z',
        },
        detail: {
          mission: {
            id: 'm1',
            projectId: 'p1',
            prompt: 'test',
            status: 'completed',
            approvedPlanRevision: 1,
            createdAt: '2026-11-18T10:00:00.000Z',
            updatedAt: '2026-11-18T10:00:00.000Z',
          },
          plans: [],
          tasks: [],
          attempts: [],
          approvals: [],
          decisions: [],
          contextRecords: [],
          artifacts: [],
          mergeAttempts: [],
          recentEvents: [],
        },
        format: 'md',
      });
      expect(readFileSync(exported.path, 'utf8')).toContain('Demo &lt;script&gt;');
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });
});
