import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { MockAgentAdapter } from '@triad/adapters';
import { TriadOrchestrator, type AdapterPort } from '@triad/core';
import { GitWorktreeManager } from '@triad/git';
import { SqliteTriadRepository } from '@triad/storage';
import { waitForCondition } from './index.js';

const task = {
  id: 'guide',
  title: 'Install guide',
  objective: 'Document setup',
  acceptanceCriteria: ['Includes npm ci'],
  dependencies: [],
  providerPreference: 'unknown',
};
const draft = {
  summary: 'Guide',
  questions: [],
  missionId: 'model-supplied',
  revision: 99,
  tasks: [task],
};
const verdict = { verdict: 'approve', summary: 'Verified the setup steps.', findings: [] };
const critique = { summary: 'No additional constraints', findings: [] };
const releases: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (releases.length) await releases.pop()?.();
});

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'triad-team-'));
  const repo = new SqliteTriadRepository(join(root, 'store.db'));
  const work = mkdtempSync(join(root, 'project-'));
  const reviews: unknown[] = ['malformed', verdict];
  const plans: unknown[] = [draft];
  function profile(id: string) {
    const probe = new MockAgentAdapter({ id });
    const start = vi.fn<AdapterPort['start']>(async ({ task, runId, readOnly }) => {
      let response: unknown;
      if (readOnly) {
        if (task.taskId.startsWith('plan-rev-')) response = plans.shift();
        else if (task.taskId.startsWith('critique-')) response = critique;
        else response = reviews.shift();
      } else {
        writeFileSync(join(task.worktreePath, 'INSTALL.md'), 'Run npm ci.\n');
        response = {
          changedPaths: ['INSTALL.md'],
          commitSha: null,
          testResults: [],
          blockers: [],
          unresolvedRisks: [],
          proposedContext: [{ kind: 'note', title: 'Tools', body: 'Uses npm' }],
        };
      }
      return {
        runId,
        pid: null,
        done: Promise.resolve({
          runId,
          status: 'succeeded' as const,
          exitCode: 0,
          errorClass: null,
          providerSessionId: null,
          finalText: JSON.stringify(response) ?? '',
          stderrSummary: '',
          durationMs: 2,
        }),
      };
    });
    return {
      id,
      kind: 'cli' as const,
      probe: async () => ({ ...(await probe.probe()), kind: 'cli' as const }),
      start,
      cancel: async () => {},
    };
  }
  const writer = profile('codex-author');
  const reviewer = profile('codex-reviewer');
  const adapters = new Map([writer, reviewer].map((a) => [a.id, a] as const));
  const providers = [writer, reviewer].map(({ id }) => ({
    id,
    type: 'cli' as const,
    adapter: 'codex' as const,
    binary: 'codex',
    enabled: true,
    model: '',
    codexHome: join(root, id),
  }));
  const orch = new TriadOrchestrator({
    repo,
    git: new GitWorktreeManager(),
    adapters,
    config: { executionMode: 'live', providers },
  });
  releases.push(async () => {
    await orch.shutdown();
    repo.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const project = await orch.initializeProject(work);
  const team = {
    workerIds: [writer.id],
    reviewerId: reviewer.id,
    allocation: 'planner' as const,
    maxParallel: 1,
  };
  const { id } = orch.createMission(project.id, 'Document installation', team);
  const detail = () => orch.getMission(id);
  return { orch, id, detail, team, project, plans, writer, reviewer, adapters, reviews };
}

it('pins plan identity, retries only the failed review and requires a matching preview before integration', async () => {
  const { orch, id, detail, writer, reviewer } = await setup();
  const plan = await orch.planMission(id);
  expect(plan.planJson).toMatchObject({
    missionId: id,
    revision: 1,
    tasks: [{ id: task.id, providerPreference: writer.id }],
  });
  expect(plan.critiques.map((c) => c.summary)).toEqual([critique.summary, critique.summary]);
  expect(() => orch.approvePlan(id, 1, 'user', { guide: reviewer.id })).toThrow(/selected worker/);
  orch.approvePlan(id, 1, 'user', { guide: writer.id });
  const taskId = id + '-guide';
  await expect(orch.previewIntegration(taskId)).rejects.toMatchObject({
    code: 'TASK_NOT_INTEGRATABLE',
  });
  await orch.startMission(id, 'go');
  await waitForCondition(() => detail().tasks[0]?.status === 'blocked');
  expect(detail().attempts).toHaveLength(1);
  expect(detail().approvals.some((a) => a.action === 'merge_to_target')).toBe(false);
  await orch.pauseMission(id);
  await expect(orch.retryTask(taskId)).rejects.toMatchObject({ code: 'MISSION_NOT_EXECUTING' });
  await orch.startMission(id, 'resume');
  expect((await orch.retryTask(taskId)).status).toBe('integration');
  expect(writer.start.mock.calls.filter(([req]) => !req.readOnly)).toHaveLength(1);
  expect(reviewer.start.mock.calls.every(([req]) => req.readOnly)).toBe(true);
  const note = detail().contextRecords.find((r) => r.kind === 'note');
  expect(note?.verificationStatus).toBe('proposed');
  const preview = await orch.previewIntegration(taskId);
  const approval = detail().approvals.find((a) => a.action === 'merge_to_target');
  expect(approval?.evidence).toMatchObject({
    headSha: preview.headSha,
    liveReview: { verdict: 'approve' },
  });
  await expect(orch.approveIntegration(taskId, preview.targetHeadSha)).rejects.toMatchObject({
    code: 'STALE_TASK_PREVIEW',
  });
  expect(
    (await orch.approveIntegration(taskId, preview.targetHeadSha, 'user', preview.headSha)).merged,
  ).toBe(true);
  expect(detail().mission.status).toBe('completed');
  expect(detail().attempts).toHaveLength(1);
}, 60000);

it('falls back from a cyclic model plan and refuses to substitute another account for a missing reviewer', async () => {
  const { orch, id, plans, writer, detail } = await setup();
  plans[0] = { ...draft, tasks: [{ ...task, dependencies: ['guide'] }] };
  const candidate = await orch.planMission(id);
  expect(detail().recentEvents.some((e) => e.type === 'planner.fallback')).toBe(true);
  expect(candidate.planJson.tasks.every((t) => t.providerPreference === writer.id)).toBe(true);
  expect(candidate.planJson.tasks.length).toBeGreaterThan(1);
  orch.approvePlan(id, candidate.revision);
  orch.setAdapters(new Map([[writer.id, writer]]));
  await expect(orch.startMission(id, 'start')).rejects.toMatchObject({
    code: 'MISSION_PROVIDER_UNAVAILABLE',
  });
  expect(detail().attempts).toEqual([]);
}, 20000);

it('prevents a reviewer from sharing the worker account directory even through a path alias', async () => {
  const { orch, id, project, team, writer } = await setup();
  const config = orch.getConfig();
  const home = join(project.repoPath, 'account');
  config.providers = config.providers.map((p) => ({
    ...p,
    codexHome: p.id === writer.id ? home : join(home, 'child', '..'),
  }));
  orch.updateConfig(config);
  expect(() => orch.createMission(project.id, 'Second guide', team)).toThrow(
    /separate account directories/,
  );
  await expect(orch.planMission(id)).rejects.toMatchObject({ code: 'DUPLICATE_ACCOUNT_DIRECTORY' });
  expect(orch.getMission(id).mission.status).toBe('draft');
}, 20000);
