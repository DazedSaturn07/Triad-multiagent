import type React from 'react';
import { useEffect, useState } from 'react';
import {
  Activity,
  BookOpen,
  ClipboardCheck,
  FolderGit2,
  GitMerge,
  ListChecks,
  PanelLeftClose,
  FolderOpen,
  FolderPlus,
  PenSquare,
  Settings,
  X,
} from 'lucide-react';
import { StatusBadge } from './components/StatusBadge.js';
import { Button, Kbd } from './components/ui.js';
import { useTriadController } from './hooks/useTriadController.js';
import { useAppearance } from './hooks/useAppearance.js';
import { hasElectronBridge, pickRepoDialog } from './lib/ipc.js';
import { CommandCenterScreen } from './screens/CommandCenterScreen.js';
import { ContextExplorerScreen } from './screens/ContextExplorerScreen.js';
import { IntegrationScreen } from './screens/IntegrationScreen.js';
import { MissionComposerScreen } from './screens/MissionComposerScreen.js';
import { PlanReviewScreen } from './screens/PlanReviewScreen.js';
import { SettingsScreen } from './screens/SettingsScreen.js';
import { SetupScreen } from './screens/SetupScreen.js';
import { TaskDetailScreen } from './screens/TaskDetailScreen.js';

type ScreenId =
  'setup' | 'composer' | 'plan' | 'command' | 'task' | 'context' | 'integration' | 'settings';

interface NavItem {
  id: ScreenId;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
}

const NAV_GROUPS: Array<{ label: string; items: NavItem[] }> = [
  {
    label: 'Workspace',
    items: [
      { id: 'setup', label: 'Projects', icon: FolderGit2 },
      { id: 'composer', label: 'Mission', icon: PenSquare },
      { id: 'plan', label: 'Plan Review', icon: ClipboardCheck },
    ],
  },
  {
    label: 'Execution',
    items: [
      { id: 'command', label: 'Activity', icon: Activity },
      { id: 'task', label: 'Task Detail', icon: ListChecks },
      { id: 'context', label: 'Context', icon: BookOpen },
      { id: 'integration', label: 'Integration', icon: GitMerge },
    ],
  },
  { label: 'System', items: [{ id: 'settings', label: 'Settings', icon: Settings }] },
];
const NAV_ITEMS = NAV_GROUPS.flatMap((g) => g.items);

export function App() {
  const [screen, setScreen] = useState<ScreenId>('setup');
  const appearance = useAppearance();
  const [opening, setOpening] = useState(false);
  const ctrl = useTriadController();

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.altKey && !e.ctrlKey && !e.metaKey && e.key >= '1' && e.key <= '8') {
        const target = NAV_ITEMS[Number(e.key) - 1];
        if (target) {
          e.preventDefault();
          setScreen(target.id);
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const browse = async (initialize = false) => {
    setOpening(true);
    try {
      const path = await pickRepoDialog();
      if (path && (await ctrl.openProject(path, initialize))) setScreen('composer');
    } finally {
      setOpening(false);
    }
  };

  const collapsed = appearance.sidebarHidden;
  const pendingApprovals = ctrl.detail?.approvals.filter((a) => a.status === 'pending').length ?? 0;
  const integrationQueue = ctrl.detail?.tasks.filter((t) => t.status === 'integration').length ?? 0;
  const badgeFor = (id: ScreenId) =>
    id === 'command' ? pendingApprovals : id === 'integration' ? integrationQueue : 0;

  return (
    <div className="flex h-screen overflow-hidden">
      <nav
        aria-label="Primary Navigation"
        id="triad-sidebar"
        className={`flex shrink-0 flex-col overflow-hidden border-r border-line bg-sidebar transition-[width] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] ${
          collapsed ? 'w-14' : 'w-56'
        }`}
      >
        <div className="flex h-12 shrink-0 items-center border-b border-line px-2.5">
          <div
            aria-hidden={collapsed}
            className={`flex min-w-0 flex-1 items-center gap-2.5 overflow-hidden whitespace-nowrap transition-[max-width,opacity,padding] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] ${
              collapsed
                ? 'pointer-events-none max-w-0 pl-0 opacity-0'
                : 'max-w-44 pl-1.5 opacity-100'
            }`}
          >
            <svg viewBox="0 0 16 16" aria-hidden className="size-4 shrink-0 text-fg">
              <path
                d="M8 1.5 14.5 13h-13L8 1.5Z"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
              />
              <circle cx="8" cy="9.25" r="1.4" fill="currentColor" />
            </svg>
            <span className="text-base font-semibold tracking-tight">Triad</span>
          </div>
          <button
            type="button"
            onClick={() => appearance.setSidebarHidden((hidden) => !hidden)}
            aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            aria-controls="triad-sidebar"
            aria-expanded={!collapsed}
            title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            className="flex size-9 shrink-0 items-center justify-center rounded-md text-fg-muted transition-colors hover:bg-hover/60 hover:text-fg"
          >
            <PanelLeftClose
              className={`size-4 transition-transform duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] ${
                collapsed ? 'rotate-180' : 'rotate-0'
              }`}
            />
          </button>
        </div>

        <div
          aria-hidden={collapsed}
          className={`overflow-hidden border-line px-4 transition-[max-height,opacity,padding,border-color] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] ${
            collapsed
              ? 'pointer-events-none max-h-0 border-b-0 py-0 opacity-0'
              : 'max-h-24 border-b py-3 opacity-100'
          }`}
        >
          <div className="text-2xs text-fg-subtle">Project</div>
          <div className="mt-0.5 truncate text-sm font-medium">
            {ctrl.activeProject?.name ?? 'None open'}
          </div>
          {ctrl.detail && (
            <div className="mt-1.5 flex items-center justify-between gap-2">
              <span className="truncate font-mono text-2xs text-fg-subtle">
                {ctrl.detail.mission.id.slice(0, 8)}
              </span>
              <StatusBadge status={ctrl.detail.mission.status} />
            </div>
          )}
        </div>

        <div className="flex-1 overflow-x-hidden overflow-y-auto px-2 py-3">
          {NAV_GROUPS.map((group) => (
            <div key={group.label} className="mb-4">
              <div
                aria-hidden={collapsed}
                className={`overflow-hidden px-3 text-2xs font-medium whitespace-nowrap text-fg-subtle transition-[max-height,opacity,margin] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] ${
                  collapsed ? 'mb-0 max-h-0 opacity-0' : 'mb-1 max-h-5 opacity-100'
                }`}
              >
                {group.label}
              </div>
              <ul className="space-y-px">
                {group.items.map((item) => {
                  const Icon = item.icon;
                  const index = NAV_ITEMS.indexOf(item) + 1;
                  const active = screen === item.id;
                  const badge = badgeFor(item.id);
                  return (
                    <li key={item.id}>
                      <button
                        type="button"
                        onClick={() => setScreen(item.id)}
                        aria-current={active ? 'page' : undefined}
                        aria-label={item.label}
                        title={`${item.label} (Alt+${index})`}
                        className={`group relative flex h-8 w-full items-center gap-2.5 rounded-md px-3 text-sm transition-colors ${
                          active
                            ? 'bg-accent-muted font-semibold text-fg'
                            : 'text-fg-muted hover:bg-hover/60 hover:text-fg'
                        }`}
                      >
                        <span className="relative flex size-4 shrink-0 items-center justify-center">
                          <Icon className="size-4" />
                          {badge > 0 && (
                            <span
                              aria-hidden
                              className={`absolute -top-0.5 -right-0.5 size-1.5 rounded-full bg-warn transition-opacity duration-300 ${
                                collapsed ? 'opacity-100' : 'opacity-0'
                              }`}
                            />
                          )}
                        </span>
                        <span
                          className={`flex min-w-0 flex-1 items-center gap-2 overflow-hidden whitespace-nowrap transition-[opacity,max-width] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] ${
                            collapsed ? 'max-w-0 opacity-0' : 'max-w-36 opacity-100'
                          }`}
                        >
                          <span className="flex-1 truncate text-left">{item.label}</span>
                          {badge > 0 ? (
                            <span className="min-w-4 rounded bg-warn/15 px-1 text-center font-mono text-2xs text-warn">
                              {badge}
                            </span>
                          ) : (
                            <span className="font-mono text-2xs text-fg-subtle opacity-0 transition-opacity group-hover:opacity-100">
                              {index}
                            </span>
                          )}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </div>

        <div
          aria-hidden={collapsed}
          className={`flex items-center justify-between gap-2 overflow-hidden border-line px-3 whitespace-nowrap transition-[max-height,opacity,padding,border-color] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] ${
            collapsed
              ? 'pointer-events-none max-h-0 border-t-0 py-0 opacity-0'
              : 'max-h-10 border-t py-2.5 opacity-100'
          }`}
        >
          <span className="flex items-center gap-1 text-2xs text-fg-subtle">
            <Kbd>Alt</Kbd>+<Kbd>1–8</Kbd>
          </span>
        </div>
      </nav>

      <main className="min-w-0 flex-1 overflow-y-auto">
        <div className="flex min-h-12 flex-wrap items-center gap-2 border-b border-line bg-sidebar px-3 py-2 sm:px-5">
          <select
            className="field w-auto min-w-28 max-w-60 flex-1 sm:flex-none"
            aria-label="Current project"
            value={ctrl.activeProject?.id ?? ''}
            onChange={(event) => {
              const project = ctrl.projects.find(({ id }) => id === event.target.value);
              if (project) {
                ctrl.selectProject(project);
                setScreen('composer');
              }
            }}
          >
            <option value="" disabled>
              Choose a project
            </option>
            {ctrl.projects.map((project) => (
              <option key={project.id} value={project.id}>
                {project.name}
              </option>
            ))}
          </select>
          <Button variant="ghost" disabled={opening} onClick={() => void browse()}>
            <FolderOpen /> Open project
          </Button>
          <Button
            variant="ghost"
            title="Choose an empty folder to initialize a Git repository"
            disabled={opening}
            onClick={() => void browse(true)}
          >
            <FolderPlus /> Initialize repository
          </Button>
        </div>
        {(!hasElectronBridge() || ctrl.banner) && (
          <div className="sticky top-0 z-10 space-y-px border-b border-line bg-canvas/90 backdrop-blur">
            {!hasElectronBridge() && (
              <div className="flex h-9 items-center gap-2 px-6 text-xs text-fg-muted">
                <span aria-hidden className="size-1.5 rounded-full bg-warn" />
                Running outside the Electron runtime. IPC actions are disabled.
              </div>
            )}
            {ctrl.banner && (
              <div
                role={ctrl.banner.kind === 'error' ? 'alert' : 'status'}
                className={`flex min-h-9 items-center gap-2 px-6 py-1.5 text-xs ${
                  ctrl.banner.kind === 'error' ? 'bg-bad/10 text-fg' : 'text-fg-muted'
                }`}
              >
                <span
                  aria-hidden
                  className={`size-1.5 shrink-0 rounded-full ${ctrl.banner.kind === 'error' ? 'bg-bad' : 'bg-ok'}`}
                />
                <span className="flex-1">{ctrl.banner.text}</span>
                <button
                  type="button"
                  onClick={ctrl.clearBanner}
                  aria-label="Dismiss"
                  className="flex size-6 items-center justify-center rounded text-fg-subtle hover:bg-hover hover:text-fg"
                >
                  <X className="size-3.5" />
                </button>
              </div>
            )}
          </div>
        )}

        <div className="mx-auto max-w-[1240px] px-4 py-6 sm:px-7 sm:py-8">
          {screen === 'setup' && (
            <SetupScreen
              projects={ctrl.projects}
              activeProject={ctrl.activeProject}
              capabilities={ctrl.capabilities}
              probing={ctrl.probing}
              testResults={ctrl.testResults}
              testingProviders={ctrl.testingProviders}
              onTestProvider={ctrl.testProvider}
              onOpenProject={async (path) => {
                await ctrl.openProject(path);
              }}
              onSelectProject={ctrl.selectProject}
              onProbeProviders={ctrl.probeProviders}
              onContinueToComposer={() => setScreen('composer')}
              onOpenAccounts={() => setScreen('settings')}
            />
          )}

          {screen === 'composer' && (
            <MissionComposerScreen
              project={ctrl.activeProject}
              missions={ctrl.missions}
              providers={ctrl.config?.providers ?? []}
              key={ctrl.activeProject?.id ?? 'none'}
              capabilities={ctrl.capabilities}
              live={ctrl.config?.executionMode === 'live'}
              maxConcurrentRuns={ctrl.config?.limits.maxConcurrentRuns ?? 3}
              onOpenProject={() => setScreen('setup')}
              onOpenSettings={() => setScreen('settings')}
              onCreateAndPlan={async (prompt, providers) => {
                const ok = await ctrl.createAndPlanMission(prompt, providers);
                if (ok) setScreen('plan');
                return ok;
              }}
              onSelectMission={async (missionId) => {
                const mission = ctrl.missions.find(({ id }) => id === missionId);
                await ctrl.loadMissionDetail(missionId);
                setScreen(
                  mission && ['draft', 'planning', 'awaiting_approval'].includes(mission.status)
                    ? 'plan'
                    : 'command',
                );
              }}
            />
          )}

          {screen === 'plan' && (
            <PlanReviewScreen
              detail={ctrl.detail}
              providers={ctrl.config?.providers ?? []}
              onRegeneratePlan={ctrl.regeneratePlan}
              onApprovePlan={ctrl.approvePlan}
              onStartMission={async () => {
                const ok = await ctrl.startMission();
                if (ok) setScreen('command');
              }}
            />
          )}

          {screen === 'command' && (
            <CommandCenterScreen
              detail={ctrl.detail}
              events={ctrl.events}
              providers={ctrl.config?.providers ?? []}
              onStartMission={async () => {
                await ctrl.startMission();
              }}
              onPauseMission={ctrl.pauseMission}
              onCancelMission={ctrl.cancelMission}
              onResolveApproval={ctrl.resolveApproval}
              onReviewPlan={() => setScreen('plan')}
              onInspectMerges={() => setScreen('integration')}
              onSelectTask={(taskId) => {
                ctrl.setSelectedTaskId(taskId);
                setScreen('task');
              }}
            />
          )}

          {screen === 'task' && (
            <TaskDetailScreen
              detail={ctrl.detail}
              selectedTaskId={ctrl.selectedTaskId}
              events={ctrl.events}
              providers={ctrl.config?.providers ?? []}
              onSelectTask={ctrl.setSelectedTaskId}
              onRetryTask={ctrl.retryTask}
              onCancelTask={ctrl.cancelTask}
            />
          )}

          {screen === 'context' && (
            <ContextExplorerScreen detail={ctrl.detail} onRecordDecision={ctrl.recordDecision} />
          )}

          {screen === 'integration' && (
            <IntegrationScreen
              detail={ctrl.detail}
              providers={ctrl.config?.providers ?? []}
              onPreviewMerge={ctrl.previewMerge}
              onApproveMerge={ctrl.approveMerge}
            />
          )}

          {screen === 'settings' && (
            <SettingsScreen
              config={ctrl.config}
              project={ctrl.activeProject}
              detail={ctrl.detail}
              appearance={appearance}
              onReloadAccounts={ctrl.reloadAccounts}
              capabilities={ctrl.capabilities}
              secretStatus={ctrl.secretStatus}
              onSetApiKey={ctrl.setApiKey}
              onClearApiKey={ctrl.clearApiKey}
              onSaveConfig={ctrl.saveConfig}
              onExportMission={ctrl.exportMission}
              onBackupDatabase={ctrl.backupDatabase}
              onPruneLogs={ctrl.pruneLogs}
              onDeleteProjectData={ctrl.deleteProjectData}
            />
          )}
        </div>
      </main>
    </div>
  );
}
