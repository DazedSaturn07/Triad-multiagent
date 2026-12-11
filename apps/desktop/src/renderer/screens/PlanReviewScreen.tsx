import { useState } from 'react';
import type { MissionDetail, ProviderConfig } from '@triad/contracts';
import { Check, Play, RefreshCw } from 'lucide-react';
import { resolveProviderLabel } from '../lib/providers.js';
import { DagView } from '../components/DagView.js';
import { StatusBadge } from '../components/StatusBadge.js';
import { Button, EmptyState, Mono, PageHeader, Panel, Section } from '../components/ui.js';

interface PlanReviewScreenProps {
  detail: MissionDetail | null;
  onRegeneratePlan: () => Promise<void>;
  providers: ProviderConfig[];
  onApprovePlan: (revision: number, assignments?: Record<string, string>) => Promise<void>;
  onStartMission: () => Promise<void>;
}

const SEVERITY_CLASS: Record<string, string> = {
  critical: 'text-bad',
  high: 'text-bad',
  medium: 'text-warn',
  low: 'text-fg-muted',
};

export function PlanReviewScreen({
  detail,
  providers,
  onRegeneratePlan,
  onApprovePlan,
  onStartMission,
}: PlanReviewScreenProps) {
  const [busy, setBusy] = useState(false);
  const [overrides, setOverrides] = useState<{
    plan: string;
    values: Record<string, string>;
  } | null>(null);
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    try {
      await fn();
    } finally {
      setBusy(false);
    }
  };

  if (!detail) {
    return (
      <EmptyState title="No mission selected">
        Create or select a mission to review its plan and critiques.
      </EmptyState>
    );
  }

  const latestPlan = detail.plans[0];
  if (!latestPlan) {
    return (
      <EmptyState title="No plan yet">
        <div className="mt-3">
          <Button variant="primary" disabled={busy} onClick={() => void run(onRegeneratePlan)}>
            Generate Plan
          </Button>
        </div>
      </EmptyState>
    );
  }

  const isApproved = latestPlan.status === 'approved';
  const changes = overrides?.plan === latestPlan.id ? overrides.values : {};
  const assigned = detail.mission.providers?.workerIds ?? [];
  const name = (id: string) => resolveProviderLabel(providers, id);

  return (
    <div className="space-y-8">
      <PageHeader
        title={`Plan Review · Revision v${latestPlan.revision}`}
        meta={<StatusBadge status={latestPlan.status} />}
        description={latestPlan.planJson.summary}
        actions={
          <>
            {!isApproved && (
              <Button disabled={busy} onClick={() => void run(onRegeneratePlan)}>
                <RefreshCw /> New Revision
              </Button>
            )}
            {!isApproved ? (
              <Button
                variant="primary"
                disabled={busy}
                onClick={() =>
                  void run(() =>
                    onApprovePlan(
                      latestPlan.revision,
                      Object.keys(changes).length > 0 ? changes : undefined,
                    ),
                  )
                }
              >
                <Check /> Approve Plan v{latestPlan.revision}
              </Button>
            ) : (
              detail.mission.status === 'awaiting_approval' && (
                <Button variant="primary" disabled={busy} onClick={() => void run(onStartMission)}>
                  <Play /> Start Mission
                </Button>
              )
            )}
          </>
        }
      />

      {detail.mission.providers?.reviewerId && (
        <Panel className="px-4 py-3 text-sm">
          Code reviewer <strong>{name(detail.mission.providers.reviewerId)}</strong>
        </Panel>
      )}

      <Section title="Dependency graph" count={latestPlan.planJson.tasks.length}>
        <DagView
          nodes={latestPlan.planJson.tasks.map((t) => ({
            id: t.id,
            title: t.title,
            provider: name(changes[t.id] ?? t.providerPreference ?? 'auto'),
            dependencies: t.dependencies,
          }))}
        />
      </Section>

      <Section
        title="Critiques"
        description="Two independent reviewers. Findings are scored by evidence, not by agreement."
      >
        <div className="grid gap-4 lg:grid-cols-2">
          {latestPlan.critiques.map((c) => (
            <Panel key={c.criticId}>
              <div className="flex items-center justify-between gap-2 border-b border-line px-4 py-2.5">
                <Mono className="text-fg">{c.criticId}</Mono>
                <span className="text-xs text-fg-subtle">{name(c.provider)}</span>
              </div>
              <p className="border-b border-line px-4 py-2.5 text-xs text-fg-muted">{c.summary}</p>
              <ul className="divide-y divide-line">
                {c.findings.map((f) => (
                  <li key={f.id} className="space-y-1 px-4 py-3 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span
                        className={`font-mono text-2xs font-medium uppercase ${SEVERITY_CLASS[f.severity] ?? 'text-fg-muted'}`}
                      >
                        {f.severity}
                      </span>
                      <Mono className="text-2xs">{f.impactedTaskId ?? 'mission'}</Mono>
                    </div>
                    <p className="text-sm text-fg">{f.issue}</p>
                    <p className="text-fg-muted">
                      <span className="text-fg-subtle">Evidence </span>
                      {f.evidence}
                    </p>
                    <p className="text-fg-muted">
                      <span className="text-fg-subtle">Fix </span>
                      {f.correction}
                    </p>
                  </li>
                ))}
                {c.findings.length === 0 && (
                  <li className="px-4 py-3 text-xs text-fg-subtle">No findings.</li>
                )}
              </ul>
            </Panel>
          ))}
        </div>
      </Section>

      <Section title="Task contracts">
        <Panel>
          <ul className="divide-y divide-line">
            {latestPlan.planJson.tasks.map((t) => (
              <li
                key={t.id}
                className="grid gap-x-6 gap-y-2 px-4 py-3.5 md:grid-cols-[9rem_1fr_1fr]"
              >
                <div className="space-y-0.5">
                  <Mono className="text-fg">{t.id}</Mono>
                  {!isApproved && assigned.length > 0 ? (
                    <select
                      aria-label={'Worker for ' + t.title}
                      className="field mt-1 min-w-32"
                      value={
                        changes[t.id] ??
                        (t.providerPreference && assigned.includes(t.providerPreference)
                          ? t.providerPreference
                          : assigned[0])
                      }
                      onChange={(event) =>
                        setOverrides({
                          plan: latestPlan.id,
                          values: { ...changes, [t.id]: event.target.value },
                        })
                      }
                    >
                      {assigned.map((id) => (
                        <option key={id} value={id}>
                          {name(id)}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <div className="text-2xs text-fg-subtle">
                      {name(t.providerPreference ?? 'auto')}
                    </div>
                  )}
                </div>
                <div className="space-y-1">
                  <h3 className="text-sm font-medium">{t.title}</h3>
                  <p className="text-xs text-fg-muted">{t.objective}</p>
                  {t.dependencies.length > 0 && (
                    <p className="text-2xs text-fg-subtle">
                      Depends on <Mono className="text-2xs">{t.dependencies.join(', ')}</Mono>
                    </p>
                  )}
                </div>
                <ul className="space-y-1 text-xs text-fg-muted">
                  {t.acceptanceCriteria.map((ac, idx) => (
                    <li key={idx} className="flex gap-2">
                      <Check aria-hidden className="mt-0.5 size-3 shrink-0 text-fg-subtle" />
                      {ac}
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        </Panel>
      </Section>

      {latestPlan.planJson.questions.length > 0 && (
        <Section title="Open questions" count={latestPlan.planJson.questions.length}>
          <Panel>
            <ul className="divide-y divide-line">
              {latestPlan.planJson.questions.map((question, idx) => (
                <li key={idx} className="px-4 py-2.5 text-xs text-fg-muted">
                  {question}
                </li>
              ))}
            </ul>
          </Panel>
        </Section>
      )}
    </div>
  );
}
