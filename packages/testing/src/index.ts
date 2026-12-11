import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runGit } from '@triad/git';

export async function createDisposableGitRepo(prefix = 'triad-e2e-'): Promise<{
  repoPath: string;
  baseSha: string;
}> {
  const repoPath = mkdtempSync(join(tmpdir(), prefix));
  await runGit(repoPath, ['init', '-b', 'main']);
  await runGit(repoPath, ['config', 'user.email', 'triad-e2e@example.local']);
  await runGit(repoPath, ['config', 'user.name', 'Triad E2E']);
  writeFileSync(join(repoPath, 'README.md'), '# Triad Fixture Repo\n', 'utf8');
  await runGit(repoPath, ['add', '.']);
  await runGit(repoPath, ['commit', '-m', 'Initial commit']);
  const head = await runGit(repoPath, ['rev-parse', 'HEAD']);
  return { repoPath, baseSha: head.stdout.trim() };
}

export async function waitForCondition(
  check: () => boolean,
  timeoutMs = 30_000,
  intervalMs = 40,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Condition not satisfied within ${timeoutMs}ms`);
}
