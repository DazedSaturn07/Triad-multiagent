import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { MockAgentAdapter } from '@triad/adapters';
import type { Plan, TestEvidence } from '@triad/contracts';
import { TriadOrchestrator, type AdapterPort } from '@triad/core';
import { GitWorktreeManager, runGit } from '@triad/git';
import { SqliteTriadRepository } from '@triad/storage';
import { waitForCondition } from './index.js';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()?.();
});

function fixture(verify?: (dir: string) => Promise<TestEvidence>) {
  const root = mkdtempSync(join(tmpdir(), 'triad-lifecycle-'));
  const work = mkdtempSync(join(root, 'work-'));
  const repo = new SqliteTriadRepository(join(root, 'app.db'));
  const git = new GitWorktreeManager();
  const worker = new MockAgentAdapter({ mode: 'write_no_commit', delayMs: 1 });
  const orch = new TriadOrchestrator({
    repo,
    git,
    adapters: new Map([['mock', worker]]),
    preferMockExecution: true,
    runIntegrationVerification: verify,
  });
  cleanup.push(async () => {
    await orch.shutdown();
    repo.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  return { orch, work, root, git, worker, repo };
}

const task = {
  id: 'docs',
  title: 'Update documentation',
  objective: 'Document local installation',
  acceptanceCriteria: ['Instructions exist'],
  dependencies: [],
};
function plan(missionId: string): Plan {
  return { missionId, revision: 1, summary: 'Installation', questions: [], tasks: [task] };
}

async function approved(verify?: (dir: string) => Promise<TestEvidence>) {
  const env = fixture(verify);
  const { orch, work } = env;
  const project = await orch.initializeProject(work);
  const { id } = orch.createMission(project.id, task.objective);
  await orch.planMission(id, plan(id));
  orch.approvePlan(id, 1);
  const detail = () => orch.getMission(id);
  const taskId = id + '-docs';
  const waitForTask = (status: string) =>
    waitForCondition(() => detail().tasks[0]?.status === status);
  return { ...env, project, id, taskId, detail, waitForTask };
}

it('preserves the last valid revision and keeps exactly one actionable approval', async () => {
  const { orch, work } = fixture();
  const p = await orch.openProject(work);
  const { id } = orch.createMission(p.id, 'Rebuild the task list');
  const first = await orch.planMission(id);
  const invalid = { ...plan(id), tasks: [{ ...task, dependencies: ['docs'] }] };
  await expect(orch.planMission(id, invalid)).rejects.toMatchObject({ code: 'INVALID_PLAN' });
  expect(orch.getMission(id).mission.status).toBe('awaiting_approval');
  expect(orch.getMission(id).approvals).toHaveLength(1);
  const next = await orch.planMission(id, plan(id));
  expect(next.revision).toBe(first.revision + 1);
  expect(() => orch.approvePlan(id, first.revision)).toThrow(/stale/i);
  const actions = orch.getMission(id).approvals;
  expect(actions.find((a) => a.evidence.planId === first.id)?.status).toBe('superseded');
  expect(actions.filter((a) => a.status === 'pending').map((a) => a.evidence.planId)).toEqual([
    next.id,
  ]);
  const approval = orch.approvePlan(id, next.revision);
  expect(approval.evidence.planId).toBe(next.id);
  expect(orch.approvePlan(id, next.revision)).toEqual(approval);
  expect(orch.getMission(id).tasks).toHaveLength(1);
  await expect(orch.planMission(id)).rejects.toMatchObject({ code: 'PLAN_LOCKED' });
  await expect(orch.startMission(id, 'start')).rejects.toMatchObject({
    code: 'GIT_WORKTREE_REQUIRED',
  });
}, 20000);

it('restores a consistent backup independently of later deletion and preserves project files', async () => {
  const { orch, work, root } = fixture();
  const p = await orch.openProject(work);
  writeFileSync(join(work, 'notes.txt'), 'keep');
  await expect(orch.initializeProject(work)).rejects.toMatchObject({
    code: 'PROJECT_FOLDER_NOT_EMPTY',
  });
  await expect(orch.openProject(join(work, 'notes.txt'))).rejects.toMatchObject({
    code: 'INVALID_PROJECT_PATH',
  });
  const { id } = orch.createMission(p.id, 'Write a guide');
  const adr = {
    missionId: id,
    key: 'format',
    question: 'Format?',
    choice: 'HTML',
    rationale: 'portable',
  };
  orch.recordDecision(adr);
  expect(orch.recordDecision({ ...adr, choice: 'Markdown' }).revision).toBe(2);
  expect(orch.listContext(id).some((c) => c.bodyOrPath.includes('Markdown'))).toBe(true);
  await expect(orch.backupDatabase()).rejects.toMatchObject({ code: 'BACKUP_DIR_UNCONFIGURED' });
  const copy = await orch.backupDatabase(join(root, 'copies'));
  expect(orch.deleteProjectData(p.id)).toBe(true);
  expect(orch.listProjects()).toEqual([]);
  expect(readFileSync(join(work, 'notes.txt'), 'utf8')).toBe('keep');
  const snapshot = new SqliteTriadRepository(copy.path);
  try {
    expect(snapshot.listMissions(p.id).map((m) => m.id)).toEqual([id]);
    expect(snapshot.listDecisions(id).map((d) => d.choice)).toEqual(['Markdown', 'HTML']);
  } finally {
    snapshot.close();
  }
}, 20000);

it('retries a rate-limited worker, preserves paused state on start replay and merges only the pinned candidate', async () => {
  const { orch, worker, id, taskId, project, detail, work, waitForTask } = await approved();
  const limit = new MockAgentAdapter({ mode: 'rate_limit', delayMs: 1 });
  vi.spyOn(worker, 'start').mockImplementationOnce(limit.start.bind(limit));
  await orch.startMission(id, 'once');
  await waitForTask('failed');
  expect(detail().attempts[0]).toMatchObject({ errorClass: 'quota_or_rate_limit' });
  expect(detail().recentEvents.some((e) => e.payload.retryAfterMs === 2000)).toBe(true);
  await orch.pauseMission(id);
  expect(() => orch.deleteProjectData(project.id)).toThrow(/active missions/i);
  expect((await orch.startMission(id, 'once')).status).toBe('paused');
  expect((await orch.retryTask(taskId)).status).toBe('ready');
  await expect(orch.retryTask(taskId)).rejects.toMatchObject({ code: 'TASK_NOT_RETRYABLE' });
  await orch.startMission(id, 'resume');
  await waitForTask('integration');
  expect(detail().attempts).toHaveLength(2);
  const preview = await orch.previewIntegration(taskId);
  expect(preview.changedFiles).toHaveLength(1);
  await expect(
    orch.approveIntegration(taskId, preview.targetHeadSha, 'user', '0'.repeat(40)),
  ).rejects.toMatchObject({ code: 'STALE_TASK_PREVIEW' });
  const stale = await orch.approveIntegration(taskId, '0'.repeat(40), 'user', preview.headSha);
  expect(stale).toMatchObject({ merged: false, attempt: { status: 'aborted' } });
  expect(detail().tasks[0]?.status).toBe('integration');
  const result = await orch.approveIntegration(
    taskId,
    preview.targetHeadSha,
    'user',
    preview.headSha,
  );
  expect(result.merged).toBe(true);
  expect((await runGit(work, ['rev-parse', 'HEAD'])).stdout.trim()).toBe(result.newTargetSha);
  expect(detail().mission.status).toBe('completed');
  expect(detail().approvals.every((a) => a.status === 'approved')).toBe(true);
  const report = JSON.parse(readFileSync(orch.exportMission(id, 'json').path, 'utf8'));
  expect(report.metrics.attempts.total).toBe(2);
  expect(readFileSync(orch.exportMission(id, 'md').path, 'utf8')).toContain(task.title);
}, 90000);

it('blocks failed verification, leaves the target unchanged and serializes integration operations', async () => {
  const entered = Promise.withResolvers<string>();
  const gate = Promise.withResolvers<TestEvidence>();
  const { orch, work, id, taskId, detail, waitForTask } = await approved(async (dir) => {
    entered.resolve(dir);
    return gate.promise;
  });
  await orch.startMission(id, 'run');
  await waitForTask('integration');
  const preview = await orch.previewIntegration(taskId);
  const pending = orch.approveIntegration(taskId, preview.targetHeadSha, 'user', preview.headSha);
  const dir = await Promise.race([
    entered.promise,
    pending.then(() => {
      throw new Error('Verification never ran');
    }),
  ]);
  try {
    expect(existsSync(join(dir, preview.changedFiles[0] ?? 'missing'))).toBe(true);
    await expect(orch.approveIntegration(taskId, preview.targetHeadSha)).rejects.toMatchObject({
      code: 'INTEGRATION_IN_PROGRESS',
    });
    await expect(orch.cancelTask(taskId)).rejects.toMatchObject({
      code: 'INTEGRATION_IN_PROGRESS',
    });
  } finally {
    gate.resolve({ command: 'check', exitCode: 1, summary: 'Schema mismatch', durationMs: 1 });
    await pending;
  }
  expect(await pending).toMatchObject({ merged: false, attempt: { status: 'test_failed' } });
  expect(existsSync(dir)).toBe(false);
  expect(detail().tasks[0]?.status).toBe('blocked');
  expect((await runGit(work, ['rev-parse', 'HEAD'])).stdout.trim()).toBe(preview.targetHeadSha);
  expect(detail().approvals.find((a) => a.action === 'merge_to_target')?.status).toBe('pending');
  await orch.cancelMission(id);
  expect(detail().mission.status).toBe('cancelled');
}, 90000);

it('finalizes a failed launch and retains the registered worktree for retry', async () => {
  const { orch, worker, id, detail, taskId, waitForTask } = await approved();
  const start = vi.spyOn(worker, 'start').mockRejectedValueOnce(new Error('Unavailable'));
  await orch.startMission(id, 'start');
  await waitForTask('failed');
  expect(detail().attempts[0]).toMatchObject({ status: 'failed', errorClass: 'internal_error' });
  const path = start.mock.calls[0]?.[0].task.worktreePath;
  expect(existsSync(path ?? '')).toBe(true);
  await orch.retryTask(taskId);
  await waitForTask('integration');
  expect(start.mock.calls[1]?.[0].task.worktreePath).toBe(path);
  expect(detail().attempts).toHaveLength(2);
  await orch.cancelMission(id);
}, 60000);

it('reconciles interrupted work and abandoned leases exactly once, leaving live runs alone', async () => {
  const { orch, work, repo } = fixture();
  const p = await orch.openProject(work);
  const { id } = orch.createMission(p.id, 'Verify startup recovery');
  const tasks = ['alive', 'interrupted', 'abandoned'].map((id) => ({ ...task, id }));
  await orch.planMission(id, { ...plan(id), tasks });
  orch.approvePlan(id, 1);
  repo.transitionMission(id, 'executing', 'user', {}, 1);
  expect(repo.leaseNextReadyTasks(id, 3, 'scheduler')).toHaveLength(3);
  for (const name of ['alive', 'interrupted']) {
    const taskId = id + '-' + name;
    repo.createTaskAttempt({
      id: name,
      taskId,
      attemptNo: 1,
      adapter: 'mock',
      idempotencyKey: name,
    });
    repo.transitionTask(taskId, 'running', 'mock');
    repo.updateTaskAttempt(name, { status: 'starting' });
    repo.updateTaskAttempt(name, { status: 'running', pid: name === 'alive' ? process.pid : null });
  }
  const listener = vi.fn();
  const stop = orch.eventBus.subscribeAll(listener);
  const report = orch.reconcileOnStartup();
  stop();
  expect(report.reconciledAttempts).toBe(1);
  expect(report.blockedTasks.sort()).toEqual([id + '-abandoned', id + '-interrupted']);
  expect(repo.getTask(id + '-alive')?.status).toBe('running');
  expect(repo.listTaskAttempts(id + '-interrupted')[0]).toMatchObject({
    status: 'unknown',
    errorClass: 'unknown_process_state',
  });
  expect(listener).toHaveBeenCalledWith(
    expect.objectContaining({ missionId: id, type: 'recovery.lease_cleared' }),
  );
  expect(orch.reconcileOnStartup()).toEqual({
    reconciledAttempts: 0,
    blockedTasks: [],
    affectedMissions: [],
  });
}, 20000);

it('checks the exact provider marker in a temporary read-only workspace and invalidates replaced capabilities', async () => {
  const { orch, worker } = fixture();
  const dirs: string[] = [];
  let reply = 'NOT_TRIAD_OK';
  const adapter: AdapterPort = {
    id: 'cli',
    kind: 'cli',
    probe: async () => ({ ...(await worker.probe()), provider: 'cli', kind: 'cli' }),
    cancel: async () => {},
    start: async ({ task, readOnly, runId }) => {
      expect(readOnly).toBe(true);
      dirs.push(task.worktreePath);
      return {
        pid: null,
        runId,
        done: Promise.resolve({
          runId,
          status: 'succeeded',
          exitCode: 0,
          errorClass: null,
          providerSessionId: null,
          finalText: reply,
          stderrSummary: '',
          durationMs: 1,
        }),
      };
    },
  };
  await expect(orch.testProvider('unknown')).rejects.toMatchObject({ code: 'PROVIDER_NOT_FOUND' });
  orch.setAdapters(new Map([['cli', adapter]]));
  await orch.probeProvider('cli');
  expect(await orch.testProvider('cli')).toMatchObject({ ok: false, errorClass: 'invalid_output' });
  reply = ' TRIAD_OK\n';
  expect(await orch.testProvider('cli')).toMatchObject({ ok: true, errorClass: null });
  expect(dirs).toHaveLength(2);
  expect(dirs.some((dir) => existsSync(dir))).toBe(false);
  expect(orch.listCachedCapabilities()[0]?.status).toBe('available');
  orch.setAdapters(new Map([['cli', adapter]]), ['cli']);
  expect(orch.listCachedCapabilities()).toEqual([]);
});
