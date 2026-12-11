import { describe, expect, it } from 'vitest';
import type { MissionDetail, TaskAttemptRecord } from '@triad/contracts';
import { computeMissionMetrics, distribution } from './metrics.js';

const T0 = '2026-01-01T00:00:00.000Z';
const at = (ms: number) => new Date(Date.parse(T0) + ms).toISOString();

function attempt(overrides: Partial<TaskAttemptRecord>): TaskAttemptRecord {
  return {
    id: 'a',
    taskId: 't1',
    attemptNo: 1,
    adapter: 'mock',
    providerSessionId: null,
    pid: null,
    status: 'succeeded',
    startedAt: T0,
    endedAt: at(1000),
    exitCode: 0,
    errorClass: null,
    idempotencyKey: 'k',
    ...overrides,
  };
}

function detail(partial: Partial<MissionDetail>): MissionDetail {
  return {
    mission: {
      id: 'm1',
      projectId: 'p1',
      prompt: 'x',
      status: 'executing',
      approvedPlanRevision: 1,
      createdAt: T0,
      updatedAt: T0,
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
    ...partial,
  };
}

describe('local mission metrics', () => {
  it('summarizes an empty distribution as nulls', () => {
    expect(distribution([])).toEqual({ count: 0, mean: null, p50: null, p95: null, max: null });
  });

  it('computes nearest-rank percentiles', () => {
    const d = distribution([10, 20, 30, 40, 50, 60, 70, 80, 90, 100]);
    expect(d).toEqual({ count: 10, mean: 55, p50: 50, p95: 100, max: 100 });
  });

  it('counts retries, failure classes, durations, and verification outcomes', () => {
    const merge = {
      taskId: 't1',
      integrationShaBefore: 'a',
      taskSha: 'b',
      conflictFiles: [],
      testResult: null,
      integrationShaAfter: null,
      createdAt: T0,
    };
    const metrics = computeMissionMetrics({
      now: new Date(T0),
      contextPacketChars: [1200, 800],
      capabilities: [
        {
          provider: 'codex',
          status: 'auth_required',
          binaryPath: null,
          cliVersion: null,
          supportsHeadless: true,
          supportsJsonStream: true,
          supportsResume: false,
          supportsWorkdirFlag: true,
          detectedFlags: [],
          message: '',
          checkedAt: T0,
        },
      ],
      detail: detail({
        attempts: [
          attempt({ id: 'a1', status: 'failed', errorClass: 'timeout', endedAt: at(3000) }),
          attempt({ id: 'a2', attemptNo: 2, endedAt: at(1000) }),
          attempt({ id: 'a3', taskId: 't2', status: 'running', endedAt: null }),
        ],
        mergeAttempts: [
          { ...merge, id: 'g1', status: 'conflict', conflictFiles: ['a.ts'] },
          { ...merge, id: 'g2', status: 'merged' },
          { ...merge, id: 'g3', status: 'pending' },
        ],
      }),
    });

    expect(metrics.attempts).toEqual({
      total: 3,
      retries: 1,
      byStatus: { failed: 1, succeeded: 1, running: 1 },
      byErrorClass: { timeout: 1 },
    });
    // Unfinished attempts are excluded from duration statistics.
    expect(metrics.taskDurationMs).toMatchObject({ count: 2, p50: 1000, max: 3000 });
    // Pending merges have no verdict and are excluded from the pass rate.
    expect(metrics.verification).toEqual({
      mergeAttempts: 3,
      merged: 1,
      testFailed: 0,
      conflicts: 1,
      passRate: 0.5,
    });
    expect(metrics.contextPacketChars).toMatchObject({ count: 2, mean: 1000, max: 1200 });
    expect(metrics.providerAvailability).toEqual([
      { provider: 'codex', status: 'auth_required', checkedAt: T0 },
    ]);
  });

  it('reports a null pass rate before any verdict exists', () => {
    const metrics = computeMissionMetrics({
      detail: detail({}),
      contextPacketChars: [],
      capabilities: [],
    });
    expect(metrics.verification.passRate).toBeNull();
    expect(metrics.taskDurationMs.count).toBe(0);
  });
});
