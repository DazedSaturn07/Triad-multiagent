import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EventRecord, ProviderId } from '@triad/contracts';
import { buildAdapterRegistry, MockAgentAdapter } from '@triad/adapters';
import { TriadOrchestrator, type AdapterPort } from '@triad/core';
import { GitWorktreeManager } from '@triad/git';
import { SqliteTriadRepository } from '@triad/storage';
import { TypedIpcRouter } from './ipc-router.js';
import { AccountSignIn, providerLoginUrl } from './account-sign-in.js';
import type { SecretStore } from './safe-secret-store.js';

vi.mock('electron', () => ({ shell: { openExternal: vi.fn() } }));

function memorySecretStore(): SecretStore {
  const keys = new Map<string, string>();
  return {
    isAvailable: async () => true,
    get: async (id) => keys.get(id) ?? null,
    set: async (id, key) => {
      keys.set(id, key);
    },
    delete: async (id) => keys.delete(id),
    list: async () => [...keys.keys()],
  };
}

it('only accepts an official provider authorization URL for browser sign-in', () => {
  expect(
    providerLoginUrl(
      'Open https://accounts.google.com/o/oauth2/v2/auth?state=test&prompt=consent',
      'antigravity',
    ),
  ).toBe('https://accounts.google.com/o/oauth2/v2/auth?state=test&prompt=consent+select_account');
  expect(providerLoginUrl('https://auth.openai.com/oauth/authorize?state=test', 'codex')).toContain(
    'auth.openai.com',
  );
  expect(
    providerLoginUrl('https://accounts.google.com.evil.test/oauth/authorize', 'antigravity'),
  ).toBeNull();
  expect(
    providerLoginUrl('https://accounts.google.com@evil.test/oauth/authorize', 'antigravity'),
  ).toBeNull();
  expect(providerLoginUrl('https://accounts.google.com/help', 'antigravity')).toBeNull();
});

describe('TypedIpcRouter security and validation', () => {
  const dirs: string[] = [];
  const repos: SqliteTriadRepository[] = [];

  afterEach(() => {
    while (repos.length > 0) repos.pop()?.close();
    while (dirs.length > 0) {
      const dir = dirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  function setup() {
    const dir = mkdtempSync(join(tmpdir(), 'triad-ipc-'));
    dirs.push(dir);
    const repo = new SqliteTriadRepository(join(dir, 'triad.db'));
    repos.push(repo);
    const orch = new TriadOrchestrator({
      repo,
      git: new GitWorktreeManager(),
      adapters: new Map<ProviderId, AdapterPort>([['mock', new MockAgentAdapter()]]),
      preferMockExecution: true,
    });
    return { router: new TypedIpcRouter(orch), orch, dir };
  }

  it('opens and plans in a blank project without creating a repository', async () => {
    const { router, orch, dir } = setup();
    const folder = join(dir, 'Blank Project');
    mkdirSync(folder);
    const opened = await router.handle('project.open', { path: folder });
    expect(opened).toMatchObject({
      ok: true,
      data: { name: 'Blank Project', repoPath: realpathSync.native(folder), defaultBranch: '' },
    });
    if (!opened.ok) throw new Error(opened.error.message);
    expect(await router.handle('project.list', {})).toEqual({ ok: true, data: [opened.data] });
    const mission = orch.createMission(opened.data.id, 'Create a simple local task tracker.');
    const plan = await orch.planMission(mission.id);
    orch.approvePlan(mission.id, plan.revision);
    await expect(
      router.handle('mission.start', { missionId: mission.id, idempotencyKey: 'start' }),
    ).resolves.toMatchObject({ ok: false, error: { code: 'GIT_WORKTREE_REQUIRED' } });
    expect(existsSync(join(folder, '.git'))).toBe(false);
    const initialized = await router.handle('project.initialize', { path: folder });
    expect(initialized).toMatchObject({
      ok: true,
      data: { id: opened.data.id, defaultBranch: 'main' },
    });
  }, 20_000);

  it('lists CLI identities, enables accounts individually, and signs out only the selected profile', async () => {
    const { orch, dir } = setup();
    const script = join(dir, 'fixture.mjs');
    const binary = process.platform === 'win32' ? join(dir, 'fixture.cmd') : script;
    writeFileSync(
      script,
      [
        '#!/usr/bin/env node',
        "import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';",
        "import { join } from 'node:path';",
        "import { createInterface } from 'node:readline';",
        'const args = process.argv.slice(2);',
        'const googleHome = process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE && process.env.HOME;',
        'const codex = !googleHome && process.env.CODEX_HOME;',
        'const home = googleHome || codex;',
        'const session = home && join(home, "synthetic-test-session");',
        'const name = session && existsSync(session) ? readFileSync(session, "utf8") : null;',
        'if (args.includes("--version")) console.log("fixture 1.5.28");',
        'else if (args.includes("--help")) console.log("--input-format --output-format --mode exec --json");',
        'else if (args.includes("app-server")) {',
        '  for await (const line of createInterface({ input: process.stdin })) {',
        '    const message = JSON.parse(line);',
        '    if (message.id === 2) console.log(JSON.stringify({ id: 2, result: { account: { email: name } } }));',
        '  }',
        '} else if (args.includes("--status") || args.includes("status")) {',
        '  if (name) console.log(codex ? "Logged in using ChatGPT" : "Logged in as " + name);',
        '  else { console.error("Not signed in"); process.exitCode = 1; }',
        '} else if (args.includes("logout") && session) rmSync(session, { force: true });',
        'else if (args.includes("--no-browser") && session) {',
        '  console.log("https://accounts.google.com/o/oauth2/v2/auth?state=test");',
        '  for await (const line of createInterface({ input: process.stdin })) {',
        '    writeFileSync(session, line);',
        '    process.stdout.write("Logged in as " + line + "\\n", () => process.exit(0));',
        '    break;',
        '  }',
        '} else if (!args.includes("models")) process.exitCode = 1;',
      ].join('\n'),
      { mode: 0o700 },
    );
    if (process.platform === 'win32') writeFileSync(binary, '@"%dp0%\\fixture.mjs"');
    const codexHome = join(dir, 'codex-home');
    mkdirSync(codexHome);
    writeFileSync(join(codexHome, 'synthetic-test-session'), 'codex@example.test');
    orch.updateConfig({
      ...orch.getConfig(),
      providers: [
        {
          id: 'codex-account-1',
          adapter: 'codex',
          type: 'cli',
          binary,
          codexHome,
          model: '',
          enabled: true,
        },
        {
          id: 'default-agy',
          adapter: 'antigravity',
          type: 'cli',
          binary,
          model: '',
          enabled: false,
        },
      ],
    });
    const router = new TypedIpcRouter(orch, { accounts: new AccountSignIn(dir, orch) });
    const googleIds = [];
    for (const email of ['one@example.test', 'two@example.test']) {
      const started = await router.handle('accounts.start', { vendor: 'antigravity' });
      if (!started.ok) throw new Error(started.error.message);
      googleIds.push(started.data.providerId);
      expect(await router.handle('accounts.code', { code: email })).toEqual({
        ok: true,
        data: true,
      });
      await vi.waitFor(
        async () => {
          const status = await router.handle('accounts.status', {});
          expect(status).toMatchObject({ ok: true, data: { phase: 'connected' } });
        },
        { timeout: 5000 },
      );
    }
    const [first, second] = googleIds as [string, string];
    expect(await router.handle('accounts.list', {})).toMatchObject({
      ok: true,
      data: [
        { id: 'codex-account-1', name: 'codex@example.test', status: 'signed_in' },
        { id: first, name: 'one@example.test', status: 'signed_in' },
        { id: second, name: 'two@example.test', status: 'signed_in' },
      ],
    });
    expect(
      await router.handle('accounts.setEnabled', { providerId: first, enabled: false }),
    ).toEqual({ ok: true, data: true });
    expect([...buildAdapterRegistry(orch.getConfig().providers).keys()]).toEqual([
      'codex-account-1',
      second,
      'mock',
    ]);
    expect(await router.handle('accounts.remove', { providerId: first })).toEqual({
      ok: true,
      data: true,
    });
    expect(await router.handle('accounts.list', {})).toMatchObject({
      ok: true,
      data: [
        { id: 'codex-account-1', name: 'codex@example.test', status: 'signed_in' },
        { id: second, name: 'two@example.test', status: 'signed_in' },
      ],
    });
  }, 20000);

  it('rejects invalid IPC payloads with structured VALIDATION_ERROR', async () => {
    const { router } = setup();
    const res = await router.handle('mission.create', {
      projectId: '',
      prompt: 'hi',
      extraEvilField: true,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe('VALIDATION_ERROR');
    }
  });

  it('redacts secrets in error messages and cleans up event subscriptions', async () => {
    const { router } = setup();
    const bad = await router.handle('project.open', {
      path: `X:/nonexistent-sk-proj-${'X'.repeat(32)}`,
    });
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.error.message).not.toContain('sk-proj-');
    }

    const received: EventRecord[] = [];
    const sub = await router.handle(
      'events.subscribe',
      { missionId: 'mis-nonexistent', sinceSequence: 0 },
      { send: (e) => received.push(e) },
    );
    expect(sub.ok).toBe(true);
    expect(router.activeSubscriptionCount).toBe(1);

    router.cleanupAllSubscriptions();
    expect(router.activeSubscriptionCount).toBe(0);
  });

  it('stores API keys only for configured API providers and never returns them', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'triad-ipc-keys-'));
    dirs.push(dir);
    const repo = new SqliteTriadRepository(join(dir, 'triad.db'));
    repos.push(repo);
    const orch = new TriadOrchestrator({
      repo,
      git: new GitWorktreeManager(),
      adapters: new Map<ProviderId, AdapterPort>([['mock', new MockAgentAdapter()]]),
      config: {
        providers: [
          { id: 'codex', type: 'cli', binary: 'codex', model: '', enabled: true },
          {
            id: 'openai',
            type: 'api',
            label: 'OpenAI',
            protocol: 'openai',
            baseUrl: 'https://api.openai.com/v1',
            model: 'test-model',
            apiKeyEnv: 'OPENAI_API_KEY',
            maxOutputTokens: 16384,
            enabled: true,
          },
        ],
      },
    });
    const secrets = memorySecretStore();
    const changed: string[] = [];
    const router = new TypedIpcRouter(orch, {
      secrets,
      onSecretsChanged: (id) => changed.push(id),
    });
    const key = 'test-api-key';

    const notApi = await router.handle('secrets.set', { providerId: 'codex', apiKey: key });
    expect(notApi.ok).toBe(false);
    const unknown = await router.handle('secrets.set', { providerId: 'nobody', apiKey: key });
    expect(unknown.ok).toBe(false);

    const stored = await router.handle('secrets.set', { providerId: 'openai', apiKey: key });
    expect(stored).toEqual({ ok: true, data: { stored: true } });
    expect(await secrets.get('openai')).toBe(key);
    expect(changed).toEqual(['openai']);

    const status = await router.handle('secrets.status', {});
    expect(status).toEqual({ ok: true, data: { available: true, storedProviderIds: ['openai'] } });
    expect(JSON.stringify(status)).not.toContain(key);
    expect(JSON.stringify(await router.handle('config.get', {}))).not.toContain(key);

    expect(await router.handle('secrets.clear', { providerId: 'openai' })).toEqual({
      ok: true,
      data: { cleared: true },
    });
    expect(await secrets.get('openai')).toBeNull();

    const withoutStore = new TypedIpcRouter(orch);
    expect(await withoutStore.handle('secrets.status', {})).toEqual({
      ok: true,
      data: { available: false, storedProviderIds: [] },
    });
  });

  it('tests a provider through IPC', async () => {
    const { router } = setup();
    const mock = await router.handle('providers.test', { providerId: 'mock' });
    expect(mock.ok && mock.data.ok).toBe(true);
    const missing = await router.handle('providers.test', { providerId: 'not-configured' });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe('PROVIDER_NOT_FOUND');
  });

  it('delivers only the subscribed mission, handles unsubscribe twice and preserves replay order', async () => {
    const { orch, router, dir } = setup();
    const project = await orch.openProject(dir);
    const first = orch.createMission(project.id, 'Write a manual');
    const second = orch.createMission(project.id, 'Run the examples');
    const send = vi.fn();
    const missionId = first.id;
    const sub = await router.handle('events.subscribe', { missionId, sinceSequence: 0 }, { send });
    if (!sub.ok) throw new Error(sub.error.message);
    expect(sub.data.replayed.length).toBeGreaterThan(0);
    const last = sub.data.replayed.at(-1)?.sequence ?? 0;
    await orch.planMission(second.id);
    expect(send).not.toHaveBeenCalled();
    const stop = orch.eventBus.subscribeAll(() => {
      throw new Error('A different window closed');
    });
    const planned = await router.handle('mission.plan', { missionId });
    stop();
    if (!planned.ok) throw new Error(planned.error.message);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ missionId, sequence: last + 1 }));
    const { subscriptionId } = sub.data;
    for (const unsubscribed of [true, false]) {
      expect(await router.handle('events.unsubscribe', { subscriptionId })).toEqual({
        ok: true,
        data: { unsubscribed },
      });
    }
    send.mockClear();
    const revision = planned.data.revision;
    expect(await router.handle('mission.approvePlan', { missionId, revision })).toMatchObject({
      ok: true,
      data: { status: 'approved' },
    });
    expect(send).not.toHaveBeenCalled();
    const next = await router.handle('events.subscribe', { missionId, sinceSequence: last });
    if (!next.ok) throw new Error(next.error.message);
    expect(next.data.replayed.map((e) => e.sequence)).toEqual(
      next.data.replayed.map((_, i) => last + i + 1),
    );
    expect(next.data.replayed.some((e) => e.type === 'plan.approved')).toBe(true);
    router.cleanupAllSubscriptions();
  }, 20000);

  it('round-trips the mission ledger and forbids integration before a task has run', async () => {
    const { orch, router, dir } = setup();
    const project = await orch.openProject(dir);
    const projectId = project.id;
    const mission = orch.createMission(projectId, 'Implement filters');
    const missionId = mission.id;
    expect(await router.handle('mission.list', { projectId })).toEqual({
      ok: true,
      data: [mission],
    });
    const plan = await orch.planMission(missionId);
    orch.approvePlan(missionId, plan.revision);
    const detail = await router.handle('mission.get', { missionId });
    if (!detail.ok) throw new Error(detail.error.message);
    const taskId = detail.data.tasks[0]?.id;
    expect(await router.handle('mission.metrics', { missionId })).toMatchObject({
      ok: true,
      data: { tasks: { total: plan.planJson.tasks.length, done: 0 } },
    });
    expect(await router.handle('context.list', { missionId, kind: 'contract' })).toMatchObject({
      ok: true,
      data: [{ verificationStatus: 'verified' }],
    });
    expect(await router.handle('task.retry', { taskId })).toMatchObject({
      ok: false,
      error: { code: 'TASK_NOT_RETRYABLE' },
    });
    expect(await router.handle('integration.preview', { taskId })).toMatchObject({
      ok: false,
      error: { code: 'TASK_NO_WORKTREE' },
    });
    expect(
      await router.handle('integration.approve', {
        taskId,
        expectedBaseSha: 'a'.repeat(40),
        expectedTaskSha: 'b'.repeat(40),
      }),
    ).toMatchObject({ ok: false, error: { code: 'TASK_NOT_INTEGRATABLE' } });
    expect(await router.handle('task.cancel', { taskId })).toMatchObject({
      ok: true,
      data: { status: 'cancelled' },
    });
    expect(await router.handle('mission.cancel', { missionId })).toMatchObject({
      ok: true,
      data: { status: 'cancelled' },
    });
    const report = await router.handle('mission.export', { missionId, format: 'md' });
    if (!report.ok) throw new Error(report.error.message);
    expect(existsSync(report.data.path)).toBe(true);
    expect(await router.handle('system.backup', {})).toMatchObject({
      ok: false,
      error: { code: 'BACKUP_DIR_UNCONFIGURED' },
    });
    expect(await router.handle('system.pruneLogs', { retentionDays: 7 })).toMatchObject({
      ok: true,
      data: { prunedCount: 0 },
    });
    expect(await router.handle('project.deleteData', { projectId })).toEqual({
      ok: true,
      data: { deleted: true },
    });
    expect(await router.handle('mission.get', { missionId })).toMatchObject({
      ok: false,
      error: { code: 'MISSION_NOT_FOUND' },
    });
  }, 20000);

  it('defaults decision approver to user and caps event subscriptions', async () => {
    const { router, dir } = setup();
    const folder = join(dir, 'cap-proj');
    mkdirSync(folder);
    const project = await router.handle('project.open', { path: folder });
    expect(project.ok).toBe(true);
    if (!project.ok) return;
    const mission = await router.handle('mission.create', {
      projectId: project.data.id,
      prompt: 'Cap test',
    });
    expect(mission.ok).toBe(true);
    if (!mission.ok) return;
    const decision = await router.handle('decision.record', {
      missionId: mission.data.id,
      key: 'auth',
      question: 'Q',
      choice: 'C',
      rationale: 'R',
      approver: 'spoofed-admin',
    });
    expect(decision.ok && decision.data.approver).toBe('user');

    for (let i = 0; i < 32; i += 1) {
      const sub = await router.handle('events.subscribe', {
        missionId: mission.data.id,
        sinceSequence: 0,
      });
      expect(sub.ok).toBe(true);
    }
    const overflow = await router.handle('events.subscribe', {
      missionId: mission.data.id,
      sinceSequence: 0,
    });
    expect(overflow.ok).toBe(false);
    if (!overflow.ok) expect(overflow.error.code).toBe('SUBSCRIPTION_LIMIT_REACHED');
    router.cleanupAllSubscriptions();
  });
});
