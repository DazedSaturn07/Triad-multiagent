/* global process, console */
// Opt-in live provider smoke test.
//
// Tests the providers configured in the Triad app (or the three CLIs if the app has never
// been configured). Each available provider gets one read-only task and one small write task
// in a disposable Git repository. Live runs use provider quota, so nothing happens unless
// TRIAD_LIVE_SMOKE=1. Skipped providers are reported as skipped, never as passed.
//
//   $env:TRIAD_LIVE_SMOKE = "1"; npm run test:live
//   $env:TRIAD_LIVE_PROVIDERS = "codex,ollama"      # optional subset of provider ids
//   $env:TRIAD_MODEL_CODEX = "gpt-5.6-sol"          # optional model override per provider id
//   $env:TRIAD_CONFIG = "C:\path\to\config.json"    # optional config file
//   $env:TRIAD_LIVE_TIMEOUT_SECONDS = "300"         # optional per-run timeout
//
// API keys stored in the app are encrypted for the app only. To test an API provider here,
// set the environment variable named in its settings, or use Test in the app's Setup screen.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const load = (rel) => import(pathToFileURL(join(rootDir, rel)).href);

const SMOKE_FILE = 'triad-smoke.txt';
const SMOKE_LINE = 'triad live smoke ok';
const READ_MARKER = 'TRIAD-READ-7731';

if (process.env.TRIAD_LIVE_SMOKE !== '1') {
  console.warn(
    'Live smoke SKIPPED: set TRIAD_LIVE_SMOKE=1 to run authenticated provider calls (uses provider quota).',
  );
  process.exit(0);
}

for (const rel of [
  'packages/contracts/dist/index.js',
  'packages/adapters/dist/index.js',
  'packages/git/dist/index.js',
]) {
  if (!existsSync(join(rootDir, rel))) {
    console.error(`Missing ${rel}. Run "npm run build" first.`);
    process.exit(2);
  }
}

const { TriadConfigSchema, sanitizeStreamText } = await load('packages/contracts/dist/index.js');
const { buildAdapterRegistry } = await load('packages/adapters/dist/index.js');
const { runGit } = await load('packages/git/dist/index.js');

function defaultConfigPath() {
  const base =
    process.platform === 'win32'
      ? (process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'))
      : process.platform === 'darwin'
        ? join(homedir(), 'Library', 'Application Support')
        : (process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'));
  return join(base, '@triad', 'desktop', 'triad-data', 'config.json');
}

const configPath = process.env.TRIAD_CONFIG || defaultConfigPath();
let config;
try {
  config = TriadConfigSchema.parse(
    existsSync(configPath) ? JSON.parse(readFileSync(configPath, 'utf8')) : {},
  );
} catch (err) {
  console.error(`Cannot read ${configPath}: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(2);
}

const requested = (process.env.TRIAD_LIVE_PROVIDERS ?? '')
  .split(',')
  .map((p) => p.trim())
  .filter(Boolean);
const configuredIds = config.providers.map((p) => p.id);
const unknown = requested.filter((id) => !configuredIds.includes(id));
if (unknown.length > 0) {
  console.error(
    `Not configured: ${unknown.join(', ')}. Configured providers: ${configuredIds.join(', ') || 'none'}`,
  );
  process.exit(2);
}

const providers = config.providers
  .filter((p) => (requested.length > 0 ? requested.includes(p.id) : p.enabled))
  .map((p) => {
    const rawOverride = process.env[`TRIAD_MODEL_${p.id.toUpperCase().replace(/-/g, '_')}`];
    const override = rawOverride?.trim();
    if (override && override.startsWith('-')) {
      console.error(`Invalid model override for ${p.id}: must not start with "-".`);
      process.exit(2);
    }
    return { ...p, enabled: true, model: override || p.model };
  });
if (providers.length === 0) {
  console.error('No providers to test. Enable one in the app or set TRIAD_LIVE_PROVIDERS.');
  process.exit(2);
}
const registry = buildAdapterRegistry(providers);
const rawTimeout = Number(process.env.TRIAD_LIVE_TIMEOUT_SECONDS ?? 300);
const timeoutSeconds =
  Number.isFinite(rawTimeout) && rawTimeout > 0
    ? Math.max(30, Math.min(3600, Math.floor(rawTimeout)))
    : 300;

async function git(cwd, args) {
  const res = await runGit(cwd, args);
  if (res.exitCode !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr.trim()}`);
  return res.stdout.trim();
}

async function createDisposableRepo(provider) {
  const dir = mkdtempSync(join(tmpdir(), `triad-live-${provider}-`));
  await git(dir, ['init', '-b', 'main']);
  await git(dir, ['config', 'user.email', 'live-smoke@triad.local']);
  await git(dir, ['config', 'user.name', 'Triad Live Smoke']);
  writeFileSync(join(dir, 'README.md'), `# Triad live smoke fixture\n\nMarker: ${READ_MARKER}\n`);
  await git(dir, ['add', '.']);
  await git(dir, ['commit', '-m', 'fixture']);
  return { dir, baseSha: await git(dir, ['rev-parse', 'HEAD']) };
}

async function runOnce(adapter, repo, prompt, readOnly) {
  const task = {
    taskId: `live-smoke-${readOnly ? 'read' : 'write'}`,
    missionId: 'live-smoke',
    planRevision: 1,
    objective: prompt,
    acceptanceCriteria: ['Follow the prompt exactly'],
    worktreePath: repo.dir,
    baseSha: repo.baseSha,
    contextPacketHash: createHash('sha256').update(prompt).digest('hex'),
    timeoutSeconds,
    fileHints: ['README.md'],
  };
  let events = 0;
  const handle = await adapter.start({ runId: randomUUID(), task, prompt, readOnly }, () => {
    events += 1;
  });
  const outcome = await handle.done;
  return {
    status: outcome.status,
    exitCode: outcome.exitCode,
    errorClass: outcome.errorClass,
    durationMs: outcome.durationMs,
    events,
    finalText: sanitizeStreamText(outcome.finalText ?? '', 300),
    detail: sanitizeStreamText((outcome.stderrSummary ?? '').split('\n')[0] ?? '', 300),
  };
}

function failureReason(run) {
  return `${run.status} (${run.errorClass ?? 'no class'})${run.detail ? `: ${run.detail}` : ''}`;
}

async function smokeProvider(provider) {
  const adapter = registry.get(provider.id);
  const probe = await adapter.probe();
  const result = {
    provider: provider.id,
    type: provider.type,
    model: probe.model,
    version: probe.cliVersion,
    probeStatus: probe.status,
    read: { verdict: 'skipped', reason: null },
    write: { verdict: 'skipped', reason: null },
  };
  if (probe.status !== 'available') {
    const reason = `${probe.status}: ${probe.message}`;
    result.read.reason = reason;
    result.write.reason = reason;
    return result;
  }

  const repo = await createDisposableRepo(provider.id);
  result.repo = repo.dir;
  try {
    // Read-only task: answer from the repository without changing it.
    const read = await runOnce(
      adapter,
      repo,
      'Read README.md in the current directory and reply with only the marker value after "Marker:". Do not create, modify, or delete any files.',
      true,
    );
    const readDirty = await git(repo.dir, ['status', '--porcelain']);
    const readProblems = [];
    if (read.status !== 'succeeded') readProblems.push(failureReason(read));
    if (readDirty) {
      readProblems.push(`working tree changed: ${sanitizeStreamText(readDirty, 300)}`);
    }
    if ((await git(repo.dir, ['rev-parse', 'HEAD'])) !== repo.baseSha) {
      readProblems.push('HEAD moved during the read-only run');
    }
    if (read.status === 'succeeded' && !read.finalText.includes(READ_MARKER)) {
      readProblems.push(`marker missing from reply: "${read.finalText.slice(0, 120)}"`);
    }
    result.read = {
      ...read,
      verdict: readProblems.length === 0 ? 'passed' : 'failed',
      reason: readProblems.join('; ') || null,
    };

    // Small write task: one new file with exact content. Triad commits worker changes itself,
    // so a commit by the provider is recorded but not required.
    const write = await runOnce(
      adapter,
      repo,
      `Create a file named ${SMOKE_FILE} in the repository root containing exactly one line: ${SMOKE_LINE}\nDo not modify any other file.`,
      false,
    );
    const target = join(repo.dir, SMOKE_FILE);
    const content =
      existsSync(target) && !lstatSync(target).isSymbolicLink() && lstatSync(target).isFile()
        ? sanitizeStreamText(readFileSync(target, 'utf8').trim(), 500)
        : null;
    const head = await git(repo.dir, ['rev-parse', 'HEAD']);
    const changed = (await git(repo.dir, ['diff', '--name-only', repo.baseSha]))
      .split('\n')
      .concat((await git(repo.dir, ['ls-files', '--others', '--exclude-standard'])).split('\n'))
      .map((f) => f.trim())
      .filter(Boolean);
    const unexpected = [...new Set(changed)].filter((f) => f !== SMOKE_FILE);
    const writeProblems = [];
    if (write.status !== 'succeeded') writeProblems.push(failureReason(write));
    if (content !== SMOKE_LINE) writeProblems.push(`file content: ${JSON.stringify(content)}`);
    if (unexpected.length > 0) writeProblems.push(`unexpected changes: ${unexpected.join(', ')}`);
    result.write = {
      ...write,
      committed: head !== repo.baseSha,
      verdict: writeProblems.length === 0 ? 'passed' : 'failed',
      reason: writeProblems.join('; ') || null,
    };
  } catch (err) {
    const reason = `internal_error: ${sanitizeStreamText(err instanceof Error ? err.message : String(err), 500)}`;
    if (result.read.verdict === 'skipped') result.read = { verdict: 'failed', reason };
    if (result.write.verdict === 'skipped') result.write = { verdict: 'failed', reason };
  }
  return result;
}

const startedAt = new Date().toISOString();
console.warn(`Config: ${existsSync(configPath) ? configPath : 'defaults (no app config found)'}`);
const results = [];
for (const provider of providers) {
  console.warn(`[live-smoke] ${provider.id}: probing and running...`);
  results.push(await smokeProvider(provider));
}

const gitVersionRes = await runGit(rootDir, ['--version']);
const report = {
  startedAt,
  finishedAt: new Date().toISOString(),
  environment: {
    platform: process.platform,
    node: process.version,
    git: gitVersionRes.exitCode === 0 ? gitVersionRes.stdout.trim() : 'unavailable',
  },
  timeoutSeconds,
  results,
};
const reportDir = join(rootDir, '.triad', 'live-smoke');
mkdirSync(reportDir, { recursive: true, mode: 0o700 });
const reportPath = join(reportDir, `report-${startedAt.replace(/[:.]/g, '-')}.json`);
writeFileSync(reportPath, JSON.stringify(report, null, 2), { flag: 'wx', mode: 0o600 });

for (const r of results) {
  const label = `${r.provider} (${r.model ?? 'default model'})`;
  console.warn(
    `${label.padEnd(34)} read=${r.read.verdict} write=${r.write.verdict}` +
      (r.read.reason ? `\n    read:  ${r.read.reason}` : '') +
      (r.write.reason && r.write.reason !== r.read.reason ? `\n    write: ${r.write.reason}` : ''),
  );
}
console.warn(`Report: ${reportPath}`);

// Keep failed repositories for inspection; remove passing ones.
for (const r of results) {
  if (r.repo && r.read.verdict === 'passed' && r.write.verdict === 'passed') {
    rmSync(r.repo, { recursive: true, force: true });
  }
}

const failed = results.some((r) => r.read.verdict === 'failed' || r.write.verdict === 'failed');
process.exit(failed ? 1 : 0);
