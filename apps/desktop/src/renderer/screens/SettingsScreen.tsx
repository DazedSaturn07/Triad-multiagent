import type { ReactNode } from 'react';
import { useCallback, useState } from 'react';
import type { CapabilityReport, MissionDetail, Project, TriadConfig } from '@triad/contracts';
import { DatabaseBackup, Download, Trash2 } from 'lucide-react';
import { AccountConnect } from '../components/AccountConnect.js';
import { ACCENTS, THEMES, type useAppearance } from '../hooks/useAppearance.js';
import { ProvidersEditor } from '../components/ProvidersEditor.js';
import { Button, PageHeader } from '../components/ui.js';

interface SettingsScreenProps {
  config: TriadConfig | null;
  project: Project | null;
  detail: MissionDetail | null;
  appearance: ReturnType<typeof useAppearance>;
  onReloadAccounts: () => Promise<void>;
  capabilities: CapabilityReport[];
  secretStatus: { available: boolean; storedProviderIds: string[] };
  onSetApiKey: (providerId: string, apiKey: string) => Promise<boolean>;
  onClearApiKey: (providerId: string) => Promise<void>;
  onSaveConfig: (next: TriadConfig) => Promise<boolean>;
  onExportMission: (format: 'json' | 'md') => Promise<void>;
  onBackupDatabase: () => Promise<void>;
  onPruneLogs: (retentionDays: number) => Promise<void>;
  onDeleteProjectData: (projectId: string) => Promise<void>;
}

type NumericLimit = keyof TriadConfig['limits'];

const LIMIT_FIELDS: Array<{
  key: NumericLimit;
  label: string;
  hint: string;
  min: number;
  max: number;
  step?: number;
}> = [
  {
    key: 'maxConcurrentRuns',
    label: 'Concurrent runs',
    hint: 'Maximum active tasks and reviews per mission',
    min: 1,
    max: 21,
  },
  {
    key: 'runTimeoutSeconds',
    label: 'Run timeout',
    hint: 'Seconds, 30 to 14,400',
    min: 30,
    max: 14400,
  },
  {
    key: 'maxContextChars',
    label: 'Context budget',
    hint: 'Characters per context packet',
    min: 2000,
    max: 200000,
    step: 1000,
  },
  {
    key: 'maxCritiqueRounds',
    label: 'Plan revisions',
    hint: 'Additional planning rounds after the initial plan',
    min: 0,
    max: 5,
  },
  {
    key: 'maxFixAttempts',
    label: 'Fix attempts',
    hint: 'Allowed worker retries per task',
    min: 0,
    max: 5,
  },
  {
    key: 'maxLogBytesPerRun',
    label: 'Run log limit',
    hint: 'Bytes of provider output retained per run',
    min: 10_000,
    max: 50_000_000,
    step: 10_000,
  },
  {
    key: 'logRetentionDays',
    label: 'Log retention',
    hint: 'Days to keep provider stream output',
    min: 1,
    max: 365,
  },
];

const INVARIANTS: Array<[string, string]> = [
  ['IPC transport', 'Loopback only'],
  ['CLI sign-in', 'Managed by the provider'],
  ['Push to remotes', 'Disabled'],
  ['Protected branch merge', 'Requires approval'],
];

function Row({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="grid items-center gap-2 px-4 py-3 sm:grid-cols-[1fr_16rem]">
      <div>
        <div className="text-sm">{label}</div>
        {hint && <div className="text-xs text-fg-subtle">{hint}</div>}
      </div>
      <div className="sm:justify-self-end sm:w-full">{children}</div>
    </div>
  );
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-2">
      <h2 className="text-sm font-semibold">{title}</h2>
      <div className="divide-y divide-line rounded-lg border border-line bg-surface">
        {children}
      </div>
    </section>
  );
}

export function SettingsScreen({
  config,
  project,
  detail,
  appearance,
  onReloadAccounts,
  capabilities,
  secretStatus,
  onSetApiKey,
  onClearApiKey,
  onSaveConfig,
  onExportMission,
  onBackupDatabase,
  onPruneLogs,
  onDeleteProjectData,
}: SettingsScreenProps) {
  const [tab, setTab] = useState<'Accounts' | 'Execution' | 'Appearance' | 'Data'>('Accounts');
  const [draft, setDraft] = useState<TriadConfig | null>(null);
  const [saving, setSaving] = useState(false);

  const current = draft ?? config;
  const dirty = draft !== null && JSON.stringify(draft) !== JSON.stringify(config);
  const reloadAccounts = useCallback(async () => {
    if (!dirty) setDraft(null);
    await onReloadAccounts();
  }, [dirty, onReloadAccounts]);
  if (!current) {
    return <p className="text-sm text-fg-muted">Loading configuration…</p>;
  }

  return (
    <div className="max-w-4xl space-y-8">
      <PageHeader
        title="Settings"
        description="Providers, execution limits, appearance, backups, and exports. Provider and limit changes apply after Save."
        actions={
          <div className="flex items-center gap-2">
            {dirty && (
              <>
                <span className="text-xs text-warn">Unsaved changes</span>
                <Button variant="ghost" disabled={saving} onClick={() => setDraft(null)}>
                  Discard
                </Button>
              </>
            )}
            <Button
              variant="primary"
              disabled={saving || !dirty}
              onClick={async () => {
                setSaving(true);
                try {
                  if (await onSaveConfig(current)) setDraft(null);
                } finally {
                  setSaving(false);
                }
              }}
            >
              {saving ? 'Saving…' : 'Save Settings'}
            </Button>
          </div>
        }
      />

      <nav
        aria-label="Settings sections"
        className="flex flex-wrap gap-1 rounded-lg border border-line bg-surface p-1"
      >
        {(['Accounts', 'Execution', 'Appearance', 'Data'] as const).map((name) => (
          <Button
            key={name}
            aria-current={tab === name ? 'page' : undefined}
            variant={tab === name ? 'secondary' : 'ghost'}
            onClick={() => setTab(name)}
          >
            {name}
          </Button>
        ))}
      </nav>
      {tab === 'Accounts' && (
        <>
          <AccountConnect providers={current.providers} dirty={dirty} onReload={reloadAccounts} />
          <ProvidersEditor
            providers={current.providers}
            savedIds={new Set((config?.providers ?? []).map((p) => p.id))}
            capabilities={capabilities}
            secretStatus={secretStatus}
            onChange={(providers) => setDraft({ ...current, providers })}
            onSetApiKey={onSetApiKey}
            onClearApiKey={onClearApiKey}
          />
        </>
      )}

      {tab === 'Execution' && (
        <Group title="Execution">
          <Row label="Adapter mode" hint="Mock mode runs offline simulated workers.">
            <select
              value={current.executionMode}
              onChange={(e) =>
                setDraft({ ...current, executionMode: e.target.value as 'live' | 'mock' })
              }
              className="field"
            >
              <option value="live">Live provider CLIs</option>
              <option value="mock">Offline mock workers</option>
            </select>
          </Row>
          {LIMIT_FIELDS.map((f) => (
            <Row key={f.key} label={f.label} hint={f.hint}>
              <input
                type="number"
                aria-label={f.label}
                min={f.min}
                max={f.max}
                step={f.step}
                value={current.limits[f.key]}
                onChange={(e) =>
                  setDraft({
                    ...current,
                    limits: { ...current.limits, [f.key]: Number(e.target.value) },
                  })
                }
                className="field text-right font-mono tabular-nums"
              />
            </Row>
          ))}
        </Group>
      )}

      {tab === 'Appearance' && (
        <Group title="Appearance">
          <Row label="Color theme">
            <select
              aria-label="Color theme"
              className="field"
              value={appearance.theme}
              onChange={(event) => {
                const selected = THEMES.find(({ id }) => id === event.target.value);
                if (selected) appearance.setTheme(selected.id);
              }}
            >
              {THEMES.map(({ id, label }) => (
                <option key={id} value={id}>
                  {label}
                </option>
              ))}
            </select>
          </Row>
          <Row label="Accent color" hint="Applies to primary actions and navigation.">
            <div className="flex flex-wrap items-center gap-2">
              {ACCENTS.map(([name, color]) => (
                <button
                  key={name}
                  type="button"
                  title={name}
                  aria-label={name}
                  aria-pressed={appearance.accent === color}
                  className="size-7 rounded-full border border-line aria-pressed:ring-2 aria-pressed:ring-focus"
                  style={{ backgroundColor: color }}
                  onClick={() => appearance.setAccent(color)}
                />
              ))}
              <input
                type="color"
                aria-label="Custom accent color"
                value={appearance.accent}
                className="size-8 cursor-pointer rounded border border-line bg-surface"
                onChange={(event) => appearance.setAccent(event.target.value)}
              />
            </div>
          </Row>
          <Row
            label="Left sidebar"
            hint="Collapse to a compact icon rail or expand full navigation labels."
          >
            <Button
              className="w-full"
              onClick={() => appearance.setSidebarHidden(!appearance.sidebarHidden)}
            >
              {appearance.sidebarHidden ? 'Expand sidebar' : 'Collapse sidebar'}
            </Button>
          </Row>
        </Group>
      )}

      {tab === 'Data' && (
        <>
          <Group title="Security invariants">
            {INVARIANTS.map(([label, value]) => (
              <Row key={label} label={label}>
                <span className="flex items-center gap-1.5 text-xs text-fg-muted sm:justify-end">
                  <span aria-hidden className="size-1.5 rounded-full bg-ok" />
                  {value}
                </span>
              </Row>
            ))}
          </Group>

          <Group title="Data">
            <Row label="Online backup" hint="Copies the SQLite database while Triad runs.">
              <Button className="w-full" onClick={() => void onBackupDatabase()}>
                <DatabaseBackup /> Back Up Database
              </Button>
            </Row>
            <Row
              label="Log retention"
              hint={`Prunes stream output older than ${current.limits.logRetentionDays} days. Audit events are kept.`}
            >
              <Button
                className="w-full"
                onClick={() => void onPruneLogs(current.limits.logRetentionDays)}
              >
                Prune Logs
              </Button>
            </Row>
            <Row
              label="Mission export"
              hint={detail ? 'Scrubbed report of the selected mission.' : 'Select a mission first.'}
            >
              <div className="flex gap-2">
                <Button
                  className="flex-1"
                  disabled={!detail}
                  onClick={() => void onExportMission('md')}
                >
                  <Download /> Markdown
                </Button>
                <Button
                  className="flex-1"
                  disabled={!detail}
                  onClick={() => void onExportMission('json')}
                >
                  <Download /> JSON
                </Button>
              </div>
            </Row>
            {project && (
              <Row
                label="Delete mission records"
                hint={`Removes ${project.name} from Triad. Existing worktrees and exports stay on disk.`}
              >
                <Button
                  variant="danger"
                  className="w-full"
                  onClick={() => {
                    if (
                      window.confirm('Remove the Triad mission records for ' + project.name + '?')
                    ) {
                      void onDeleteProjectData(project.id);
                    }
                  }}
                >
                  <Trash2 /> Delete Data
                </Button>
              </Row>
            )}
          </Group>
        </>
      )}
    </div>
  );
}
