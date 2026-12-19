import {
  ReviewVerdictSchema,
  type EventRecord,
  type MissionDetail,
  type ProviderConfig,
} from '@triad/contracts';
import { Check, RotateCcw, X } from 'lucide-react';
import { StatusBadge } from '../components/StatusBadge.js';
import {
  Button,
  ConfirmDangerButton,
  EmptyState,
  Mono,
  Notice,
  Panel,
  Section,
  shortSha,
} from '../components/ui.js';
import { formatEventPayload } from '../lib/events.js';
import { resolveProviderLabel } from '../lib/providers.js';

interface TaskDetailScreenProps {
  detail: MissionDetail | null;
  selectedTaskId: string | null;
  events: EventRecord[];
  providers: ProviderConfig[];
  onSelectTask: (taskId: string) => void;
  onRetryTask: (taskId: string) => Promise<void>;
  onCancelTask: (taskId: string) => Promise<void>;
}

const FAILURE_NEXT_ACTIONS: Record<string, string> = {
  binary_missing: 'Open Settings → Accounts to install the provider CLI, then retry.',
  auth_required: 'Reconnect the account or check its API key in Settings → Accounts, then retry.',
  model_unavailable:
    'The provider rejected the model. Choose a supported model in Settings → Accounts, then retry.',
  quota_or_rate_limit: 'Wait for the provider rate limit to reset or change provider, then retry.',
  timeout: 'Inspect partial changes in the worktree, raise the run timeout if needed, and retry.',
  cancelled: 'The task was cancelled. Retry to queue it again.',
  invalid_output: 'The worker exited without a valid commit. Inspect the transcript and retry.',
  unsafe_action: 'The worker touched a protected path or command. Inspect the worktree first.',
  git_conflict: 'Resolve the conflict in the worktree, commit, and preview integration again.',
  test_failed: 'Review the failed test evidence, fix the issue, and retry.',
  unknown_process_state: 'Triad restarted during the run. Check the worktree, then retry.',
  internal_error: 'Inspect the sanitized error event below and retry.',
};

export function TaskDetailScreen({
  detail,
  selectedTaskId,
  events,
  providers,
  onSelectTask,
  onRetryTask,
  onCancelTask,
}: TaskDetailScreenProps) {
  if (!detail || detail.tasks.length === 0) {
    return (
      <EmptyState title="No tasks yet">Approve a mission plan to create its tasks.</EmptyState>
    );
  }

  const task = detail.tasks.find((t) => t.id === selectedTaskId) ?? detail.tasks[0];
  if (!task) return null;

  const attempts = detail.attempts.filter((a) => a.taskId === task.id);
  const approval = detail.approvals.find(
    (item) => item.taskId === task.id && item.action === 'merge_to_target',
  );
  const review = ReviewVerdictSchema.safeParse(approval?.evidence.liveReview).data;
  const taskArtifacts = detail.artifacts.filter((a) => a.taskId === task.id);
  const latestErrorClass = attempts.at(-1)?.errorClass ?? null;
  const latestFailure = [...detail.recentEvents]
    .reverse()
    .find(
      (e) =>
        e.type === 'task.status_changed' &&
        e.payload.taskId === task.id &&
        (e.payload.to === 'failed' || e.payload.to === 'blocked'),
    );
  const retryingReview =
    detail.mission.providers &&
    latestFailure?.payload.from === 'review' &&
    latestFailure.payload.reviewVerdict !== 'reject' &&
    !latestFailure.payload.staleContext;
  const failureDetail =
    latestFailure &&
    (['stderrSummary', 'reason', 'summary', 'message'] as const)
      .map((key) => latestFailure.payload[key])
      .find((value): value is string => typeof value === 'string' && value.trim().length > 0);
  const taskEvents = events
    .filter((e) => e.payload.taskId === task.id)
    .slice(-100)
    .reverse();

  const facts: Array<[string, string]> = [
    ...(detail.mission.providers
      ? ([
          ['Worker', resolveProviderLabel(providers, task.providerPreference)],
          [
            'Reviewer',
            detail.mission.providers.reviewerId
              ? resolveProviderLabel(providers, detail.mission.providers.reviewerId)
              : 'Built-in checks',
          ],
        ] as Array<[string, string]>)
      : []),
    ['Branch', task.branch ?? 'not allocated'],
    ['Base', shortSha(task.baseSha, 12)],
    ['Worktree', task.worktreePath ?? 'not allocated'],
    ['Depends on', task.dependencies.length > 0 ? task.dependencies.join(', ') : 'none'],
  ];

  return (
    <div className="grid gap-8 lg:grid-cols-[15rem_1fr]">
      <aside aria-label="Tasks" className="space-y-2">
        <h2 className="text-2xs font-medium text-fg-subtle">Tasks</h2>
        <ul className="space-y-px">
          {detail.tasks.map((t) => {
            const active = t.id === task.id;
            return (
              <li key={t.id}>
                <button
                  type="button"
                  onClick={() => onSelectTask(t.id)}
                  aria-current={active ? 'true' : undefined}
                  className={`w-full rounded-md px-2.5 py-2 text-left transition-colors ${
                    active ? 'bg-hover' : 'hover:bg-hover/60'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <Mono className="truncate text-2xs">{t.id}</Mono>
                    <StatusBadge status={t.status} />
                  </div>
                  <div className={`mt-0.5 text-sm ${active ? 'text-fg' : 'text-fg-muted'}`}>
                    {t.title}
                  </div>
                </button>
              </li>
            );
          })}
        </ul>
      </aside>

      <div className="min-w-0 space-y-8">
        <header className="space-y-4 border-b border-line pb-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="space-y-1">
              <div className="flex items-center gap-3">
                <h1 className="text-lg font-semibold tracking-tight">{task.title}</h1>
                <StatusBadge status={task.status} />
              </div>
              <p className="max-w-3xl text-sm text-fg-muted">{task.objective}</p>
            </div>
            <div className="flex items-center gap-2">
              {(task.status === 'failed' || task.status === 'blocked') && (
                <Button variant="primary" onClick={() => void onRetryTask(task.id)}>
                  <RotateCcw /> {retryingReview ? 'Retry review' : 'Retry'}
                </Button>
              )}
              {task.status !== 'done' && task.status !== 'cancelled' && (
                <ConfirmDangerButton
                  label="Cancel"
                  confirmLabel="Confirm cancel"
                  icon={<X />}
                  onConfirm={() => onCancelTask(task.id)}
                />
              )}
            </div>
          </div>

          <dl className="grid gap-x-8 gap-y-2 text-xs sm:grid-cols-[6rem_1fr]">
            {facts.map(([label, value]) => (
              <div key={label} className="contents">
                <dt className="text-fg-subtle">{label}</dt>
                <dd className="truncate font-mono text-fg-muted" title={value}>
                  {value}
                </dd>
              </div>
            ))}
          </dl>

          <div className="space-y-1.5">
            <h3 className="text-2xs font-medium text-fg-subtle">Acceptance criteria</h3>
            <ul className="space-y-1 text-sm text-fg-muted">
              {task.acceptanceCriteria.map((ac, idx) => (
                <li key={idx} className="flex gap-2">
                  <Check aria-hidden className="mt-1 size-3 shrink-0 text-fg-subtle" />
                  {ac}
                </li>
              ))}
            </ul>
          </div>
        </header>

        {review?.verdict === 'approve' &&
          (task.status === 'integration' || task.status === 'done') && (
            <Section title="Code review">
              <Panel className="space-y-2 px-4 py-3 text-sm">
                <div>
                  Approved by <Mono>{resolveProviderLabel(providers, review.reviewer)}</Mono> at{' '}
                  <Mono>{shortSha(review.commitSha, 12)}</Mono>
                </div>
                <p className="text-fg-muted">{review.summary}</p>
                {review.findings.length > 0 && (
                  <ul className="list-disc space-y-1 pl-4">
                    {review.findings.map((finding) => (
                      <li key={finding.id}>
                        {finding.issue} · {finding.evidence}
                      </li>
                    ))}
                  </ul>
                )}
              </Panel>
            </Section>
          )}

        <Section title="Run attempts" count={attempts.length}>
          {(task.status === 'failed' || task.status === 'blocked') &&
            (failureDetail || (latestErrorClass && FAILURE_NEXT_ACTIONS[latestErrorClass])) && (
              <Notice tone="warn">
                <p className="font-medium text-fg">
                  {latestErrorClass
                    ? `Next action · ${latestErrorClass.replace(/_/g, ' ')}`
                    : 'Why it stopped'}
                </p>
                {latestErrorClass && FAILURE_NEXT_ACTIONS[latestErrorClass] && (
                  <p>{FAILURE_NEXT_ACTIONS[latestErrorClass]}</p>
                )}
                {failureDetail && (
                  <p className="font-mono text-2xs break-words whitespace-pre-wrap text-fg-subtle">
                    {failureDetail.slice(0, 600)}
                  </p>
                )}
              </Notice>
            )}
          {attempts.length === 0 ? (
            <p className="text-xs text-fg-subtle">No execution attempts yet.</p>
          ) : (
            <Panel>
              <table className="data-table">
                <thead>
                  <tr>
                    <th className="w-12">#</th>
                    <th>Adapter</th>
                    <th>PID</th>
                    <th>Exit</th>
                    <th>Error class</th>
                    <th className="w-32">Status</th>
                  </tr>
                </thead>
                <tbody className="font-mono text-xs">
                  {attempts.map((a) => (
                    <tr key={a.id}>
                      <td className="text-fg-subtle tabular-nums">{a.attemptNo}</td>
                      <td>{resolveProviderLabel(providers, a.adapter)}</td>
                      <td className="text-fg-muted tabular-nums">{a.pid ?? '—'}</td>
                      <td className="text-fg-muted tabular-nums">{a.exitCode ?? '—'}</td>
                      <td className={a.errorClass ? 'text-bad' : 'text-fg-subtle'}>
                        {a.errorClass ?? '—'}
                      </td>
                      <td className="font-sans">
                        <StatusBadge status={a.status} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Panel>
          )}
        </Section>

        {taskArtifacts.length > 0 && (
          <Section title="Artifacts" count={taskArtifacts.length}>
            <Panel>
              <table className="data-table">
                <thead>
                  <tr>
                    <th className="w-36">Type</th>
                    <th>Path</th>
                    <th className="w-32">SHA-256</th>
                  </tr>
                </thead>
                <tbody className="font-mono text-xs">
                  {taskArtifacts.map((art) => (
                    <tr key={art.id}>
                      <td>{art.type}</td>
                      <td className="max-w-0 w-full truncate text-fg-muted">{art.path}</td>
                      <td className="text-fg-subtle">{art.sha256.slice(0, 12)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Panel>
          </Section>
        )}

        <Section title="Transcript" description="Sanitized events for this task, newest first.">
          <Panel>
            <div className="max-h-80 overflow-y-auto font-mono text-xs">
              {taskEvents.map((e) => (
                <div
                  key={e.id}
                  className="space-y-0.5 border-b border-line px-3 py-2 last:border-b-0"
                >
                  <div className="flex items-center justify-between gap-2 text-fg-subtle">
                    <span>
                      <span className="tabular-nums">{e.sequence}</span> ·{' '}
                      {resolveProviderLabel(providers, e.actor)} ·{' '}
                      <span className="text-fg">{e.type}</span>
                    </span>
                    <span className="tabular-nums">
                      {new Date(e.createdAt).toLocaleTimeString()}
                    </span>
                  </div>
                  <div
                    className="break-words whitespace-pre-wrap text-fg-muted"
                    title={JSON.stringify(e.payload)}
                  >
                    {formatEventPayload(e)}
                  </div>
                </div>
              ))}
              {taskEvents.length === 0 && (
                <div className="p-6 text-center text-fg-subtle">No events for this task yet.</div>
              )}
            </div>
          </Panel>
        </Section>
      </div>
    </div>
  );
}
