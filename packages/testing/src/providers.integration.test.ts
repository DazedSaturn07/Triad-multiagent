import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentEvent, CapabilityReport, ProviderConfig } from '@triad/contracts';
import { ApiModelAdapter, MockAgentAdapter, type MockWorkerOptions } from '@triad/adapters';
import { TriadOrchestrator, type AdapterPort } from '@triad/core';
import { GitWorktreeManager, runGit } from '@triad/git';
import { SqliteTriadRepository } from '@triad/storage';
import { createDisposableGitRepo, waitForCondition } from './index.js';

/** A mock worker presented as a live CLI provider with its own id. */
function liveMock(id: string, options: MockWorkerOptions = {}): AdapterPort {
  const inner = new MockAgentAdapter({ delayMs: 20, ...options });
  return {
    id,
    kind: 'cli',
    probe: async (): Promise<CapabilityReport> => ({
      ...(await inner.probe()),
      provider: id,
      kind: 'cli',
    }),
    start: async (request, emit: (event: AgentEvent) => void) => {
      // Read-only planning calls fail so the built-in planner runs; mock workers would edit files.
      if (request.readOnly) {
        return {
          runId: request.runId,
          pid: null,
          done: Promise.resolve({
            runId: request.runId,
            status: 'failed' as const,
            exitCode: 1,
            errorClass: 'internal_error' as const,
            providerSessionId: null,
            finalText: '',
            stderrSummary: 'planning disabled in test',
            durationMs: 0,
          }),
        };
      }
      return inner.start(request, emit);
    },
    cancel: (runId) => inner.cancel(runId),
  };
}

function apiConfig(id: string, baseUrl = 'http://127.0.0.1:9/v1'): ProviderConfig {
  return {
    id,
    type: 'api',
    label: id,
    protocol: 'openai',
    baseUrl,
    model: 'test-model',
    apiKeyEnv: '',
    maxOutputTokens: 16_384,
    enabled: true,
  };
}

async function approveAll(
  orch: TriadOrchestrator,
  missionId: string,
  count: number,
): Promise<void> {
  const approved = new Set<string>();
  while (approved.size < count) {
    try {
      await waitForCondition(
        () =>
          orch
            .getMission(missionId)
            .tasks.some((t) => t.status === 'integration' && !approved.has(t.id)),
        30_000,
      );
    } catch (err) {
      const detail = orch.getMission(missionId);
      const state = detail.tasks.map((t) => `${t.id}=${t.status}`).join(' ');
      const events = detail.recentEvents
        .slice(-12)
        .map(
          (e) =>
            `${e.type} ${JSON.stringify(e.payload).slice(0, e.payload.to === 'failed' ? 4000 : 300)}`,
        )
        .join('\n');
      throw new Error(
        `${(err as Error).message}\nmission=${detail.mission.status} ${state}\n${events}`,
        { cause: err },
      );
    }
    const task = orch
      .getMission(missionId)
      .tasks.find((t) => t.status === 'integration' && !approved.has(t.id));
    if (!task) continue;
    const preview = await orch.previewIntegration(task.id);
    const result = await orch.approveIntegration(task.id, preview.targetHeadSha);
    expect(result.merged).toBe(true);
    approved.add(task.id);
  }
}

describe('provider flexibility', () => {
  const cleanups: Array<() => void | Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.();
  });

  async function setup(adapters: Map<string, AdapterPort>, providers: ProviderConfig[]) {
    const { repoPath } = await createDisposableGitRepo('triad-providers-');
    const dataDir = mkdtempSync(join(tmpdir(), 'triad-providers-db-'));
    const repo = new SqliteTriadRepository(join(dataDir, 'triad.db'));
    const orch = new TriadOrchestrator({
      repo,
      git: new GitWorktreeManager(),
      adapters,
      config: { executionMode: 'live', providers },
    });
    cleanups.push(() => {
      repo.close();
      rmSync(repoPath, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    });
    const project = await orch.openProject(repoPath);
    return { orch, repo, repoPath, project };
  }

  it('commits for workers that leave changes uncommitted', async () => {
    const adapters = new Map([['solo', liveMock('solo', { mode: 'write_no_commit' })]]);
    const { orch, repoPath, project } = await setup(adapters, [apiConfig('solo')]);
    const mission = orch.createMission(project.id, 'Single provider that cannot commit');
    const plan = await orch.planMission(mission.id);
    orch.approvePlan(mission.id, plan.revision);
    await orch.startMission(mission.id, 'solo-start');

    await approveAll(orch, mission.id, 4);
    const detail = orch.getMission(mission.id);
    expect(detail.mission.status).toBe('completed');
    expect(detail.attempts.every((a) => a.adapter === 'solo')).toBe(true);
    const commits = detail.recentEvents.filter((e) => e.type === 'task.committed_by_triad');
    expect(commits).toHaveLength(4);
    const history = await runGit(repoPath, ['rev-list', 'main']);
    expect(history.exitCode).toBe(0);
    expect(history.stdout.trim().split(/\s+/)).toEqual(
      expect.arrayContaining(commits.map((e) => e.payload.headSha)),
    );
  }, 120_000);

  it('spreads tasks across several providers and fails over when one is unusable', async () => {
    const adapters = new Map([
      ['alpha', liveMock('alpha')],
      ['beta', liveMock('beta')],
    ]);
    const { orch, repo, project } = await setup(adapters, [apiConfig('alpha'), apiConfig('beta')]);
    const mission = orch.createMission(project.id, 'Two providers');
    const plan = await orch.planMission(mission.id);
    expect(plan.planJson.tasks.map((t) => t.providerPreference)).toEqual([
      'alpha',
      'beta',
      'alpha',
      'beta',
    ]);
    orch.approvePlan(mission.id, plan.revision);
    await orch.startMission(mission.id, 'multi-start');
    await approveAll(orch, mission.id, 4);
    expect(new Set(orch.getMission(mission.id).attempts.map((a) => a.adapter))).toEqual(
      new Set(['alpha', 'beta']),
    );

    // beta loses its sign-in: new work goes to alpha only.
    const beta = repo.listCapabilities().find((c) => c.provider === 'beta');
    if (!beta) throw new Error('beta was not probed');
    repo.saveCapability({ ...beta, status: 'auth_required', message: 'signed out' });
    const second = orch.createMission(project.id, 'Failover');
    const secondPlan = await orch.planMission(second.id);
    expect(secondPlan.planJson.tasks.every((t) => t.providerPreference === 'alpha')).toBe(true);
    orch.approvePlan(second.id, secondPlan.revision);
    await orch.startMission(second.id, 'failover-start');
    await approveAll(orch, second.id, 4);
    expect(orch.getMission(second.id).attempts.every((a) => a.adapter === 'alpha')).toBe(true);
  }, 180_000);

  it('pins workers and holds each commit for independent review and human merge approval', async () => {
    const calls: Array<{ provider: string; taskId: string; readOnly?: boolean; prompt: string }> =
      [];
    function profileAdapter(id: string, responses: string[] = []): AdapterPort {
      const probe = liveMock(id).probe;
      let workerRuns = 0;
      return {
        id,
        kind: 'cli',
        probe,
        async start(request) {
          calls.push({
            provider: id,
            taskId: request.task.taskId,
            readOnly: request.readOnly,
            prompt: request.prompt,
          });
          let finalText: string;
          if (request.readOnly) {
            finalText = responses.shift() ?? 'incomplete';
          } else {
            workerRuns += 1;
            const path = id + '.txt';
            writeFileSync(join(request.task.worktreePath, path), 'Attempt ' + workerRuns);
            finalText = JSON.stringify({
              changedPaths: [path],
              commitSha: null,
              testResults: [],
              blockers: [],
              unresolvedRisks: [],
            });
          }
          return {
            runId: request.runId,
            pid: null,
            done: Promise.resolve({
              runId: request.runId,
              status: 'succeeded',
              exitCode: 0,
              errorClass: null,
              providerSessionId: null,
              finalText,
              stderrSummary: '',
              durationMs: 1,
            }),
          };
        },
        async cancel() {},
      };
    }

    const worker = 'codex-worker';
    const google = 'antigravity-worker';
    const reviewer = 'codex-reviewer';
    const approve = JSON.stringify({
      verdict: 'approve',
      summary: 'Reviewed the exact commit.',
      findings: [],
    });
    const reject = JSON.stringify({
      verdict: 'reject',
      summary: 'Revise the output.',
      findings: [
        {
          severity: 'high',
          evidence: 'antigravity-worker.txt:1',
          issue: 'Incomplete output',
          correction: 'Revise the output file',
        },
      ],
    });
    const adapters = new Map([
      [worker, profileAdapter(worker)],
      [google, profileAdapter(google)],
      [reviewer, profileAdapter(reviewer, ['not a verdict', approve, reject, approve])],
    ]);
    const providers: ProviderConfig[] = [
      {
        id: worker,
        type: 'cli',
        adapter: 'codex',
        binary: 'codex',
        model: '',
        codexHome: join(tmpdir(), 'codex-worker'),
        enabled: true,
      },
      { id: google, type: 'cli', adapter: 'antigravity', binary: 'agy', model: '', enabled: true },
      {
        id: reviewer,
        type: 'cli',
        adapter: 'codex',
        binary: 'codex',
        model: '',
        codexHome: join(tmpdir(), 'codex-reviewer'),
        enabled: true,
      },
    ];
    const { orch, repo, repoPath, project } = await setup(adapters, providers);
    const assignments = { workerIds: [worker, google] as [string, string], reviewerId: reviewer };
    const mission = orch.createMission(project.id, 'Produce two independent files', assignments);
    expect(repo.getMission(mission.id)?.providers).toEqual(assignments);
    const plan = await orch.planMission(mission.id, {
      missionId: mission.id,
      revision: 1,
      summary: 'Implement two files',
      questions: [],
      tasks: [
        {
          id: 'T1',
          title: 'First file',
          objective: 'First file',
          dependencies: [],
          acceptanceCriteria: ['A file exists'],
          providerPreference: reviewer,
        },
        {
          id: 'T2',
          title: 'Second file',
          objective: 'Second file',
          dependencies: ['T1'],
          acceptanceCriteria: ['A second file exists'],
        },
      ],
    });
    expect(plan.planJson.tasks.map(({ providerPreference }) => providerPreference)).toEqual([
      worker,
      google,
    ]);
    orch.approvePlan(mission.id, plan.revision);
    await orch.startMission(mission.id, 'reviewed-start');

    const first = orch.getMission(mission.id).tasks.find(({ title }) => title === 'First file');
    const second = orch.getMission(mission.id).tasks.find(({ title }) => title === 'Second file');
    if (!first || !second) throw new Error('Expected both tasks');
    const waitForTask = (id: string, status: string) =>
      waitForCondition(() => repo.getTask(id)?.status === status);
    await waitForTask(first.id, 'blocked');
    await expect(orch.previewIntegration(first.id)).rejects.toMatchObject({
      code: 'TASK_NOT_INTEGRATABLE',
    });
    expect(repo.listApprovals(mission.id).filter(({ taskId }) => taskId === first.id)).toHaveLength(
      0,
    );

    await orch.retryTask(first.id);
    expect(repo.listTaskAttempts(first.id)).toHaveLength(1);
    let preview = await orch.previewIntegration(first.id);
    expect(repo.listApprovals(mission.id).find(({ taskId }) => taskId === first.id)).toMatchObject({
      status: 'pending',
      evidence: { liveReview: { reviewer, commitSha: preview.headSha, verdict: 'approve' } },
    });
    expect((await runGit(repoPath, ['rev-parse', 'main'])).stdout.trim()).toBe(
      preview.targetHeadSha,
    );
    await expect(
      orch.approveIntegration(first.id, preview.targetHeadSha, undefined, '0'.repeat(40)),
    ).rejects.toMatchObject({ code: 'STALE_TASK_PREVIEW' });
    expect(
      (await orch.approveIntegration(first.id, preview.targetHeadSha, undefined, preview.headSha))
        .merged,
    ).toBe(true);

    await waitForTask(second.id, 'blocked');
    expect(
      repo.listApprovals(mission.id).filter(({ taskId }) => taskId === second.id),
    ).toHaveLength(0);
    await orch.retryTask(second.id);
    await waitForTask(second.id, 'integration');
    preview = await orch.previewIntegration(second.id);
    expect(
      (await orch.approveIntegration(second.id, preview.targetHeadSha, undefined, preview.headSha))
        .merged,
    ).toBe(true);
    expect(repo.getMission(mission.id)?.status).toBe('completed');
    expect(repo.listTaskAttempts(second.id)).toHaveLength(2);
    expect(calls.filter(({ readOnly }) => !readOnly).map(({ provider }) => provider)).toEqual([
      worker,
      google,
      google,
    ]);
    expect(calls.filter(({ readOnly }) => readOnly).map(({ provider }) => provider)).toEqual([
      reviewer,
      reviewer,
      reviewer,
      reviewer,
    ]);
    expect(calls.filter(({ readOnly }) => !readOnly).at(-1)?.prompt).toContain(
      'Revise the output file',
    );
  }, 120_000);

  it('plans for six selected workers and accepts assignment changes before approval', async () => {
    const workers = Array.from({ length: 6 }, (_, i) => 'worker-' + i);
    const { orch, project, repo } = await setup(
      new Map(workers.map((id) => [id, liveMock(id)])),
      workers.map((id) => apiConfig(id)),
    );
    const mission = orch.createMission(project.id, 'Run a larger team', {
      workerIds: workers,
      reviewerId: null,
      maxParallel: 3,
      allocation: 'planner',
    });
    const plan = await orch.planMission(mission.id, {
      missionId: mission.id,
      revision: 1,
      summary: 'Independent tasks',
      questions: [],
      tasks: workers.map((_, i) => ({
        id: 'T' + (i + 1),
        title: 'Task ' + i,
        objective: 'Implement the tested change',
        dependencies: [],
        acceptanceCriteria: ['A real change is committed'],
      })),
    });
    expect(plan.planJson.tasks.map((task) => task.providerPreference)).toEqual(workers);
    expect(() => orch.approvePlan(mission.id, plan.revision, 'user', { T1: 'unselected' })).toThrow(
      /selected worker/,
    );
    orch.approvePlan(mission.id, plan.revision, 'user', { T1: 'worker-5', T6: 'worker-0' });
    expect(repo.getPlan(mission.id, plan.revision)?.planJson.tasks[0]?.providerPreference).toBe(
      'worker-5',
    );
    expect(
      repo.listTasks(mission.id).find((task) => task.id.endsWith('-T1'))?.providerPreference,
    ).toBe('worker-5');
  });

  it('rejects protected paths before committing', async () => {
    const adapters = new Map([['solo', liveMock('solo', { mode: 'write_no_commit' })]]);
    const { orch, project } = await setup(adapters, [apiConfig('solo')]);
    const mission = orch.createMission(project.id, 'Worker writes a secret file');
    const plan = await orch.planMission(mission.id);
    orch.approvePlan(mission.id, plan.revision);
    process.env.TRIAD_MOCK_FILE = '.env';
    try {
      await orch.startMission(mission.id, 'protected-start');
      await waitForCondition(() => orch.getMission(mission.id).tasks[0]?.status === 'failed');
    } finally {
      delete process.env.TRIAD_MOCK_FILE;
    }
    const failure = orch
      .getMission(mission.id)
      .recentEvents.find((e) => e.type === 'task.status_changed' && e.payload.to === 'failed');
    expect(failure?.payload.errorClass).toBe('unsafe_action');
    expect(String(failure?.payload.reason)).toContain('.env');
  });

  it('runs a whole mission on an API model: live plan, critiques, edits, review, merge', async () => {
    const calls: string[] = [];
    const server: Server = createServer((req, res) => {
      let raw = '';
      req.on('data', (c: Buffer) => (raw += c.toString('utf8')));
      req.on('end', () => {
        res.setHeader('content-type', 'application/json');
        if (req.url === '/v1/models') {
          res.end(JSON.stringify({ data: [{ id: 'test-model' }] }));
          return;
        }
        const body = JSON.parse(raw) as { messages: Array<{ role: string; content: string }> };
        const user = body.messages.find((m) => m.role === 'user')?.content ?? '';
        const system = body.messages.find((m) => m.role === 'system')?.content ?? '';
        let content: string;
        if (/PlanSchema/.test(user)) {
          calls.push('plan');
          content = JSON.stringify({
            missionId: 'ignored',
            revision: 1,
            summary: 'Add a greeting module and its test',
            questions: [],
            tasks: [
              {
                id: 'T1',
                title: 'Greeting module',
                objective: 'Create src/greet.js',
                dependencies: [],
                acceptanceCriteria: ['greet() returns a string'],
                fileOwnershipHints: ['src'],
                providerPreference: 'Some-Unknown-Provider',
              },
              {
                id: 'T2',
                title: 'Greeting test',
                objective: 'Create test/greet.test.js',
                dependencies: ['T1'],
                acceptanceCriteria: ['Test covers greet()'],
                fileOwnershipHints: ['test'],
              },
            ],
          });
        } else if (/Audit Focus/.test(user)) {
          calls.push('critique');
          content = JSON.stringify({
            summary: 'Looks fine',
            findings: [
              {
                id: 'F1',
                severity: 'low',
                impactedTaskId: 'T2',
                evidence: 'Plan has a test task',
                issue: 'Name the test runner',
                correction: 'Use node:test',
              },
            ],
          });
        } else if (/implementation worker/i.test(system)) {
          const taskId = /- Task: \S*?(T\d+)\b/.exec(user)?.[1] ?? 'T0';
          calls.push(`work:${taskId}`);
          const path = taskId === 'T1' ? 'src/greet.js' : 'test/greet.test.js';
          content =
            '```json\n' +
            JSON.stringify({
              summary: `Implemented ${taskId}`,
              files: [{ path, action: 'write', content: `// ${taskId}\nmodule.exports = {};\n` }],
            }) +
            '\n```';
        } else {
          content = 'unexpected request';
        }
        res.end(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
          }),
        );
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;

    const provider = apiConfig('local-llm', baseUrl);
    const adapter = new ApiModelAdapter({
      id: 'local-llm',
      label: 'Local LLM',
      protocol: 'openai',
      baseUrl,
      model: 'test-model',
    });
    const { orch, repoPath, project } = await setup(new Map([['local-llm', adapter]]), [provider]);

    const mission = orch.createMission(project.id, 'Add a greeting module with a test');
    // No manual probe: planning probes on its own when nothing has been checked yet.
    const plan = await orch.planMission(mission.id);
    expect(plan.planJson.summary).toBe('Add a greeting module and its test');
    expect(plan.planJson.tasks.map((t) => t.providerPreference)).toEqual(['auto', 'auto']);
    expect(plan.critiques.map((c) => c.provider)).toEqual(['local-llm', 'local-llm']);

    orch.approvePlan(mission.id, plan.revision);
    await orch.startMission(mission.id, 'api-start');
    await approveAll(orch, mission.id, 2);

    const detail = orch.getMission(mission.id);
    expect(detail.mission.status).toBe('completed');
    expect(calls).toEqual(['plan', 'critique', 'critique', 'work:T1', 'work:T2']);
    expect(readFileSync(join(repoPath, 'src', 'greet.js'), 'utf8')).toContain('// T1');
    expect(readFileSync(join(repoPath, 'test', 'greet.test.js'), 'utf8')).toContain('// T2');

    const result = await orch.testProvider('local-llm');
    expect(result.ok).toBe(false);
    expect(result.errorClass).toBe('invalid_output');
  }, 120_000);
});
