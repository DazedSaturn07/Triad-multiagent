import { spawn } from 'node:child_process';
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
] as const;
const GIT_PATH_OVERRIDES = new Set([
  'GIT_DIR',
  'GIT_COMMON_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
]);

export function runGit(
  cwd: string,
  args: readonly string[],
  timeoutMs = 30_000,
): Promise<GitCommandResult> {
  return new Promise((resolvePromise, reject) => {
    const command =
      args[0] === 'diff' ? ['diff', '--no-ext-diff', '--no-textconv', ...args.slice(1)] : args;
    // The selected project must determine the Git directory and index.
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !GIT_PATH_OVERRIDES.has(key.toUpperCase())),
    );
    env.GIT_TERMINAL_PROMPT = '0';
    env.GIT_ALLOW_PROTOCOL = '';
    const child = spawn('git', [...LOCAL_CONFIG, ...command], {
      cwd,
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
      env,
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let totalBytes = 0;
    const maxBytes = 4 * 1024 * 1024;
    let settled = false;

    const stop = (error: GitOperationError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void terminateProcessTree(child)
        .catch(() => undefined)
        .then(() => reject(error));
    };
    const timer = setTimeout(() => {
      stop(
        new GitOperationError('GIT_TIMEOUT', `git ${args[0] ?? ''} timed out after ${timeoutMs}ms`),
      );
    }, timeoutMs);

    const collect = (chunks: Buffer[], chunk: Buffer) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        stop(new GitOperationError('GIT_OUTPUT_LIMIT', 'Git exceeded its output limit.'));
        return;
      }
      chunks.push(chunk);
    };
    child.stdout.on('data', (chunk: Buffer) => collect(stdoutChunks, chunk));
    child.stderr.on('data', (chunk: Buffer) => collect(stderrChunks, chunk));

    child.on('error', (err) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        reject(new GitOperationError('GIT_SPAWN_ERROR', `Failed to execute git: ${err.message}`));
      }
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        resolvePromise({
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: Buffer.concat(stderrChunks).toString('utf8'),
          exitCode: code ?? 1,
        });
      }
    });
  });
}

export async function execGitOrThrow(
  cwd: string,
  args: readonly string[],
  code = 'GIT_COMMAND_FAILED',
  timeoutMs = 30_000,
): Promise<string> {
  const res = await runGit(cwd, args, timeoutMs);
  if (res.exitCode !== 0) {
    throw new GitOperationError(
      code,
      `git ${args.join(' ')} failed (${res.exitCode}): ${res.stderr.trim() || res.stdout.trim()}`,
      res.exitCode,
      res.stderr,
    );
  }
  return args.includes('-z') ? res.stdout : res.stdout.trim();
}
