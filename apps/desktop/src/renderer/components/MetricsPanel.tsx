import { useEffect, useState } from 'react';
import type { MissionDetail, MissionMetrics, ProviderConfig } from '@triad/contracts';
import { ipcInvoke } from '../lib/ipc.js';
import { resolveProviderLabel } from '../lib/providers.js';

interface MetricsPanelProps {
  detail: MissionDetail;
  providers?: readonly ProviderConfig[];
}

function fmtMs(v: number | null): string {
  if (v === null) return '—';
  return v >= 1000 ? `${(v / 1000).toFixed(1)}s` : `${v}ms`;
}

/** Local observed metrics from the SQLite ledger. No token or cost estimates. */
export function MetricsPanel({ detail, providers = [] }: MetricsPanelProps) {
  const [metrics, setMetrics] = useState<MissionMetrics | null>(null);
  const [error, setError] = useState<string | null>(null);

  const missionId = detail.mission.id;
  // Recompute when durable state changes, not on every streamed output event.
  const refreshKey = [
    missionId,
    detail.mission.updatedAt,
    detail.attempts.length,
    detail.mergeAttempts.length,
    detail.tasks.map((t) => t.status).join(','),
  ].join('|');

  useEffect(() => {
    let cancelled = false;
    void ipcInvoke('mission.metrics', { missionId }).then((res) => {
      if (cancelled) return;
      if (res.ok) {
        setMetrics(res.data);
        setError(null);
      } else {
        setMetrics(null);
        setError(res.error.message);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [missionId, refreshKey]);

  if (error) {
    return <p className="text-xs text-fg-muted">Metrics unavailable: {error}</p>;
  }
  if (!metrics || metrics.missionId !== missionId) return null;

  const passRate =
    metrics.verification.passRate === null
      ? '—'
      : `${Math.round(metrics.verification.passRate * 100)}%`;
  const failures = Object.entries(metrics.attempts.byErrorClass);
  const stats: Array<{ label: string; value: string; hint: string }> = [
    {
      label: 'Verified',
      value: `${metrics.tasks.done}/${metrics.tasks.total}`,
      hint: `${metrics.tasks.failed} failed · ${metrics.tasks.blocked} blocked`,
    },
    {
      label: 'Attempts',
      value: String(metrics.attempts.total),
      hint: `${metrics.attempts.retries} retries`,
    },
    {
      label: 'Duration p50 / p95',
      value: `${fmtMs(metrics.taskDurationMs.p50)} / ${fmtMs(metrics.taskDurationMs.p95)}`,
      hint: `${metrics.taskDurationMs.count} finished runs`,
    },
    {
      label: 'Pass rate',
      value: passRate,
      hint: `${metrics.verification.merged} merged · ${metrics.verification.testFailed} failed`,
    },
    {
      label: 'Conflicts',
      value: String(metrics.verification.conflicts),
      hint: `${metrics.verification.mergeAttempts} merge attempts`,
    },
    {
      label: 'Context packet',
      value:
        metrics.contextPacketChars.mean === null
          ? '—'
          : metrics.contextPacketChars.mean.toLocaleString(),
      hint: `chars · max ${metrics.contextPacketChars.max?.toLocaleString() ?? '—'}`,
    },
  ];

  return (
    <section aria-label="Local metrics" className="space-y-2">
      <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-lg border border-line bg-line sm:grid-cols-3 xl:grid-cols-6">
        {stats.map((s) => (
          <div key={s.label} className="bg-surface px-4 py-3">
            <dt className="text-2xs text-fg-subtle">{s.label}</dt>
            <dd className="mt-1 font-mono text-lg leading-none tabular-nums">{s.value}</dd>
            <dd className="mt-1.5 text-2xs text-fg-subtle">{s.hint}</dd>
          </div>
        ))}
      </dl>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-2xs text-fg-subtle">
        {metrics.providerAvailability.length === 0 ? (
          <span>Providers not probed yet</span>
        ) : (
          metrics.providerAvailability.map((p) => (
            <span key={p.provider} title={`Checked ${p.checkedAt}`} className="inline-flex gap-1.5">
              <span className="text-fg-muted">{resolveProviderLabel(providers, p.provider)}</span>
              {p.status.replace(/_/g, ' ')}
            </span>
          ))
        )}
        {failures.length > 0 && (
          <span>Failure classes: {failures.map(([k, v]) => `${k} (${v})`).join(', ')}</span>
        )}
      </div>
    </section>
  );
}
