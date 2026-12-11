import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ProviderId } from '@triad/contracts';
import { MockAgentAdapter } from '@triad/adapters';
import { OrchestratorError, TriadOrchestrator, type AdapterPort } from '@triad/core';
import { GitWorktreeManager, runGit } from '@triad/git';
import { SqliteTriadRepository } from '@triad/storage';
import { createDisposableGitRepo, waitForCondition } from './index.js';

describe('Triad end-to-end orchestration & adversarial pipeline', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  it(
    'runs full mission DAG with isolated worktrees, human merge gates, and scrubbed exports',
    { timeout: 180_000 },
    async () => {
      const { repoPath } = await createDisposableGitRepo('triad-full-');
      const dataDir = mkdtempSync(join(tmpdir(), 'triad-db-'));
      const dbPath = join(dataDir, 'triad.db');
      const repo = new SqliteTriadRepository(dbPath);
      const git = new GitWorktreeManager();
      const mock = new MockAgentAdapter({ delayMs: 25 });
      const adapters = new Map<ProviderId, AdapterPort>([['mock', mock]]);
      const orch = new TriadOrchestrator({
        repo,
        git,
        adapters,
        preferMockExecution: true,
      });
      cleanups.push(() => {
        repo.close();
        rmSync(repoPath, { recursive: true, force: true });
        rmSync(dataDir, { recursive: true, force: true });
      });

      const project = await orch.openProject(repoPath);
      const caps = await orch.probeProviders();
      expect(caps.some((c) => c.provider === 'mock' && c.status === 'available')).toBe(true);

      const mission = orch.createMission(
        project.id,
        'Build a task tracker with API, UI, and tests',
      );

      // Cannot start before plan approval
      await expect(orch.startMission(mission.id, 'idem-early')).rejects.toThrow(OrchestratorError);

      const plan = await orch.planMission(mission.id);
      expect(plan.critiques).toHaveLength(2);
      expect(plan.planJson.tasks).toHaveLength(4);

      const planApproval = orch.approvePlan(mission.id, plan.revision);
      expect(planApproval.status).toBe('approved');

      const liveOrchestrator = new TriadOrchestrator({ repo, git, adapters });
      await expect(
        liveOrchestrator.startMission(mission.id, 'no-live-provider'),
      ).rejects.toMatchObject({ code: 'NO_AVAILABLE_ADAPTER' });
      expect(orch.getMission(mission.id).attempts).toEqual([]);

      const started = await orch.startMission(mission.id, 'idem-start-1');
      expect(started.status).toBe('executing');
      await waitForCondition(() => orch.getMission(mission.id).tasks[0]?.status === 'running');
      expect((await orch.pauseMission(mission.id)).status).toBe('paused');

      // Sequentially approve each task as it enters `integration` (T1 -> parallel T2 & T3 -> T4)
      const approvedSet = new Set<string>();
      await waitForCondition(() => {
        const detail = orch.getMission(mission.id);
        return detail.tasks.some((t) => t.status === 'integration');
      });

      while (approvedSet.size < 4) {
        await waitForCondition(() => {
          const tasks = orch.getMission(mission.id).tasks;
          return tasks.some((t) => t.status === 'integration' && !approvedSet.has(t.id));
        });
        const readyToMerge = orch
          .getMission(mission.id)
          .tasks.filter((t) => t.status === 'integration' && !approvedSet.has(t.id));

        for (const t of readyToMerge) {
          const preview = await orch.previewIntegration(t.id);
          expect(preview.hasConflicts).toBe(false);
          const result = await orch.approveIntegration(t.id, preview.targetHeadSha);
          expect(result.merged).toBe(true);
          approvedSet.add(t.id);
          if (approvedSet.size === 1) {
            expect(orch.getMission(mission.id).attempts).toHaveLength(1);
            expect((await orch.startMission(mission.id, 'idem-resume-1')).status).toBe('executing');
          }
        }
      }

      const finalDetail = orch.getMission(mission.id);
      expect(finalDetail.mission.status).toBe('completed');
      expect(finalDetail.tasks.every((t) => t.status === 'done')).toBe(true);
      // Content-addressed context_packet and review_verdict artifacts persisted per task
      expect(finalDetail.artifacts.filter((a) => a.type === 'context_packet')).toHaveLength(4);
      expect(finalDetail.artifacts.filter((a) => a.type === 'review_verdict')).toHaveLength(4);
      for (const art of finalDetail.artifacts) {
        expect(existsSync(join(repoPath, art.path))).toBe(true);
      }

      // Worker proposed context stays `proposed`, never auto-verified
      const proposedNotes = finalDetail.contextRecords.filter((c) => c.kind === 'note');
      expect(proposedNotes.length).toBeGreaterThan(0);
      expect(proposedNotes.every((c) => c.verificationStatus === 'proposed')).toBe(true);

      // Export JSON and Markdown reports
      const jsonExp = orch.exportMission(mission.id, 'json');
      const mdExp = orch.exportMission(mission.id, 'md');
      expect(existsSync(jsonExp.path)).toBe(true);
      expect(existsSync(mdExp.path)).toBe(true);
      expect(readFileSync(mdExp.path, 'utf8')).toContain('Triad Mission Report');
      expect(readFileSync(mdExp.path, 'utf8')).toContain('## Local Metrics');
      expect(JSON.parse(readFileSync(jsonExp.path, 'utf8')).metrics.missionId).toBe(mission.id);

      // Local metrics derived from the durable ledger
      const metrics = orch.getMissionMetrics(mission.id);
      expect(metrics.tasks).toMatchObject({ total: 4, done: 4, failed: 0, blocked: 0 });
      expect(metrics.attempts.total).toBe(4);
      expect(metrics.attempts.byStatus.succeeded).toBe(4);
      expect(metrics.taskDurationMs.count).toBe(4);
      expect(metrics.verification).toMatchObject({ merged: 4, conflicts: 0, passRate: 1 });
      expect(metrics.contextPacketChars.count).toBe(4);
      expect(metrics.contextPacketChars.max).toBeGreaterThan(0);
      expect(finalDetail.mergeAttempts.every((attempt) => attempt.testResult?.exitCode === 0)).toBe(
        true,
      );
    },
  );

  it('rejects hallucinated completion without commit and blocks stale task merge after ADR update', async () => {
    const { repoPath } = await createDisposableGitRepo('triad-adv-');
    const dataDir = mkdtempSync(join(tmpdir(), 'triad-db-adv-'));
    const dbPath = join(dataDir, 'triad.db');
    const repo = new SqliteTriadRepository(dbPath);
    const git = new GitWorktreeManager();

    // 1) Worker exits 0 without committing -> MUST fail (invalid_output)
    const noCommitMock = new MockAgentAdapter({ mode: 'no_commit', delayMs: 20 });
    const orch1 = new TriadOrchestrator({
      repo,
      git,
      adapters: new Map<ProviderId, AdapterPort>([['mock', noCommitMock]]),
      preferMockExecution: true,
    });
    cleanups.push(() => {
      repo.close();
      rmSync(repoPath, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    });

    const project = await orch1.openProject(repoPath);
    const m1 = orch1.createMission(project.id, 'No-commit adversarial test');
    const p1 = await orch1.planMission(m1.id);
    orch1.approvePlan(m1.id, p1.revision);
    await orch1.startMission(m1.id, 'idem-nc');

    await waitForCondition(() => {
      const t1 = orch1.getMission(m1.id).tasks[0];
      return t1?.status === 'failed';
    });
    const failedT1 = orch1.getMission(m1.id).tasks[0];
    expect(failedT1?.status).toBe('failed');

    // 2) Stale ADR invalidation: update ADR after task reaches integration -> task blocked & merge refused
    const commitMock = new MockAgentAdapter({ mode: 'commit', delayMs: 20 });
    const orch2 = new TriadOrchestrator({
      repo,
      git,
      adapters: new Map<ProviderId, AdapterPort>([['mock', commitMock]]),
      preferMockExecution: true,
    });
    const m2 = orch2.createMission(project.id, 'Stale ADR invalidation test');
    const p2 = await orch2.planMission(m2.id);
    orch2.approvePlan(m2.id, p2.revision);
    await orch2.startMission(m2.id, 'idem-adr');

    await waitForCondition(() => {
      const t = orch2.getMission(m2.id).tasks[0];
      return t?.status === 'integration';
    });
    const t2First = orch2.getMission(m2.id).tasks[0];
    expect(t2First).toBeDefined();

    // Record breaking ADR -> quarantines task to `blocked`
    orch2.recordDecision({
      missionId: m2.id,
      key: 'auth-strategy',
      question: 'JWT or Session?',
      choice: 'Session cookies',
      rationale: 'Revocable sessions',
    });

    const afterAdr = orch2.getMission(m2.id).tasks[0];
    expect(afterAdr?.status).toBe('blocked');

    if (t2First) {
      const preview = await orch2.previewIntegration(t2First.id);
      await expect(orch2.approveIntegration(t2First.id, preview.targetHeadSha)).rejects.toThrow(
        OrchestratorError,
      );
    }
  });
  it.each(['changed commit', 'decision after restart'])(
    'blocks integration after %s',
    async (scenario) => {
      const { repoPath } = await createDisposableGitRepo('triad-review-');
      const repo = new SqliteTriadRepository(join(repoPath, '.git', 'triad.db'));
      const git = new GitWorktreeManager();
      const adapters = new Map<ProviderId, AdapterPort>([['mock', new MockAgentAdapter()]]);
      const options = { repo, git, adapters, preferMockExecution: true };
      const orch = new TriadOrchestrator(options);
      cleanups.push(() => {
        repo.close();
        rmSync(repoPath, { recursive: true, force: true });
      });
      const project = await orch.openProject(repoPath);
      const mission = orch.createMission(project.id, 'Verify reviewed work with a disposable repo');
      const plan = await orch.planMission(mission.id);
      orch.approvePlan(mission.id, plan.revision);
      await orch.startMission(mission.id, 'review-snapshot');
      await waitForCondition(() => orch.getMission(mission.id).tasks[0]?.status === 'integration');
      const task = orch.getMission(mission.id).tasks[0];
      if (!task?.worktreePath) throw new Error('Expected reviewed worktree.');
      const preview = await orch.previewIntegration(task.id);

      // A fresh orchestrator has the same durable DB, without in-memory packet state.
      const restarted = new TriadOrchestrator(options);
      if (scenario === 'changed commit') {
        writeFileSync(join(task.worktreePath, 'follow-up.txt'), 'After review\n');
        expect((await runGit(task.worktreePath, ['add', 'follow-up.txt'])).exitCode).toBe(0);
        expect((await runGit(task.worktreePath, ['commit', '-m', 'After review'])).exitCode).toBe(
          0,
        );
      } else {
        restarted.recordDecision({
          missionId: mission.id,
          key: 'output-format',
          question: 'Which format?',
          choice: 'JSON',
          rationale: 'Use the documented format.',
        });
        expect(restarted.getMission(mission.id).tasks[0]?.status).toBe('blocked');
      }

      await expect(
        restarted.approveIntegration(task.id, preview.targetHeadSha),
      ).rejects.toMatchObject({
        code: scenario === 'changed commit' ? 'TASK_HEAD_CHANGED' : 'TASK_NOT_INTEGRATABLE',
      });
      expect(restarted.getMission(mission.id).tasks[0]?.status).toBe('blocked');
      expect((await git.inspectRepository(repoPath)).headSha).toBe(preview.targetHeadSha);
    },
  );
});
