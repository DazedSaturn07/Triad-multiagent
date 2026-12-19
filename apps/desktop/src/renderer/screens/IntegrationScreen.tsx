import { useEffect, useRef, useState } from 'react';
import {
  ReviewVerdictSchema,
  type MergePreview,
  type MissionDetail,
  type ProviderConfig,
} from '@triad/contracts';
import { GitMerge, Search } from 'lucide-react';
import { StatusBadge } from '../components/StatusBadge.js';
import {
  Button,
  EmptyState,
  Mono,
  Notice,
  PageHeader,
  Panel,
  Section,
  shortSha,
} from '../components/ui.js';
import { resolveProviderLabel } from '../lib/providers.js';

interface IntegrationScreenProps {
  detail: MissionDetail | null;
  providers: ProviderConfig[];
  onPreviewMerge: (taskId: string) => Promise<MergePreview | null>;
  onApproveMerge: (
    taskId: string,
    expectedBaseSha: string,
    expectedTaskSha: string,
  ) => Promise<void>;
}

function diffLineClass(line: string): string {
  if (line.startsWith('+++') || line.startsWith('---')) return 'text-fg-muted';
  if (line.startsWith('+')) return 'bg-ok/10 text-ok';
  if (line.startsWith('-')) return 'bg-bad/10 text-bad';
  if (line.startsWith('@@')) return 'text-run';
  return 'text-fg-muted';
}

export function IntegrationScreen({
  detail,
  providers,
  onPreviewMerge,
  onApproveMerge,
}: IntegrationScreenProps) {
  const [preview, setPreview] = useState<MergePreview | null>(null);
  const [busyTaskId, setBusyTaskId] = useState<string | null>(null);
  const activeMissionRef = useRef<string | null>(detail?.mission.id ?? null);

  const missionId = detail?.mission.id ?? null;
  activeMissionRef.current = missionId;
  const queueTasks = detail ? detail.tasks.filter((t) => t.status === 'integration') : [];
  const previewStillQueued = preview ? queueTasks.some((t) => t.id === preview.taskId) : false;

  useEffect(() => {
    setPreview(null);
    setBusyTaskId(null);
  }, [missionId]);

  useEffect(() => {
    if (preview && !previewStillQueued) {
      setPreview(null);
    }
  }, [preview, previewStillQueued]);

  if (!detail) {
    return (
      <EmptyState title="No mission selected">
        Select a mission to inspect its integration queue.
      </EmptyState>
    );
  }
  const approval = detail.approvals.find(
    (item) =>
      item.taskId === preview?.taskId &&
      item.action === 'merge_to_target' &&
      item.status === 'pending',
  );
  const parsedReview = ReviewVerdictSchema.safeParse(approval?.evidence.liveReview);
  const reviewed =
    approval?.evidence.headSha === preview?.headSha &&
    parsedReview.success &&
    parsedReview.data.verdict === 'approve';
  const diffText = preview ? preview.diffPreview || preview.diffStat || '(empty diff)' : '';

  return (
    <div className="space-y-8">
      <PageHeader
        title="Integration Queue"
        description="Merges run one at a time. Preview each branch with git merge-tree, then approve it explicitly. Conflicts always block and are never resolved automatically."
      />

      <Section title="Awaiting approval" count={queueTasks.length}>
        {queueTasks.length === 0 ? (
          <EmptyState title="Queue is empty">No tasks are waiting for merge approval.</EmptyState>
        ) : (
          <Panel>
            <table className="data-table">
              <thead>
                <tr>
                  <th className="w-24">Task</th>
                  <th>Title</th>
                  <th>Branch</th>
                  <th className="w-24">Base</th>
                  <th className="w-44" />
                </tr>
              </thead>
              <tbody>
                {queueTasks.map((t) => (
                  <tr key={t.id} className={preview?.taskId === t.id ? 'bg-raised' : ''}>
                    <td>
                      <Mono>{t.id}</Mono>
                    </td>
                    <td className="font-medium">{t.title}</td>
                    <td className="max-w-0 truncate">
                      <Mono>{t.branch ?? '—'}</Mono>
                    </td>
                    <td>
                      <Mono>{shortSha(t.baseSha)}</Mono>
                    </td>
                    <td className="text-right">
                      <Button
                        disabled={busyTaskId !== null}
                        onClick={async () => {
                          const reqMission = missionId;
                          setBusyTaskId(t.id);
                          try {
                            const nextPreview = await onPreviewMerge(t.id);
                            if (activeMissionRef.current === reqMission) {
                              setPreview(nextPreview);
                            }
                          } finally {
                            if (activeMissionRef.current === reqMission) {
                              setBusyTaskId(null);
                            }
                          }
                        }}
                      >
                        <Search /> Inspect Merge Preview
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Panel>
        )}
      </Section>

      {preview && (
        <Section
          title={
            <span className="font-mono text-xs font-normal">
              {preview.branch} <span className="text-fg-subtle">→</span> {preview.targetBranch}
            </span>
          }
          description={`${preview.changedFiles.length} file(s) changed · task ${shortSha(preview.headSha, 12)} · target ${shortSha(preview.targetHeadSha, 12)}`}
          actions={
            <Button
              variant="primary"
              disabled={
                preview.hasConflicts ||
                busyTaskId !== null ||
                Boolean(detail.mission.providers?.reviewerId && !reviewed)
              }
              onClick={async () => {
                setBusyTaskId(preview.taskId);
                try {
                  await onApproveMerge(preview.taskId, preview.targetHeadSha, preview.headSha);
                  setPreview(null);
                } finally {
                  setBusyTaskId(null);
                }
              }}
            >
              <GitMerge /> Approve & Integrate into {preview.targetBranch}
            </Button>
          }
        >
          {detail.mission.providers?.reviewerId && (
            <p className="px-4 py-3 text-xs text-fg-muted">
              {reviewed ? (
                <>
                  Reviewed by{' '}
                  <Mono>
                    {resolveProviderLabel(providers, detail.mission.providers.reviewerId)}
                  </Mono>{' '}
                  for this commit.
                </>
              ) : (
                'This commit needs a new code review before it can be merged.'
              )}
            </p>
          )}
          {preview.hasConflicts && (
            <Notice tone="bad">
              <p className="font-medium text-fg">Merge blocked by conflicts</p>
              <p>
                <Mono>{preview.conflictFiles.join(', ')}</Mono>. Resolve them in the worktree before
                retrying.
              </p>
            </Notice>
          )}
          {preview.targetDrifted && !preview.hasConflicts && (
            <Notice tone="warn">
              The target branch moved since this task started. git merge-tree reports a clean merge.
            </Notice>
          )}
          <Panel>
            <pre className="max-h-96 overflow-auto py-2 text-xs leading-5">
              {diffText.split('\n').map((line, i) => (
                <div key={i} className={`px-3 ${diffLineClass(line)}`}>
                  {line || ' '}
                </div>
              ))}
            </pre>
          </Panel>
        </Section>
      )}

      <Section title="Merge Ledger" count={detail.mergeAttempts.length}>
        {detail.mergeAttempts.length === 0 ? (
          <p className="text-xs text-fg-subtle">No merge attempts recorded yet.</p>
        ) : (
          <Panel>
            <table className="data-table">
              <thead>
                <tr>
                  <th>Task</th>
                  <th className="w-28">Before</th>
                  <th className="w-28">After</th>
                  <th>Conflicts</th>
                  <th className="w-32">Status</th>
                </tr>
              </thead>
              <tbody className="font-mono text-xs">
                {detail.mergeAttempts.map((m) => (
                  <tr key={m.id}>
                    <td>{m.taskId}</td>
                    <td className="text-fg-muted">{shortSha(m.integrationShaBefore)}</td>
                    <td className="text-fg-muted">{shortSha(m.integrationShaAfter)}</td>
                    <td className="text-fg-subtle">{m.conflictFiles.join(', ') || '—'}</td>
                    <td className="font-sans">
                      <StatusBadge status={m.status} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Panel>
        )}
      </Section>
    </div>
  );
}
