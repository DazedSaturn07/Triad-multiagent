import type {
  CapabilityReport,
  MetricDistribution,
  MissionDetail,
  MissionMetrics,
} from '@triad/contracts';

/** Payload field written on `task.status_changed` (to: running) events by the orchestrator. */
export const CONTEXT_PACKET_CHARS_FIELD = 'contextPacketChars';

export function distribution(values: readonly number[]): MetricDistribution {
  const sorted = values.filter((v) => Number.isFinite(v) && v >= 0).sort((a, b) => a - b);
  if (sorted.length === 0) return { count: 0, mean: null, p50: null, p95: null, max: null };
  const pick = (q: number) =>
    sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)] ?? 0;
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    count: sorted.length,
    mean: Math.round(sum / sorted.length),
    p50: pick(0.5),
    p95: pick(0.95),
    max: sorted[sorted.length - 1] ?? 0,
  };
}

function countBy<T>(items: readonly T[], key: (item: T) => string | null): Record<string, number> {
  const out: Record<string, number> = {};
  for (const item of items) {
    const k = key(item);
    if (k === null) continue;
    out[k] = (out[k] ?? 0) + 1;
  }
  return out;
}

/**
 * Computes local mission metrics from durable records only. Durations come from
 * finished attempts; pass rate counts merge attempts that reached a verification verdict.
 */
export function computeMissionMetrics(params: {
  detail: MissionDetail;
  contextPacketChars: readonly number[];
  capabilities: readonly CapabilityReport[];
  now?: Date;
}): MissionMetrics {
  const { detail, contextPacketChars, capabilities } = params;
  const { tasks, attempts, mergeAttempts } = detail;

  const durations = attempts.flatMap((a) =>
    a.endedAt === null ? [] : [Date.parse(a.endedAt) - Date.parse(a.startedAt)],
  );

  const merged = mergeAttempts.filter((m) => m.status === 'merged').length;
  const testFailed = mergeAttempts.filter((m) => m.status === 'test_failed').length;
  const conflicts = mergeAttempts.filter((m) => m.status === 'conflict').length;
  const verdicts = merged + testFailed + conflicts;

  return {
    missionId: detail.mission.id,
    computedAt: (params.now ?? new Date()).toISOString(),
    tasks: {
      total: tasks.length,
      done: tasks.filter((t) => t.status === 'done').length,
      failed: tasks.filter((t) => t.status === 'failed').length,
      blocked: tasks.filter((t) => t.status === 'blocked').length,
    },
    attempts: {
      total: attempts.length,
      retries: attempts.filter((a) => a.attemptNo > 1).length,
      byStatus: countBy(attempts, (a) => a.status),
      byErrorClass: countBy(attempts, (a) => a.errorClass),
    },
    taskDurationMs: distribution(durations),
    verification: {
      mergeAttempts: mergeAttempts.length,
      merged,
      testFailed,
      conflicts,
      passRate: verdicts === 0 ? null : merged / verdicts,
    },
    contextPacketChars: distribution(contextPacketChars),
    providerAvailability: capabilities.map((c) => ({
      provider: c.provider,
      status: c.status,
      checkedAt: c.checkedAt,
    })),
  };
}
