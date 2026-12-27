import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { execGitOrThrow, runGit } from './git-command.js';

let root: string;
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'triad-git-command-'));
  await execGitOrThrow(root, ['init', '-b', 'main']);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

it('prevents inherited Git settings from redirecting the command and preserves porcelain spacing', async () => {
  vi.stubEnv('GIT_DIR', join(root, 'absent'));
  vi.stubEnv('GIT_WORK_TREE', join(root, 'other'));
  writeFileSync(join(root, 'notes.txt'), 'first\n');
  await execGitOrThrow(root, ['add', 'notes.txt']);
  await execGitOrThrow(root, [
    '-c',
    'user.name=Tester',
    '-c',
    'user.email=test@example.local',
    'commit',
    '-m',
    'initial',
  ]);
  writeFileSync(join(root, 'notes.txt'), 'second\n');
  expect(await execGitOrThrow(root, ['status', '--porcelain', '-z'])).toBe(' M notes.txt\0');
  expect(await execGitOrThrow(root, ['-C', root, 'diff', '--', 'notes.txt'])).toContain('+second');
}, 20000);

it('distinguishes bounded previews from command output that must be complete', async () => {
  await execGitOrThrow(root, ['config', 'triad.example', 'abcdefghij']);
  const args = ['config', '--get', 'triad.example'];
  await expect(runGit(root, args, { maxBytes: 4 })).rejects.toMatchObject({
    code: 'GIT_OUTPUT_LIMIT',
  });
  expect(await runGit(root, args, { maxBytes: 4, truncateOnLimit: true })).toMatchObject({
    stdout: 'abcd',
    truncated: true,
  });
}, 20000);

it('honors pre-cancellation during driver inspection and reports a missing working directory', async () => {
  const signal = AbortSignal.abort();
  await expect(runGit(root, ['status'], { signal })).rejects.toMatchObject({ code: 'GIT_ABORTED' });
  await expect(runGit(join(root, 'missing'), ['rev-parse', 'HEAD'])).rejects.toMatchObject({
    code: 'GIT_SPAWN_ERROR',
  });
  await expect(
    execGitOrThrow(root, ['rev-parse', '--verify', 'refs/heads/absent'], 'MISSING_REF'),
  ).rejects.toMatchObject({ code: 'MISSING_REF', exitCode: expect.any(Number) });
});
