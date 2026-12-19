import { spawn } from 'node:child_process';
import { sanitizeStreamText } from '@triad/contracts';
import { terminateProcessTree } from '@triad/core';

export class GitOperationError extends Error {
  readonly code: string;
  readonly exitCode: number | null;
  readonly stderr: string;

  constructor(code: string, message: string, exitCode: number | null = null, stderr = '') {
    super(message);
    this.name = 'GitOperationError';
    this.code = code;
    this.exitCode = exitCode;
    this.stderr = stderr;
  }
}

export interface GitCommandResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly truncated?: boolean;
}

export interface RunGitOptions {
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  readonly truncateOnLimit?: boolean;
  readonly signal?: AbortSignal;
}

const LOCAL_CONFIG = [
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'commit.gpgSign=false',
  '-c',
  'credential.helper=',
  '-c',
  'submodule.recurse=false',
  '-c',
  'gc.auto=0',
  '-c',
  'maintenance.auto=false',
  '-c',
  'core.pager=',
  '-c',
  'core.editor=',
  '-c',
  'core.askPass=',
  '-c',
  'core.sshCommand=',
  '-c',
  'merge.tool=',
  '-c',
  'diff.external=',
] as const;

const DRIVER_KEY_PATTERN =
  '^(filter|merge|diff)\\..*\\.(clean|smudge|process|driver|textconv|command)$';
const COMMANDS_WITHOUT_DRIVER_SCAN = new Set(['config', 'rev-parse', 'symbolic-ref', 'show-ref']);

function buildHardenedGitEnv(): NodeJS.ProcessEnv {
  // Strip all inherited GIT_* overrides so ambient env cannot redirect repo/config/exec/ssh.
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.toUpperCase().startsWith('GIT_')) continue;
    env[key] = value;
  }
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_ALLOW_PROTOCOL = '';
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_ATTR_NOSYSTEM = '1';
  return env;
}

function findGitSubcommand(args: readonly string[]): { index: number; name: string | null } {
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i] ?? '';
    if (token === '-c' || token === '-C' || token === '--git-dir' || token === '--work-tree') {
      i += 1;
      continue;
    }
    if (token.startsWith('-')) continue;
    return { index: i, name: token };
  }
  return { index: -1, name: null };
}

function injectDiffSafetyFlags(args: readonly string[]): readonly string[] {
  const { index, name } = findGitSubcommand(args);
  if (name !== 'diff' || index < 0) return args;
  return [...args.slice(0, index + 1), '--no-ext-diff', '--no-textconv', ...args.slice(index + 1)];
}

function spawnGitRaw(
  cwd: string,
  fullArgs: readonly string[],
  env: NodeJS.ProcessEnv,
  options: RunGitOptions,
): Promise<GitCommandResult> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const maxBytes = options.maxBytes ?? 4 * 1024 * 1024;
  const truncateOnLimit = options.truncateOnLimit ?? false;

  return new Promise((resolvePromise, reject) => {
    if (options.signal?.aborted) {
      reject(new GitOperationError('GIT_ABORTED', 'Git command was cancelled.'));
      return;
    }

    let child;
    try {
      child = spawn('git', [...fullArgs], {
        cwd,
        shell: false,
        windowsHide: true,
        detached: process.platform !== 'win32',
        env,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      reject(new GitOperationError('GIT_SPAWN_ERROR', `Failed to execute git: ${msg}`));
      return;
    }

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let totalBytes = 0;
    let truncated = false;
    let settled = false;

    const onAbort = () => {
      stop(new GitOperationError('GIT_ABORTED', 'Git command was cancelled.'));
    };

    const cleanupSignal = () => {
      options.signal?.removeEventListener('abort', onAbort);
    };

    const stop = (error: GitOperationError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupSignal();
      void terminateProcessTree(child)
        .catch(() => undefined)
        .then(() => reject(error));
    };

    options.signal?.addEventListener('abort', onAbort, { once: true });

    const subcmd = findGitSubcommand(fullArgs).name ?? '';
    const timer = setTimeout(() => {
      stop(new GitOperationError('GIT_TIMEOUT', `git ${subcmd} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    const collect = (chunks: Buffer[], chunk: Buffer) => {
      if (settled) return;
      if (totalBytes + chunk.length > maxBytes) {
        if (truncateOnLimit) {
          const remaining = Math.max(0, maxBytes - totalBytes);
          if (remaining > 0) chunks.push(chunk.subarray(0, remaining));
          totalBytes = maxBytes;
          if (!truncated) {
            truncated = true;
            void terminateProcessTree(child).catch(() => undefined);
          }
          return;
        }
        stop(new GitOperationError('GIT_OUTPUT_LIMIT', 'Git exceeded its output limit.'));
        return;
      }
      totalBytes += chunk.length;
      chunks.push(chunk);
    };

    child.stdout.on('data', (chunk: Buffer) => collect(stdoutChunks, chunk));
    child.stderr.on('data', (chunk: Buffer) => collect(stderrChunks, chunk));

    child.on('error', (err) => {
      clearTimeout(timer);
      cleanupSignal();
      if (!settled) {
        settled = true;
        reject(new GitOperationError('GIT_SPAWN_ERROR', `Failed to execute git: ${err.message}`));
      }
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      cleanupSignal();
      if (!settled) {
        settled = true;
        resolvePromise({
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: Buffer.concat(stderrChunks).toString('utf8'),
          exitCode: truncated ? 0 : (code ?? 1),
          ...(truncated ? { truncated: true } : {}),
        });
      }
    });
  });
}

async function resolveDriverOverrides(
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<string[]> {
  try {
    const res = await spawnGitRaw(
      cwd,
      [
        ...LOCAL_CONFIG,
        'config',
        '--includes',
        '--name-only',
        '-z',
        '--get-regexp',
        DRIVER_KEY_PATTERN,
      ],
      env,
      { timeoutMs: 5_000, maxBytes: 256 * 1024, signal },
    );
    if (res.exitCode !== 0 || !res.stdout) return [];
    const overrides: string[] = [];
    for (const rawKey of res.stdout.split('\0')) {
      const key = rawKey.trim();
      if (
        !key ||
        !/^(?:filter|merge|diff)\..+\.(?:clean|smudge|process|driver|textconv|command)$/i.test(key)
      ) {
        continue;
      }
      overrides.push('-c', `${key}=`);
    }
    return overrides;
  } catch (err) {
    if (err instanceof GitOperationError && err.code === 'GIT_ABORTED') throw err;
    return [];
  }
}

export async function runGit(
  cwd: string,
  args: readonly string[],
  timeoutMsOrOptions: number | RunGitOptions = 30_000,
): Promise<GitCommandResult> {
  const options: RunGitOptions =
    typeof timeoutMsOrOptions === 'number' ? { timeoutMs: timeoutMsOrOptions } : timeoutMsOrOptions;
  const env = buildHardenedGitEnv();
  const command = injectDiffSafetyFlags(args);
  const subcmd = findGitSubcommand(command).name;
  const driverOverrides =
    subcmd && !COMMANDS_WITHOUT_DRIVER_SCAN.has(subcmd)
      ? await resolveDriverOverrides(cwd, env, options.signal)
      : [];
  return spawnGitRaw(cwd, [...LOCAL_CONFIG, ...driverOverrides, ...command], env, options);
}

export async function execGitOrThrow(
  cwd: string,
  args: readonly string[],
  code = 'GIT_COMMAND_FAILED',
  timeoutMsOrOptions: number | RunGitOptions = 30_000,
): Promise<string> {
  const res = await runGit(cwd, args, timeoutMsOrOptions);
  if (res.exitCode !== 0) {
    const detail = sanitizeStreamText(res.stderr.trim() || res.stdout.trim(), 2000);
    throw new GitOperationError(
      code,
      `git ${args.join(' ')} failed (${res.exitCode}): ${detail}`,
      res.exitCode,
      sanitizeStreamText(res.stderr, 4000),
    );
  }
  const preserveWhitespace =
    args.includes('-z') ||
    (findGitSubcommand(args).name === 'status' && args.includes('--porcelain'));
  return preserveWhitespace ? res.stdout : res.stdout.trim();
}
