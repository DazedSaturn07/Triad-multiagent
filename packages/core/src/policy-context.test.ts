import { describe, expect, it } from 'vitest';
import { isProtectedPath } from '@triad/contracts';
import {
  buildStructuredPlan,
  checkPacketStaleness,
  evaluateTaskDiffReview,
  runIndependentCritiques,
} from './index.js';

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
});
