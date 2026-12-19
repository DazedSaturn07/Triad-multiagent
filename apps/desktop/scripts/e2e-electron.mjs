/* global process, console, setTimeout, clearTimeout */
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { terminateProcessTree } from '@triad/core';

const __dirname = dirname(fileURLToPath(import.meta.url));
const desktopDir = resolve(__dirname, '..');
const rootDir = resolve(desktopDir, '..', '..');
const require = createRequire(import.meta.url);
const electronExe = String(require('electron'));
const workDir = mkdtempSync(resolve(tmpdir(), 'triad-e2e-'));
const resultFile = resolve(workDir, 'result.json');

const e2eDriverScript = `
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

function assert(cond, msg) {
  if (!cond) throw new Error('E2E assertion failed: ' + msg);
}

async function waitFor(fn, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error('Timed out waiting for condition after ' + timeoutMs + 'ms');
}

(async () => {
  const root = ${JSON.stringify(rootDir)};
  const resultPath = ${JSON.stringify(resultFile)};
  const load = (rel) => import(pathToFileURL(path.join(root, rel)).href);

  const { SqliteTriadRepository } = await load('packages/storage/dist/index.js');
  const { TriadOrchestrator } = await load('packages/core/dist/index.js');
  const { GitWorktreeManager, runGit } = await load('packages/git/dist/index.js');
  const { MockAgentAdapter } = await load('packages/adapters/dist/index.js');
  const { TypedIpcRouter } = await load('apps/desktop/dist/main/ipc-router.js');

  const workDir = ${JSON.stringify(workDir)};
  const repoDir = path.join(workDir, 'repo');
  const dataDir = path.join(workDir, 'data');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  let repo;
  let orch;
  try {
    // 1. Initialize disposable Git repository
    await runGit(repoDir, ['init', '-b', 'main']);
    await runGit(repoDir, ['config', 'user.email', 'e2e@triad.local']);
    await runGit(repoDir, ['config', 'user.name', 'Triad E2E']);
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# E2E Repo\\n', 'utf8');
    await runGit(repoDir, ['add', '.']);
    await runGit(repoDir, ['commit', '-m', 'Initial commit']);

    // 2. Boot Triad's backend using Electron's embedded Node runtime.
    repo = new SqliteTriadRepository(path.join(dataDir, 'triad.db'));
    const git = new GitWorktreeManager();
    orch = new TriadOrchestrator({
      repo,
      git,
      adapters: new Map([['mock', new MockAgentAdapter({ delayMs: 25 })]]),
      backupDir: path.join(dataDir, 'backups'),
      preferMockExecution: true,
    });
    const router = new TypedIpcRouter(orch);

    // 3. Open repo & probe providers
    const openRes = await router.handle('project.open', { path: repoDir });
    assert(openRes.ok, 'project.open failed: ' + JSON.stringify(openRes));
    const project = openRes.data;

    const probeRes = await router.handle('providers.probe', {});
    assert(probeRes.ok && probeRes.data.some((c) => c.provider === 'mock' && c.status === 'available'), 'providers.probe failed');

    // 4. Create mission & verify unapproved start is rejected
    const createRes = await router.handle('mission.create', {
      projectId: project.id,
      prompt: 'Build a full-stack task tracker with API, UI, and tests',
    });
    assert(createRes.ok, 'mission.create failed');
    const missionId = createRes.data.id;

    const earlyStart = await router.handle('mission.start', {
      missionId,
      idempotencyKey: 'early-start',
    });
    assert(!earlyStart.ok && earlyStart.error.code === 'PLAN_APPROVAL_REQUIRED', 'unapproved start must be blocked');

    // 5. Plan + 2 independent critiques + approve plan + start
    const planRes = await router.handle('mission.plan', { missionId });
    assert(planRes.ok && planRes.data.critiques.length === 2, 'plan + 2 critiques failed');

    const approvePlanRes = await router.handle('mission.approvePlan', {
      missionId,
      revision: planRes.data.revision,
    });
    assert(approvePlanRes.ok && approvePlanRes.data.status === 'approved', 'approvePlan failed');

    const startRes = await router.handle('mission.start', {
      missionId,
      idempotencyKey: 'e2e-start-1',
    });
    assert(startRes.ok && startRes.data.status === 'executing', 'mission.start failed');

    // 6. Execute DAG with human merge approval gate for every task
    const mergedIds = new Set();
    while (mergedIds.size < 4) {
      await waitFor(() => {
        const d = orch.getMission(missionId);
        const failed = d.tasks.filter((t) => ['blocked', 'failed', 'cancelled'].includes(t.status));
        assert(failed.length === 0, JSON.stringify({
          tasks: failed.map((t) => ({ id: t.id, status: t.status })),
          failures: d.recentEvents.filter((event) =>
            event.type === 'task.status_changed' && event.payload.to === 'failed'
          ).slice(-3),
        }));
        return d.tasks.some((t) => t.status === 'integration' && !mergedIds.has(t.id));
      });
      const ready = orch.getMission(missionId).tasks.filter((t) => t.status === 'integration' && !mergedIds.has(t.id));
      for (const task of ready) {
        const preview = await router.handle('integration.preview', { taskId: task.id });
        assert(preview.ok && !preview.data.hasConflicts, 'integration.preview failed for ' + task.id);

        const merge = await router.handle('integration.approve', {
          taskId: task.id,
          expectedBaseSha: preview.data.targetHeadSha,
        });
        assert(merge.ok && merge.data.merged, 'integration.approve failed for ' + task.id);
        mergedIds.add(task.id);
      }
    }

    const detailRes = await router.handle('mission.get', { missionId });
    assert(detailRes.ok && detailRes.data.mission.status === 'completed', 'mission must reach completed');
    assert(detailRes.data.artifacts.length === 8, 'expected 4 context_packet + 4 review_verdict artifacts');

    const metricsRes = await router.handle('mission.metrics', { missionId });
    assert(metricsRes.ok, 'mission.metrics IPC failed');
    assert(metricsRes.data.tasks.done === 4, 'metrics must count 4 verified tasks');
    assert(metricsRes.data.verification.passRate === 1, 'metrics pass rate must be 1');
    assert(metricsRes.data.contextPacketChars.count === 4, 'metrics must record 4 packet sizes');

    // 7. Export JSON & MD + Online SQLite Backup + Log Prune
    const expJson = await router.handle('mission.export', { missionId, format: 'json' });
    const expMd = await router.handle('mission.export', { missionId, format: 'md' });
    assert(expJson.ok && fs.existsSync(expJson.data.path), 'JSON export failed');
    assert(expMd.ok && fs.existsSync(expMd.data.path), 'MD export failed');

    const backupRes = await router.handle('system.backup', {});
    assert(backupRes.ok && fs.existsSync(backupRes.data.path), 'SQLite online backup failed');

    const pruneRes = await router.handle('system.pruneLogs', { retentionDays: 7 });
    assert(pruneRes.ok, 'log prune failed');

    // 8. Verify renderer HTML bundle exists on disk
    assert(fs.existsSync(path.join(root, 'apps/desktop/dist/renderer/index.html')), 'renderer bundle missing');
    assert(fs.existsSync(path.join(root, 'apps/desktop/dist/preload/index.cjs')), 'preload CJS bundle missing');

    fs.writeFileSync(resultPath, JSON.stringify({
      ok: true,
      electronNode: process.version,
      abi: process.versions.modules,
      tasksMerged: mergedIds.size,
      artifactsPersisted: detailRes.data.artifacts.length,
      eventsRecorded: detailRes.data.recentEvents.length,
    }));
  } catch (err) {
    fs.writeFileSync(resultPath, JSON.stringify({
      ok: false,
      error: err instanceof Error ? err.stack || err.message : String(err),
    }));
    process.exitCode = 1;
  } finally {
    try { await orch?.shutdown(); } catch {}
    try { repo?.close(); } catch {}
  }
})();
`;

const child = spawn(electronExe, [], {
  cwd: rootDir,
  shell: false,
  windowsHide: true,
  detached: process.platform !== 'win32',
  env: {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
  },
  stdio: ['pipe', 'inherit', 'inherit'],
});

let timedOut = false;
let spawnError;
const exitCode = await new Promise((resolveDone) => {
  const timer = setTimeout(() => {
    timedOut = true;
    void terminateProcessTree(child);
  }, 120_000);
  child.once('error', (error) => {
    spawnError = error;
  });
  child.once('close', (code) => {
    clearTimeout(timer);
    resolveDone(code ?? 1);
  });
  child.stdin.on('error', () => undefined);
  child.stdin.end(e2eDriverScript, 'utf8');
});

try {
  if (spawnError) throw spawnError;
  if (timedOut) throw new Error('Electron timed out after 120 seconds.');
  if (!existsSync(resultFile))
    throw new Error(`Electron exited with status ${exitCode} before reporting a result.`);
  const report = JSON.parse(readFileSync(resultFile, 'utf8'));
  if (!report.ok || exitCode !== 0) {
    throw new Error(report.error ?? `Electron exited with status ${exitCode}`);
  }
  process.stdout.write(`Electron E2E PASSED: ${JSON.stringify(report)}\n`);
} catch (error) {
  console.error('Electron E2E FAILED:', error);
  process.exitCode = 1;
} finally {
  try {
    rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    // Never mask E2E pass/fail exit code with transient Windows temp locks.
  }
}
