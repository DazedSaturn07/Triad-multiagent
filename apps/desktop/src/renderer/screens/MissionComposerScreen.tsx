import { useState } from 'react';
import { ArrowRight, Bot, FolderOpen, UsersRound } from 'lucide-react';
import {
  MAX_MISSION_WORKERS,
  type CapabilityReport,
  type Mission,
  type MissionProviders,
  type Project,
  type ProviderConfig,
} from '@triad/contracts';
import { StatusBadge } from '../components/StatusBadge.js';
import { Button, EmptyState, Kbd, Mono, PageHeader, Panel, Section } from '../components/ui.js';
import { providerLabel } from '../lib/providers.js';

interface MissionComposerScreenProps {
  project: Project | null;
  missions: Mission[];
  providers: ProviderConfig[];
  capabilities: CapabilityReport[];
  live: boolean;
  maxConcurrentRuns: number;
  onOpenProject: () => void;
  onOpenSettings: () => void;
  onCreateAndPlan: (prompt: string, providers?: MissionProviders) => Promise<boolean>;
  onSelectMission: (missionId: string) => Promise<void>;
}

export function MissionComposerScreen({
  project,
  missions,
  providers,
  capabilities,
  live,
  maxConcurrentRuns,
  onOpenProject,
  onOpenSettings,
  onCreateAndPlan,
  onSelectMission,
}: MissionComposerScreenProps) {
  const [prompt, setPrompt] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [teamMode, setTeamMode] = useState<'auto' | 'custom'>('auto');
  const [workerCount, setWorkerCount] = useState(2);
  const [parallel, setParallel] = useState(maxConcurrentRuns);
  const [workerSelection, setWorkerSelection] = useState<string[] | null>(null);
  const [reviewer, setReviewer] = useState('');
  const available = new Set(
    capabilities.filter(({ status }) => status === 'available').map(({ provider }) => provider),
  );
  const enabled = providers.filter(({ enabled }) => enabled);
  const reviewers = enabled.filter((p) => p.type === 'cli' && (p.adapter ?? p.id) === 'codex');
  const workers = enabled.filter(({ id }) => id !== reviewer);
  const ready = workers
    .filter(({ id }) => available.has(id))
    .sort(
      (a, b) => Number(b.type === 'cli' && !!b.adapter) - Number(a.type === 'cli' && !!a.adapter),
    );
  const effectiveSelection = workerSelection ?? ready.slice(0, 2).map(({ id }) => id);
  const selected =
    teamMode === 'auto'
      ? ready.slice(0, workerCount).map(({ id }) => id)
      : workers
          .filter(({ id }) => effectiveSelection.includes(id) && available.has(id))
          .map(({ id }) => id);
  const readyTeam =
    selected.length > 0 &&
    selected.every((id) => available.has(id)) &&
    (!reviewer || (reviewers.some(({ id }) => id === reviewer) && available.has(reviewer)));
  const maxParallel = Math.max(1, Math.min(parallel, maxConcurrentRuns, selected.length));
  const canSubmit = Boolean(prompt.trim()) && !submitting && (!live || readyTeam);

  if (!project)
    return (
      <EmptyState title="Choose a project">
        <p className="mb-4">Open a project folder to start a mission.</p>
        <Button variant="primary" onClick={onOpenProject}>
          <FolderOpen /> Go to Projects
        </Button>
      </EmptyState>
    );

  const submit = async () => {
    if (!canSubmit) return;
    setSubmitting(true);
    try {
      const ok = await onCreateAndPlan(
        prompt.trim(),
        live
          ? {
              workerIds: selected,
              reviewerId: reviewer || null,
              maxParallel,
              allocation: teamMode === 'auto' ? 'planner' : 'balanced',
            }
          : undefined,
      );
      if (ok) setPrompt('');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="space-y-8">
      <PageHeader
        title="New mission"
        description={
          <>
            Plan a change for <strong>{project.name}</strong>
            {project.defaultBranch && (
              <>
                {' '}
                on <Mono>{project.defaultBranch}</Mono>
              </>
            )}
            .
          </>
        }
      />
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
        className="grid items-start gap-5 xl:grid-cols-[1.2fr_1fr]"
      >
        <div className="space-y-3 rounded-xl border border-line bg-surface p-5">
          <div className="flex items-center justify-between gap-2">
            <label htmlFor="mission-prompt" className="font-semibold">
              What should change?
            </label>
            <Button
              variant="ghost"
              onClick={() =>
                setPrompt(
                  'Add CSV export to the existing report screen. Keep the filters applied in the export, and add a focused test for the generated file.',
                )
              }
            >
              Use example
            </Button>
          </div>
          <textarea
            id="mission-prompt"
            rows={8}
            value={prompt}
            maxLength={20000}
            onChange={(event) => setPrompt(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
                event.preventDefault();
                void submit();
              }
            }}
            placeholder="Describe the change, constraints, and how you will verify it."
            className="field min-h-48 resize-y"
          />
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span className="text-xs text-fg-muted">
              <Kbd>Ctrl</Kbd> <Kbd>Enter</Kbd>
              {prompt.length > 0 && (
                <span className="ml-3 font-mono text-2xs text-fg-subtle tabular-nums">
                  {prompt.length.toLocaleString()} / 20,000
                </span>
              )}
            </span>
            <Button variant="primary" type="submit" disabled={!canSubmit}>
              {submitting ? 'Generating plan…' : 'Generate plan'} <ArrowRight />
            </Button>
          </div>
        </div>

        {live && (
          <fieldset className="space-y-4 rounded-xl border border-line bg-surface p-5">
            <div className="flex items-center justify-between gap-3">
              <h2 className="flex items-center gap-2 font-semibold">
                <UsersRound size={16} /> Agent team
              </h2>
              <Button variant="ghost" onClick={onOpenSettings}>
                Manage accounts
              </Button>
            </div>
            <div
              role="group"
              aria-label="Worker assignment"
              className="grid grid-cols-2 gap-1 rounded-lg border border-line bg-canvas p-1"
            >
              <Button
                className="w-full"
                variant={teamMode === 'auto' ? 'secondary' : 'ghost'}
                aria-pressed={teamMode === 'auto'}
                onClick={() => setTeamMode('auto')}
              >
                Automatic
              </Button>
              <Button
                className="w-full"
                variant={teamMode === 'custom' ? 'secondary' : 'ghost'}
                aria-pressed={teamMode === 'custom'}
                onClick={() => setTeamMode('custom')}
              >
                Choose workers
              </Button>
            </div>
            {teamMode === 'auto' ? (
              <label className="block space-y-1 text-xs text-fg-muted">
                Worker count
                <select
                  className="field"
                  value={Math.min(workerCount, Math.max(1, ready.length))}
                  onChange={(event) => setWorkerCount(Number(event.target.value))}
                >
                  {Array.from(
                    { length: Math.max(1, Math.min(MAX_MISSION_WORKERS, ready.length)) },
                    (_, index) => (
                      <option key={index} value={index + 1}>
                        {index + 1}
                      </option>
                    ),
                  )}
                </select>
              </label>
            ) : (
              <div
                className="max-h-56 space-y-1 overflow-y-auto rounded-lg border border-line p-1"
                aria-label="Available workers"
              >
                {workers.map((profile) => {
                  const isReady = available.has(profile.id);
                  const checked = isReady && effectiveSelection.includes(profile.id);
                  return (
                    <label
                      key={profile.id}
                      className={`flex items-center gap-3 rounded-md px-2 py-2 ${
                        isReady ? 'cursor-pointer hover:bg-hover' : 'cursor-not-allowed opacity-50'
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={!isReady}
                        onChange={(event) =>
                          setWorkerSelection(() => {
                            const base = effectiveSelection;
                            return event.target.checked
                              ? [...new Set([...base, profile.id])]
                              : base.filter((id) => id !== profile.id);
                          })
                        }
                      />
                      <span className="min-w-0 flex-1 truncate text-sm">
                        {providerLabel(profile)}
                      </span>
                      <span
                        className="max-w-28 truncate text-xs text-fg-muted"
                        title={profile.model || 'Provider default'}
                      >
                        {!isReady ? 'Unavailable' : profile.model || 'Default model'}
                      </span>
                    </label>
                  );
                })}
              </div>
            )}
            {teamMode === 'auto' && selected.length > 0 && (
              <ul className="flex flex-wrap gap-1.5" aria-label="Selected workers">
                {selected.map((id) => {
                  const profile = workers.find((entry) => entry.id === id);
                  return (
                    <li
                      key={id}
                      className="flex items-center gap-1.5 rounded-md border border-line bg-raised px-2 py-1 text-xs"
                    >
                      <Bot size={13} />
                      {profile ? providerLabel(profile) : id}
                    </li>
                  );
                })}
              </ul>
            )}
            <label className="block space-y-1 text-xs text-fg-muted">
              Code reviewer
              <select
                className="field"
                value={reviewer}
                onChange={(event) => setReviewer(event.target.value)}
              >
                <option value="">Built-in checks</option>
                {reviewers.map((profile) => (
                  <option key={profile.id} value={profile.id} disabled={!available.has(profile.id)}>
                    {providerLabel(profile)}
                  </option>
                ))}
              </select>
            </label>
            <label className="block space-y-1 text-xs text-fg-muted">
              Concurrent runs
              <select
                className="field"
                value={maxParallel}
                onChange={(event) => setParallel(Number(event.target.value))}
              >
                {Array.from(
                  { length: Math.max(1, Math.min(maxConcurrentRuns, selected.length)) },
                  (_, index) => (
                    <option key={index} value={index + 1}>
                      {index + 1}
                    </option>
                  ),
                )}
              </select>
            </label>
            {!readyTeam && (
              <p role="status" className="text-xs text-warn">
                Choose an available worker and, if desired, a separate Codex reviewer.
              </p>
            )}
          </fieldset>
        )}
      </form>

      {missions.length > 0 && (
        <Section title="Recent missions" count={missions.length}>
          <Panel>
            <ul className="divide-y divide-line">
              {missions.map((mission) => (
                <li key={mission.id}>
                  <button
                    className="flex w-full items-center gap-4 px-4 py-3 text-left hover:bg-raised"
                    type="button"
                    onClick={() => void onSelectMission(mission.id)}
                  >
                    <span className="min-w-0 flex-1 truncate">{mission.prompt}</span>
                    <span className="hidden text-xs text-fg-muted md:inline">
                      {new Date(mission.updatedAt).toLocaleDateString()}
                    </span>
                    <StatusBadge status={mission.status} />
                    <ArrowRight size={14} />
                  </button>
                </li>
              ))}
            </ul>
          </Panel>
        </Section>
      )}
    </div>
  );
}
