import { useMemo, useState } from 'react';
import type { EventRecord, MissionDetail, ProviderConfig, TaskRecord } from '@triad/contracts';
import { Pause, Play, Square } from 'lucide-react';
import { MetricsPanel } from '../components/MetricsPanel.js';
import { StatusBadge } from '../components/StatusBadge.js';
import {
  Button,
  ConfirmDangerButton,
  EmptyState,
  Mono,
  PageHeader,
  Panel,
  Section,
} from '../components/ui.js';
import { formatEventPayload } from '../lib/events.js';
import { resolveProviderLabel } from '../lib/providers.js';

interface CommandCenterScreenProps {
  detail: MissionDetail | null;
  events: EventRecord[];
  providers: ProviderConfig[];
  onStartMission: () => Promise<void>;
  onPauseMission: () => Promise<void>;
  onCancelMission: () => Promise<void>;
  onReviewPlan: () => void;
  onInspectMerges: () => void;
  onResolveApproval: (approvalId: string, decision: 'approved' | 'rejected') => Promise<void>;
  onSelectTask: (taskId: string) => void;
}

const KANBAN_COLUMNS: Array<{ id: string; label: string; statuses: string[] }> = [
  { id: 'queued', label: 'Backlog', statuses: ['backlog', 'ready'] },
  { id: 'active', label: 'Running', statuses: ['leased', 'running'] },
  { id: 'gate', label: 'Review', statuses: ['review', 'integration'] },
  { id: 'attention', label: 'Blocked', statuses: ['blocked', 'failed', 'cancelled'] },
  { id: 'done', label: 'Verified', statuses: ['done'] },
];

const ACTIVE = new Set(['leased', 'running']);

export function CommandCenterScreen({
  detail,
  events,
  providers,
  onStartMission,
  onPauseMission,
  onCancelMission,
  onResolveApproval,
  onReviewPlan,
  onInspectMerges,
  onSelectTask,
}: CommandCenterScreenProps) {
  const [eventFilter, setEventFilter] = useState('');
  const [busyAction, setBusyAction] = useState<string | null>(null);

  const runAction = async (key: string, fn: () => Promise<void>) => {
    setBusyAction(key);
    try {
      await fn();
    } finally {
      setBusyAction(null);
    }
  };

  const filteredEvents = useMemo(() => {
    const q = eventFilter.trim().toLowerCase();
    const matched = q
      ? events.filter(
          (e) =>
            e.type.toLowerCase().includes(q) ||
            e.actor.toLowerCase().includes(q) ||
            JSON.stringify(e.payload).toLowerCase().includes(q),
        )
      : events;
    return matched.slice(-150).reverse();
  }, [events, eventFilter]);

  if (!detail) {
    return (
      <EmptyState title="No mission selected">
        Select or create a mission to open the Command Center.
      </EmptyState>
    );
  }

  const status = detail.mission.status;
  const adapterByTask = new Map(
    [...detail.attempts]
      .sort((a, b) => a.attemptNo - b.attemptNo)
      .map((attempt) => [attempt.taskId, attempt.adapter]),
  );
  // Providers that ran at least one attempt in this mission.
  const activeProviders = [...new Set(detail.attempts.map((a) => a.adapter))];
  const providerRows = activeProviders.map((provider) => {
    const tasks: TaskRecord[] = detail.tasks.filter((t) => adapterByTask.get(t.id) === provider);
    return {
      provider,
      label: resolveProviderLabel(providers, provider),
      tasks: tasks.length,
      running: tasks.filter((t) => ACTIVE.has(t.status)).length,
      done: tasks.filter((t) => t.status === 'done').length,
    };
  });
  const pending = detail.approvals.filter((a) => a.status === 'pending');

  return (
    <div className="space-y-8">
      <PageHeader
        title="Command Center"
        meta={<StatusBadge status={status} />}
        description={detail.mission.prompt}
        actions={
          <>
            {(status === 'awaiting_approval' || status === 'paused') && (
              <Button
                variant="primary"
                disabled={busyAction !== null}
                onClick={() => void runAction('start', onStartMission)}
              >
                <Play /> {status === 'paused' ? 'Resume' : 'Start'}
              </Button>
            )}
            {status === 'executing' && (
              <Button
                disabled={busyAction !== null}
                onClick={() => void runAction('pause', onPauseMission)}
              >
                <Pause /> Pause
              </Button>
            )}
            {status !== 'completed' && status !== 'cancelled' && (
              <ConfirmDangerButton
                label="Cancel"
                confirmLabel="Confirm cancel"
                icon={<Square />}
                onConfirm={onCancelMission}
              />
            )}
          </>
        }
      />

      <MetricsPanel detail={detail} providers={providers} />

      {pending.length > 0 && (
        <Section title="Pending approvals" count={pending.length}>
          <Panel className="border-warn/40">
            <ul className="divide-y divide-line">
              {pending.map((a) => (
                <li key={a.id} className="flex flex-wrap items-center gap-3 px-4 py-2.5">
                  <span aria-hidden className="size-1.5 rounded-full bg-warn" />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 text-sm">
                      <Mono className="text-fg">{a.action}</Mono>
                      {a.taskId && <Mono>{a.taskId}</Mono>}
                    </div>
                    <div className="truncate text-xs text-fg-muted">
                      {a.action === 'merge_to_target'
                        ? 'Inspect the diff on the Integration screen before approving.'
                        : JSON.stringify(a.evidence)}
                    </div>
                  </div>
                  {a.action === 'merge_to_target' ? (
                    <Button onClick={onInspectMerges}>Inspect merges</Button>
                  ) : a.action === 'approve_plan' ? (
                    <Button onClick={onReviewPlan}>Review plan</Button>
                  ) : (
                    <div className="flex items-center gap-2">
                      <Button
                        variant="danger"
                        disabled={busyAction !== null}
                        onClick={() =>
                          void runAction(`reject:${a.id}`, () =>
                            onResolveApproval(a.id, 'rejected'),
                          )
                        }
                      >
                        Reject
                      </Button>
                      <Button
                        variant="primary"
                        disabled={busyAction !== null}
                        onClick={() =>
                          void runAction(`approve:${a.id}`, () =>
                            onResolveApproval(a.id, 'approved'),
                          )
                        }
                      >
                        Approve
                      </Button>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          </Panel>
        </Section>
      )}

      <Section title="Tasks" count={detail.tasks.length}>
        <div
          aria-label="Task Kanban Board"
          role="region"
          className="grid gap-px overflow-hidden rounded-lg border border-line bg-line lg:grid-cols-5"
        >
          {KANBAN_COLUMNS.map((col) => {
            const items = detail.tasks.filter((t) => col.statuses.includes(t.status));
            return (
              <div key={col.id} className="flex min-h-40 flex-col bg-surface">
                <div className="flex h-9 items-center justify-between border-b border-line px-3 text-xs font-medium text-fg-muted">
                  <span>{col.label}</span>
                  <span className="font-mono text-2xs text-fg-subtle tabular-nums">
                    {items.length}
                  </span>
                </div>
                <div className="flex-1 space-y-1.5 p-2">
                  {items.map((task) => (
                    <button
                      key={task.id}
                      type="button"
                      onClick={() => onSelectTask(task.id)}
                      className="w-full rounded-md border border-line bg-canvas px-2.5 py-2 text-left transition-colors hover:border-line-strong"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <Mono className="truncate text-2xs">{task.id}</Mono>
                        <StatusBadge status={task.status} />
                      </div>
                      <div className="mt-1 text-sm leading-snug">{task.title}</div>
                      <div className="mt-1.5 flex items-center justify-between text-2xs text-fg-subtle">
                        <span className="truncate">
                          {resolveProviderLabel(
                            providers,
                            adapterByTask.get(task.id) ?? task.providerPreference,
                          )}
                        </span>
                        <span className="tabular-nums">
                          {task.dependencies.length} dep{task.dependencies.length === 1 ? '' : 's'}
                        </span>
                      </div>
                    </button>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      </Section>

      <Section title="Providers" count={providerRows.length}>
        {providerRows.length === 0 ? (
          <p className="text-xs text-fg-subtle">No provider has run a task in this mission yet.</p>
        ) : (
          <Panel>
            <table className="data-table" aria-label="Provider lanes">
              <thead>
                <tr>
                  <th>Provider</th>
                  <th className="w-28 text-right">Tasks</th>
                  <th className="w-28 text-right">Running</th>
                  <th className="w-28 text-right">Verified</th>
                </tr>
              </thead>
              <tbody>
                {providerRows.map((row) => (
                  <tr key={row.provider}>
                    <td className="font-medium">{row.label}</td>
                    <td className="text-right font-mono text-xs tabular-nums">{row.tasks}</td>
                    <td className="text-right font-mono text-xs tabular-nums">{row.running}</td>
                    <td className="text-right font-mono text-xs tabular-nums">{row.done}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Panel>
        )}
      </Section>

      <Section
        title="Event ledger"
        count={events.length}
        description="Redacted and bounded to the most recent events."
        actions={
          <input
            type="search"
            value={eventFilter}
            onChange={(e) => setEventFilter(e.target.value)}
            placeholder="Filter by actor, type, or text"
            aria-label="Filter events"
            className="field w-64"
          />
        }
      >
        <Panel>
          <div className="max-h-80 overflow-y-auto font-mono text-xs">
            {filteredEvents.map((ev) => (
              <div
                key={ev.id}
                className="flex items-start gap-4 border-b border-line px-3 py-1.5 last:border-b-0 hover:bg-raised"
              >
                <span className="w-10 shrink-0 text-right text-fg-subtle tabular-nums">
                  {ev.sequence}
                </span>
                <span className="w-20 shrink-0 truncate text-fg-muted">
                  {resolveProviderLabel(providers, ev.actor)}
                </span>
                <span className="w-40 shrink-0 truncate text-fg">{ev.type}</span>
                <span
                  className="min-w-0 flex-1 break-words text-fg-subtle"
                  title={JSON.stringify(ev.payload)}
                >
                  {formatEventPayload(ev)}
                </span>
              </div>
            ))}
            {filteredEvents.length === 0 && (
              <div className="p-6 text-center text-fg-subtle">No events recorded yet.</div>
            )}
          </div>
        </Panel>
      </Section>
    </div>
  );
}
