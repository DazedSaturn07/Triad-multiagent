// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { App } from '../src/renderer/App.js';
import { bridge, detail, mission, second, config, event } from './bridge.js';

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const button = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>('button', { name });
const click = (name: string | RegExp) => fireEvent.click(button(name));
const change = (field: HTMLElement, value: string) =>
  fireEvent.change(field, { target: { value } });
const task = {
  id: 't1',
  title: 'Add pagination',
  objective: 'Limit results per page',
  status: 'integration',
  branch: 'feature',
  baseSha: '12345678',
  dependencies: [],
  acceptanceCriteria: ['Page two loads'],
  providerPreference: 'codex',
};
const other = { ...task, id: 't2', title: 'Update docs', dependencies: ['t1'], status: 'failed' };
const team = {
  workerIds: ['codex', 'claude'],
  reviewerId: null,
  maxParallel: 2,
  allocation: 'planner',
};
const plan = {
  id: 'plan',
  revision: 1,
  status: 'critiqued',
  planJson: { tasks: [task, other], questions: ['Page size?'], summary: 'Pagination' },
  critiques: [{ criticId: 'tests', findings: [] }],
  markdown: 'Pagination steps',
};
const snapshot = {
  ...detail,
  mission: { ...mission, providers: team },
  tasks: [task, other],
  plans: [plan],
  attempts: [
    {
      id: 'a1',
      taskId: 't2',
      adapter: 'claude',
      status: 'failed',
      errorClass: 'timeout',
      exitCode: 1,
    },
  ],
  approvals: [
    { id: 'ap', taskId: 't1', action: 'merge_to_target', status: 'pending', evidence: {} },
  ],
  recentEvents: [
    { ...event(1), payload: { taskId: 't1', text: 'Page ready' } },
    {
      ...event(2, 'task.status_changed'),
      payload: {
        taskId: 't2',
        from: 'running',
        to: 'failed',
        errorClass: 'timeout',
        reason: 'Slow provider',
      },
    },
  ],
  contextRecords: [
    {
      id: 'r1',
      title: 'Design decision',
      kind: 'note',
      bodyOrPath: 'Use numbered pages',
      sha256: 'abcdef',
      verificationStatus: 'verified',
    },
  ],
  mergeAttempts: [],
  artifacts: [
    { id: 'art', taskId: 't2', type: 'context_packet', path: 'packet.json', sha256: '12345678' },
  ],
};
const preview = {
  taskId: 't1',
  branch: 'feature',
  targetBranch: 'main',
  headSha: '87654321',
  targetHeadSha: '12345678',
  changedFiles: ['list.ts'],
  diffPreview: '--- a/list.ts\n+++ b/list.ts\n@@ -1 +1 @@\n-old line\n+new line\n unchanged',
  hasConflicts: false,
  conflictFiles: [],
};

async function launch(live = false) {
  const api = bridge();
  const { responses } = api;
  responses['mission.get'] = snapshot;
  responses['mission.metrics'] = {
    missionId: mission.id,
    tasks: { total: 2, done: 0, failed: 1, blocked: 0 },
    attempts: { total: 1, retries: 0, byErrorClass: { timeout: 1 } },
    verification: { passRate: 0.5, mergeAttempts: 2, conflicts: 1, merged: 1, testFailed: 0 },
    taskDurationMs: { p50: 50, p95: 1300, count: 1 },
    contextPacketChars: { mean: 120, max: 140 },
    providerAvailability: [],
  };
  responses['integration.preview'] = preview;
  responses['integration.approve'] = { message: 'Merged page changes' };
  responses['decision.record'] = { key: 'page', revision: 2 };
  const providers = ['codex', 'claude', 'antigravity'].map((id) => ({
    id,
    label: id,
    type: 'cli',
    enabled: true,
    model: '',
  }));
  responses['config.get'] = { ...config, executionMode: live ? 'live' : 'mock', providers };
  responses['providers.probe'] = providers.map(({ id }) => ({
    provider: id,
    kind: 'cli',
    status: id === 'antigravity' ? 'auth_required' : 'available',
    label: id,
    models: [],
    message: 'Checked ' + id,
  }));
  render(<App />);
  await screen.findByRole('option', { name: second.name });
  return api;
}

async function selectMission() {
  click('Mission');
  fireEvent.click(await screen.findByText(mission.prompt));
  await screen.findByText('Command Center');
}

it('shows the offline warning and honors keyboard navigation and sidebar preferences', () => {
  render(<App />);
  expect(screen.getByText(/outside the Electron runtime/)).toBeTruthy();
  fireEvent.keyDown(window, { key: '2', altKey: true });
  expect(screen.getByText('Choose a project', { selector: 'h2, h3, div, p' })).toBeTruthy();
  click('Collapse sidebar');
  expect(localStorage.getItem('triad.sidebar')).toBe('hidden');
  expect(button('Expand sidebar').getAttribute('aria-expanded')).toBe('false');
  fireEvent.keyDown(window, { key: '3', altKey: true, ctrlKey: true });
  expect(button('Mission').getAttribute('aria-current')).toBe('page');
});

it('initializes the chosen folder, submits a trimmed prompt and edits the assignment for a dependent task', async () => {
  const { invoke } = await launch();
  click('Initialize repository');
  const input = await screen.findByPlaceholderText(/Describe the change/);
  expect(invoke).toHaveBeenCalledWith('project.initialize', { path: second.repoPath });
  expect(button(/Generate plan/).disabled).toBe(true);
  click('Dismiss');
  change(input, '  Add pagination  ');
  fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true });
  await screen.findByText(/Plan Review · Revision/);
  expect(invoke).toHaveBeenCalledWith('mission.create', {
    projectId: second.id,
    prompt: 'Add pagination',
    providers: undefined,
  });
  const graph = screen.getByRole('region', { name: 'Task Dependency Graph' });
  expect(graph.querySelectorAll('path[marker-end]')).toHaveLength(1);
  change(screen.getByLabelText('Worker for Update docs'), 'claude');
  click(/Approve Plan/);
  await waitFor(() =>
    expect(invoke).toHaveBeenCalledWith('mission.approvePlan', {
      missionId: 'm1',
      revision: 1,
      assignments: { t2: 'claude' },
    }),
  );
});

it('excludes unavailable workers and caps concurrency to the chosen team', async () => {
  const { invoke } = await launch(true);
  change(screen.getByLabelText('Current project'), 'p2');
  click('Use example');
  click('Choose workers');
  const checks = screen.getAllByRole<HTMLInputElement>('checkbox');
  expect(checks).toHaveLength(3);
  expect(checks[2]?.disabled).toBe(true);
  fireEvent.click(checks[0] as HTMLInputElement);
  fireEvent.click(checks[1] as HTMLInputElement);
  expect(button(/Generate plan/).disabled).toBe(true);
  fireEvent.click(checks[1] as HTMLInputElement);
  click(/Generate plan/);
  await screen.findByText(/Plan Review · Revision/);
  expect(invoke).toHaveBeenCalledWith(
    'mission.create',
    expect.objectContaining({
      providers: {
        workerIds: ['claude'],
        reviewerId: null,
        allocation: 'balanced',
        maxParallel: 1,
      },
    }),
  );
});

it('filters the ledger, opens the failed task and retries the correct worker', async () => {
  const { invoke } = await launch();
  await selectMission();
  expect(await screen.findByText('50%')).toBeTruthy();
  expect(screen.getByText('Page ready')).toBeTruthy();
  change(screen.getByLabelText('Filter events'), 'TIMEOUT');
  expect(screen.queryByText('Page ready')).toBeNull();
  expect(screen.getByText('Slow provider')).toBeTruthy();
  fireEvent.click(screen.getByText('Update docs'));
  expect(screen.getByText('packet.json')).toBeTruthy();
  click(/Retry/);
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('task.retry', { taskId: 't2' }));
});

it('blocks conflicts, displays the new diff and sends exactly the hashes from the refreshed preview', async () => {
  const { responses, invoke } = await launch();
  await selectMission();
  click('Inspect merges');
  responses['integration.preview'] = { ...preview, hasConflicts: true, conflictFiles: ['list.ts'] };
  click(/Inspect Merge Preview/);
  await screen.findByText('Merge blocked by conflicts');
  expect(button(/Approve & Integrate/).disabled).toBe(true);
  responses['integration.preview'] = { ...preview, targetHeadSha: 'abcdef12' };
  click(/Inspect Merge Preview/);
  await waitFor(() => expect(button(/Approve & Integrate/).disabled).toBe(false));
  expect(screen.getByText('+new line')).toBeTruthy();
  click(/Approve & Integrate/);
  await screen.findByText('Merged page changes');
  expect(invoke).toHaveBeenCalledWith('integration.approve', {
    taskId: 't1',
    expectedBaseSha: 'abcdef12',
    expectedTaskSha: preview.headSha,
  });
});

it('filters context records and requires a complete decision before writing', async () => {
  const { invoke } = await launch();
  await selectMission();
  click('Context');
  expect(screen.getByText('Design decision')).toBeTruthy();
  click(/^contract$/i);
  expect(screen.getByText('No records match this filter')).toBeTruthy();
  expect(button('Record Decision').disabled).toBe(true);
  change(screen.getByPlaceholderText('auth-strategy'), ' page ');
  change(screen.getByPlaceholderText('HTTP-only session cookies'), '25');
  change(screen.getByPlaceholderText('How are sessions stored?'), 'Size?');
  change(screen.getByPlaceholderText('Evidence and trade-offs'), 'Fits');
  click('Record Decision');
  await screen.findByText(/Recorded ADR/);
  expect(invoke).toHaveBeenCalledWith('decision.record', {
    missionId: 'm1',
    key: 'page',
    choice: '25',
    question: 'Size?',
    rationale: 'Fits',
    approver: 'user',
  });
});

it('applies theme and contrast preferences and discards uncommitted settings', async () => {
  const { invoke, responses } = await launch();
  responses['system.backup'] = { path: 'copy.db' };
  click('Settings');
  await screen.findByText('Add API or local model');
  click('Appearance');
  change(screen.getByLabelText('Color theme'), 'linen');
  expect(document.documentElement.classList.contains('light')).toBe(true);
  click('Mint');
  expect(localStorage.getItem('triad.accent')).toBe('#55c4a3');
  change(screen.getByLabelText('Custom accent color'), '#000000');
  expect(document.documentElement.style.getPropertyValue('--triad-accent-ink')).toBe('#ffffff');
  click('Execution');
  change(screen.getByLabelText('Log retention'), '120');
  click('Discard');
  expect((screen.getByLabelText('Log retention') as HTMLInputElement).value).toBe(
    String(config.limits.logRetentionDays),
  );
  click('Data');
  click(/Back Up Database/);
  await screen.findByText(/copy.db/);
  expect(invoke).not.toHaveBeenCalledWith('config.update', expect.anything());
});

it('keeps a new API profile local until save and forbids key storage for unsaved profiles', async () => {
  const { invoke } = await launch();
  click('Settings');
  await act(async () => {
    click(/Add API or local model/);
  });
  expect(screen.getByText('Unsaved changes')).toBeTruthy();
  expect(screen.getByLabelText<HTMLInputElement>(/API key for/).disabled).toBe(true);
  expect(button('Discard').disabled).toBe(false);
  click('Discard');
  expect(screen.queryByLabelText(/API key for/)).toBeNull();
  expect(invoke).not.toHaveBeenCalledWith('secrets.set', expect.anything());
});
