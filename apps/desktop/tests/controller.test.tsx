// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useTriadController } from '../src/renderer/hooks/useTriadController.js';
import { ipcInvoke, pickRepoDialog } from '../src/renderer/lib/ipc.js';
import { bridge, project, second, mission, detail, event, ok, failure, config } from './bridge.js';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function setup() {
  const api = bridge();
  const hook = renderHook(useTriadController);
  await waitFor(() => expect(hook.result.current.missions).toEqual([mission]));
  const ctrl = () => hook.result.current;
  const load = () =>
    act(async () => {
      await ctrl().loadMissionDetail(mission.id);
    });
  return { ...api, ...hook, ctrl, load };
}

it('keeps project selection and its mission list together across out-of-order replies', async () => {
  const { ctrl, invoke } = await setup();
  const slow = Promise.withResolvers<unknown>();
  invoke.mockReturnValueOnce(slow.promise);
  const pending = ctrl().openProject(project.repoPath);
  invoke.mockResolvedValueOnce(failure);
  await act(async () => ctrl().selectProject(second));
  slow.resolve(ok(project));
  await expect(pending).resolves.toBe(false);
  expect(ctrl().activeProject).toEqual(second);
  expect(ctrl().missions).toEqual([]);
  expect(ctrl().banner).toBeNull();
});

it('replays, orders and bounds the event stream, ignores obsolete snapshots and releases the subscription', async () => {
  const { ctrl, load, responses, emit, invoke, unsubscribe, unmount } = await setup();
  responses['events.subscribe'] = {
    subscriptionId: 'sub1',
    replayed: [event(3), event(2), event(1)],
  };
  await load();
  expect(ctrl().events.map((e) => e.sequence)).toEqual([1, 2, 3]);
  act(() => emit({ ...event(4), missionId: 'other' }));
  expect(ctrl().events).toHaveLength(3);
  responses['mission.get'] = {
    ...detail,
    recentEvents: [event(4)],
    mission: { ...mission, status: 'paused' },
  };
  await act(async () => emit(event(4, 'mission.status_changed')));
  responses['mission.get'] = detail;
  await load();
  expect(ctrl().detail?.mission.status).toBe('paused');
  act(() => {
    for (let i = 5; i <= 503; i++) emit(event(i));
  });
  expect(ctrl().events).toHaveLength(500);
  expect(ctrl().events[0]?.sequence).toBe(4);
  unmount();
  expect(unsubscribe).toHaveBeenCalledOnce();
  expect(invoke).toHaveBeenLastCalledWith('events.unsubscribe', { subscriptionId: 'sub1' });
});

it('releases a subscription that resolves after unmount', async () => {
  const { ctrl, unmount, invoke } = await setup();
  const slow = Promise.withResolvers<unknown>();
  invoke.mockResolvedValueOnce(ok(detail)).mockReturnValueOnce(slow.promise);
  let pending: Promise<void> | undefined;
  await act(async () => {
    pending = ctrl().loadMissionDetail('m1');
  });
  unmount();
  slow.resolve(ok({ subscriptionId: 'late', replayed: [] }));
  await pending;
  expect(invoke).toHaveBeenLastCalledWith('events.unsubscribe', { subscriptionId: 'late' });
});

it('sends the reviewed plan and reuses the start key only while the outcome is uncertain', async () => {
  const { ctrl, invoke } = await setup();
  await act(async () => {
    expect(await ctrl().createAndPlanMission(mission.prompt)).toBe(true);
  });
  expect(invoke).toHaveBeenCalledWith('mission.create', {
    projectId: 'p1',
    prompt: mission.prompt,
    providers: undefined,
  });
  await act(async () => {
    await ctrl().regeneratePlan();
    await ctrl().approvePlan(2, { T1: 'worker' });
  });
  expect(invoke).toHaveBeenCalledWith('mission.approvePlan', {
    missionId: 'm1',
    revision: 2,
    assignments: { T1: 'worker' },
  });
  vi.useFakeTimers();
  invoke.mockResolvedValueOnce(failure);
  await act(async () => {
    expect(await ctrl().startMission()).toBe(false);
  });
  expect(ctrl().banner?.kind).toBe('error');
  await act(async () => {
    vi.advanceTimersByTime(100);
    expect(await ctrl().startMission()).toBe(true);
    await ctrl().pauseMission();
    vi.advanceTimersByTime(100);
    await ctrl().startMission();
    await ctrl().cancelMission();
  });
  const keys = invoke.mock.calls.filter(([c]) => c === 'mission.start').map(([, v]) => v);
  expect(keys).toHaveLength(3);
  expect(keys[1]).toEqual(keys[0]);
  expect(keys[2]).not.toEqual(keys[0]);
  for (const action of ['pause', 'cancel'])
    expect(invoke).toHaveBeenCalledWith('mission.' + action, { missionId: 'm1' });
});

it('passes both inspected revisions into a merge and refreshes task and decision data', async () => {
  const { ctrl, load, invoke, responses } = await setup();
  await load();
  const decision = { key: 'layout', question: 'Layout?', choice: 'grid', rationale: 'fits' };
  const preview = { targetHeadSha: 'abc', taskHeadSha: 'def' };
  responses['decision.record'] = { ...decision, revision: 2 };
  responses['integration.preview'] = preview;
  responses['integration.approve'] = { message: 'Merged' };
  await act(async () => {
    await ctrl().resolveApproval('a1', 'rejected');
    await ctrl().retryTask('t1');
    await ctrl().cancelTask('t2');
    await ctrl().recordDecision(decision);
    expect(await ctrl().previewMerge('t1')).toEqual(preview);
    await ctrl().approveMerge('t1', 'abc', 'def');
  });
  expect(invoke).toHaveBeenCalledWith('approval.resolve', {
    approvalId: 'a1',
    decision: 'rejected',
  });
  expect(invoke).toHaveBeenCalledWith('task.retry', { taskId: 't1' });
  expect(invoke).toHaveBeenCalledWith('task.cancel', { taskId: 't2' });
  expect(invoke).toHaveBeenCalledWith('decision.record', {
    ...decision,
    missionId: 'm1',
    approver: 'user',
  });
  expect(invoke).toHaveBeenCalledWith('integration.approve', {
    taskId: 't1',
    expectedBaseSha: 'abc',
    expectedTaskSha: 'def',
  });
  expect(ctrl().banner?.text).toBe('Merged');
});

it('recovers from rejected bridge calls without leaking transport errors or leaving controls busy', async () => {
  const { ctrl, invoke, responses } = await setup();
  for (const retry of [() => ctrl().probeProviders(), () => ctrl().testProvider('local')]) {
    invoke.mockRejectedValueOnce(new Error('private transport data'));
    await act(retry);
    expect(ctrl().banner).toMatchObject({
      kind: 'error',
      text: expect.stringContaining('desktop process'),
    });
    expect(ctrl().banner?.text).not.toContain('private');
    expect(ctrl().probing).toBe(false);
    expect(ctrl().testingProviders).toEqual([]);
  }
  responses['providers.test'] = { ok: true };
  responses['providers.status'] = [{ provider: 'local' }];
  await act(() => ctrl().testProvider('local'));
  expect(ctrl().testResults.local).toEqual({ ok: true });
  expect(ctrl().capabilities).toEqual(responses['providers.status']);
  await act(() => ctrl().probeProviders());
  expect(ctrl().testResults).toEqual({});
});

it('refreshes key status, settings and provider availability after edits', async () => {
  const { ctrl, invoke, responses } = await setup();
  responses['secrets.status'] = { available: true, storedProviderIds: ['local'] };
  await act(async () => {
    expect(await ctrl().setApiKey('local', 'fixture')).toBe(true);
  });
  expect(ctrl().secretStatus.storedProviderIds).toEqual(['local']);
  responses['secrets.status'] = { available: true, storedProviderIds: [] };
  await act(() => ctrl().clearApiKey('local'));
  expect(ctrl().secretStatus.storedProviderIds).toEqual([]);
  const next = { ...config, providers: [] };
  responses['config.update'] = next;
  await act(async () => {
    expect(await ctrl().saveConfig(next)).toBe(true);
  });
  expect(ctrl().config).toEqual(next);
  expect(invoke).toHaveBeenCalledWith('config.update', next);
  await act(() => ctrl().reloadAccounts());
  expect(ctrl().config).toEqual(config);
});

it('reports maintenance results and clears all active state when removing project data', async () => {
  const { ctrl, load, responses, invoke } = await setup();
  await load();
  responses['mission.export'] = { path: '/report.md' };
  responses['system.backup'] = { path: '/copy.db' };
  responses['system.pruneLogs'] = { prunedCount: 7 };
  await act(() => ctrl().exportMission('md'));
  expect(ctrl().banner?.text).toContain('/report.md');
  await act(() => ctrl().backupDatabase());
  expect(ctrl().banner?.text).toContain('/copy.db');
  await act(() => ctrl().pruneLogs(30));
  expect(ctrl().banner?.text).toContain('7 expired');
  responses['project.list'] = [second];
  await act(() => ctrl().deleteProjectData('p1'));
  expect(ctrl()).toMatchObject({
    activeProject: null,
    projects: [second],
    events: [],
    missions: [],
    detail: null,
  });
  expect(invoke).toHaveBeenCalledWith('events.unsubscribe', { subscriptionId: 'sub1' });
  act(() => ctrl().clearBanner());
  expect(ctrl().banner).toBeNull();
});

it('supports rendering outside Electron and cancelling a failed picker', async () => {
  await expect(ipcInvoke('project.list', {})).resolves.toMatchObject({
    ok: false,
    error: { code: 'NO_ELECTRON_BRIDGE' },
  });
  await expect(pickRepoDialog()).resolves.toBeNull();
  const { pickRepo } = bridge();
  pickRepo.mockRejectedValueOnce(new Error('disconnected'));
  await expect(pickRepoDialog()).resolves.toBeNull();
});
