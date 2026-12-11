import { useEffect, useState } from 'react';
import type { CapabilityReport, Project, ProviderTestResult } from '@triad/contracts';
import { ArrowRight, FolderOpen, RefreshCw } from 'lucide-react';
import { StatusBadge } from '../components/StatusBadge.js';
import { Button, EmptyState, Mono, PageHeader, Panel, Section } from '../components/ui.js';
import { pickRepoDialog } from '../lib/ipc.js';
import { CLI_LABELS } from '../lib/providers.js';

interface SetupScreenProps {
  projects: Project[];
  activeProject: Project | null;
  capabilities: CapabilityReport[];
  probing: boolean;
  testResults: Record<string, ProviderTestResult>;
  testingProviders: string[];
  onTestProvider: (providerId: string) => Promise<void>;
  onOpenProject: (path: string) => Promise<void>;
  onSelectProject: (project: Project) => void;
  onProbeProviders: () => Promise<void>;
  onContinueToComposer: () => void;
  onOpenAccounts: () => void;
}

const KIND_LABEL: Record<string, string> = { cli: 'CLI', api: 'API', mock: 'Built-in' };

export function SetupScreen({
  projects,
  activeProject,
  capabilities,
  probing,
  testResults,
  testingProviders,
  onTestProvider,
  onOpenProject,
  onSelectProject,
  onProbeProviders,
  onContinueToComposer,
  onOpenAccounts,
}: SetupScreenProps) {
  const [repoInput, setRepoInput] = useState(activeProject?.repoPath ?? '');
  const [opening, setOpening] = useState(false);

  useEffect(() => {
    if (activeProject?.repoPath) {
      setRepoInput(activeProject.repoPath);
    }
  }, [activeProject?.repoPath]);

  const displayedCapabilities = capabilities.filter(
    ({ provider, status }) =>
      !(['codex', 'claude', 'gemini'].includes(provider) && status === 'binary_missing'),
  );
  const hasLiveProvider = displayedCapabilities.some(
    (c) => c.kind !== 'mock' && c.status === 'available',
  );

  const handleOpen = async (pathToOpen: string) => {
    if (!pathToOpen.trim()) return;
    setOpening(true);
    try {
      await onOpenProject(pathToOpen.trim());
    } finally {
      setOpening(false);
    }
  };

  const handleBrowse = async () => {
    const picked = await pickRepoDialog();
    if (picked) {
      setRepoInput(picked);
      await handleOpen(picked);
    }
  };

  return (
    <div className="space-y-8">
      <PageHeader
        title="Projects"
        description="Open a project folder, check your agents, and plan a mission."
        actions={
          <>
            <Button onClick={onOpenAccounts}>Connect accounts</Button>
            {activeProject && (
              <Button variant="primary" onClick={onContinueToComposer}>
                New mission <ArrowRight />
              </Button>
            )}
          </>
        }
      />

      <Section
        title="Project folder"
        actions={
          activeProject && (
            <span className="text-xs text-fg-muted">
              Active: {activeProject.name}{' '}
              {activeProject.defaultBranch && <Mono>({activeProject.defaultBranch})</Mono>}
            </span>
          )
        }
      >
        <form
          className="flex flex-col gap-2 sm:flex-row"
          onSubmit={(e) => {
            e.preventDefault();
            void handleOpen(repoInput);
          }}
        >
          <input
            type="text"
            value={repoInput}
            onChange={(e) => setRepoInput(e.target.value)}
            placeholder="Path to project folder (e.g. C:\Projects\my-app)"
            aria-label="Project folder path"
            spellCheck={false}
            className="field flex-1 font-mono text-xs"
          />
          <Button onClick={() => void handleBrowse()}>
            <FolderOpen /> Browse
          </Button>
          <Button variant="primary" type="submit" disabled={opening || !repoInput.trim()}>
            {opening ? 'Opening…' : 'Open Folder'}
          </Button>
        </form>

        {projects.length > 0 && (
          <Panel>
            <table className="data-table">
              <thead>
                <tr>
                  <th className="w-56">Project</th>
                  <th>Path</th>
                  <th className="w-24">Branch</th>
                </tr>
              </thead>
              <tbody>
                {projects.map((proj) => {
                  const active = activeProject?.id === proj.id;
                  return (
                    <tr
                      key={proj.id}
                      onClick={() => {
                        setRepoInput(proj.repoPath);
                        onSelectProject(proj);
                      }}
                      className={`cursor-pointer ${active ? 'bg-raised' : ''}`}
                    >
                      <td className="font-medium whitespace-nowrap">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setRepoInput(proj.repoPath);
                            onSelectProject(proj);
                          }}
                          className="flex items-center gap-2 text-left"
                          aria-pressed={active}
                        >
                          <span
                            aria-hidden
                            className={`size-1.5 rounded-full ${active ? 'bg-fg' : 'bg-transparent'}`}
                          />
                          {proj.name}
                        </button>
                      </td>
                      <td className="max-w-0 w-full truncate">
                        <Mono>{proj.repoPath}</Mono>
                      </td>
                      <td>
                        <Mono>{proj.defaultBranch || '—'}</Mono>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </Panel>
        )}
      </Section>

      <Section
        title="Providers"
        description="Probe checks that each CLI or endpoint is reachable. Test sends one short prompt to confirm sign-in, API key, and model. Add API and local model providers in Settings."
        actions={
          <Button disabled={probing} onClick={() => void onProbeProviders()}>
            <RefreshCw className={probing ? 'animate-spin' : ''} />
            {probing ? 'Probing…' : 'Probe Providers'}
          </Button>
        }
      >
        {displayedCapabilities.length === 0 ? (
          <EmptyState title={probing ? 'Probing providers…' : 'No providers probed yet'} />
        ) : (
          <Panel>
            <table className="data-table">
              <thead>
                <tr>
                  <th className="w-44">Provider</th>
                  <th className="w-36">Status</th>
                  <th className="w-48">Model</th>
                  <th>Details</th>
                  <th className="w-24" />
                </tr>
              </thead>
              <tbody>
                {displayedCapabilities.map((cap) => {
                  const test = testResults[cap.provider];
                  const testing = testingProviders.includes(cap.provider);
                  return (
                    <tr key={cap.provider}>
                      <td>
                        <div className="font-medium">
                          {cap.label ?? CLI_LABELS[cap.provider] ?? cap.provider}
                        </div>
                        <Mono className="text-2xs">
                          {KIND_LABEL[cap.kind] ?? cap.kind}
                          {cap.kind === 'cli' && cap.cliVersion ? ` · ${cap.cliVersion}` : ''}
                        </Mono>
                      </td>
                      <td>
                        <StatusBadge status={cap.status} />
                      </td>
                      <td className="max-w-0 truncate">
                        <Mono title={cap.model ?? undefined}>
                          {cap.model ?? (cap.kind === 'cli' ? 'CLI default' : '—')}
                        </Mono>
                      </td>
                      <td className="py-2 text-xs text-fg-muted">
                        <div className="break-words">{cap.message}</div>
                        {test && (
                          <div className={`mt-1 break-words ${test.ok ? 'text-ok' : 'text-bad'}`}>
                            Test{' '}
                            {test.ok ? 'passed' : `failed (${test.errorClass?.replace(/_/g, ' ')})`}
                            : {test.message}
                          </div>
                        )}
                      </td>
                      <td className="text-right">
                        {cap.kind !== 'mock' && (
                          <Button
                            disabled={testing || cap.status === 'binary_missing'}
                            onClick={() => void onTestProvider(cap.provider)}
                          >
                            {testing ? 'Testing…' : 'Test'}
                          </Button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </Panel>
        )}
        {displayedCapabilities.length > 0 && !hasLiveProvider && !probing && (
          <p className="text-xs text-fg-muted">
            No live CLI or API provider is ready yet. Use{' '}
            <button
              type="button"
              onClick={onOpenAccounts}
              className="font-medium text-fg underline underline-offset-2 hover:text-accent"
            >
              Connect accounts
            </button>{' '}
            to sign in or add an API/local model, or use Mock mode for offline evaluation.
          </p>
        )}
      </Section>
      <Section title="Isolation boundary">
        <dl className="grid gap-px overflow-hidden rounded-lg border border-line bg-line sm:grid-cols-3">
          {[
            ['Write tasks', 'Each runs in its own Git worktree pinned to a base commit.'],
            ['Protected branch', 'Merges require explicit human approval. No auto-push.'],
            [
              'Process scope',
              'Provider CLIs run under your OS account unless OS sandboxing is configured.',
            ],
          ].map(([term, text]) => (
            <div key={term} className="bg-surface px-4 py-3">
              <dt className="text-xs font-medium">{term}</dt>
              <dd className="mt-0.5 text-xs text-fg-muted">{text}</dd>
            </div>
          ))}
        </dl>
      </Section>
    </div>
  );
}
