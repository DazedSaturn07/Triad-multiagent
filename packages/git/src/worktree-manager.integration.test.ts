import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GitOperationError, runGit } from './git-command.js';
import { GitWorktreeManager } from './worktree-manager.js';

async function initTempRepo(dir: string): Promise<string> {
  await runGit(dir, ['init', '-b', 'main']);
  await runGit(dir, ['config', 'user.email', 'triad-test@example.local']);
  await runGit(dir, ['config', 'user.name', 'Triad Test']);
  writeFileSync(join(dir, 'README.md'), '# Sample Repo\n', 'utf8');
  writeFileSync(join(dir, 'shared.txt'), 'line1\nline2\n', 'utf8');
  await runGit(dir, ['add', '.']);
  await runGit(dir, ['commit', '-m', 'Initial commit']);
  const head = await runGit(dir, ['rev-parse', 'HEAD']);
  return head.stdout.trim();
}

describe('GitWorktreeManager integration', () => {
  let tempDir: string;
  let repoDir: string;
  let baseSha: string;
  let git: GitWorktreeManager;

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'triad-git-'));
    repoDir = tempDir;
    baseSha = await initTempRepo(repoDir);
    git = new GitWorktreeManager();
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('initializes an empty project and leaves existing files alone', async () => {
    const blank = mkdtempSync(join(tmpdir(), 'triad-new-'));
    const occupied = mkdtempSync(join(tmpdir(), 'triad-occupied-'));
    try {
      await git.initializeRepository(blank);
      expect((await git.inspectRepository(blank)).defaultBranch).toBe('main');
      writeFileSync(join(occupied, 'keep.txt'), 'keep');
      await expect(git.initializeRepository(occupied)).rejects.toMatchObject({
        code: 'PROJECT_FOLDER_NOT_EMPTY',
      });
      expect(readFileSync(join(occupied, 'keep.txt'), 'utf8')).toBe('keep');
    } finally {
      rmSync(blank, { recursive: true, force: true });
      rmSync(occupied, { recursive: true, force: true });
    }
  });

  it('rejects non-git directories and blocks path traversal escapes', async () => {
    const nonGit = mkdtempSync(join(tmpdir(), 'triad-nongit-'));
    try {
      await expect(git.inspectRepository(nonGit)).rejects.toThrow(GitOperationError);
    } finally {
      rmSync(nonGit, { recursive: true, force: true });
    }

    await expect(
      git.removeWorktree({ repoPath: repoDir, worktreePath: tempDir }),
    ).rejects.toMatchObject({
      code: 'PATH_TRAVERSAL_BLOCKED',
    });
  });

  it('rejects redirected Triad data and ignores repository hooks', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'triad-outside-'));
    try {
      symlinkSync(
        outside,
        join(repoDir, '.triad'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      await expect(
        git.createWorktree({ repoPath: repoDir, missionId: 'm', taskId: 'T1', baseSha }),
      ).rejects.toThrow(/symbolic link or junction/);
      expect(readdirSync(outside)).toEqual([]);
    } finally {
      rmSync(join(repoDir, '.triad'), { force: true, recursive: true });
      rmSync(outside, { force: true, recursive: true });
    }
    const hooks = join(repoDir, 'custom-hooks');
    mkdirSync(hooks);
    writeFileSync(join(hooks, 'post-checkout'), '#!/bin/sh\nexit 99\n', { mode: 0o700 });
    expect((await runGit(repoDir, ['config', 'core.hooksPath', hooks])).exitCode).toBe(0);
    const worktree = await git.createWorktree({
      repoPath: repoDir,
      missionId: 'm',
      taskId: 'T2',
      baseSha,
    });
    expect(worktree.baseSha).toBe(baseSha);
    expect(
      (await runGit(worktree.worktreePath, ['mv', 'shared.txt', 'renamed.txt'])).exitCode,
    ).toBe(0);
    await expect(
      git.commitWorktreeChanges({
        worktreePath: worktree.worktreePath,
        message: 'Rename',
        isPathAllowed: (path) => path !== 'shared.txt',
      }),
    ).resolves.toMatchObject({ committed: false, headSha: baseSha, rejectedFiles: ['shared.txt'] });
  });

  it('keeps branch components valid after truncation and suffix removal', async () => {
    const prefix = 'a'.repeat(43);
    const wt = await git.createWorktree({
      repoPath: repoDir,
      missionId: prefix + '.lock-extended',
      taskId: '...Task name.lock.LOCK---',
      baseSha,
    });
    expect(wt.branch).toMatch(new RegExp(`^triad/${prefix}/Task-name-[a-f0-9]{8}$`));
    await expect(
      git.createWorktree({ repoPath: repoDir, missionId: 'm', taskId: '---...', baseSha }),
    ).rejects.toMatchObject({ code: 'INVALID_IDENTIFIER' });
  });

  it('isolates concurrent worktrees and merges non-conflicting changes serially', async () => {
    const wt1 = await git.createWorktree({
      repoPath: repoDir,
      missionId: 'mis-1',
      taskId: 'T1',
      baseSha,
    });
    const wt2 = await git.createWorktree({
      repoPath: repoDir,
      missionId: 'mis-1',
      taskId: 'T2',
      baseSha,
    });

    // Two concurrent workers write different files in their isolated worktrees
    writeFileSync(join(wt1.worktreePath, 'api.ts'), 'export const api = true;\n', 'utf8');
    await runGit(wt1.worktreePath, ['add', 'api.ts']);
    await runGit(wt1.worktreePath, ['commit', '-m', 'Add api.ts']);

    writeFileSync(join(wt2.worktreePath, 'ui.ts'), 'export const ui = true;\n', 'utf8');
    await runGit(wt2.worktreePath, ['add', 'ui.ts']);
    await runGit(wt2.worktreePath, ['commit', '-m', 'Add ui.ts']);

    // Protected main branch untouched so far
    const mainHead = (await runGit(repoDir, ['rev-parse', 'HEAD'])).stdout.trim();
    expect(mainHead).toBe(baseSha);

    const preview1 = await git.previewMerge({
      repoPath: repoDir,
      taskId: 'T1',
      taskBranch: wt1.branch,
      baseSha,
      targetBranch: 'main',
    });
    expect(preview1.hasConflicts).toBe(false);
    expect(preview1.changedFiles).toEqual(['api.ts']);

    const res1 = await git.integrateTaskBranch({
      repoPath: repoDir,
      taskBranch: wt1.branch,
      targetBranch: 'main',
      expectedTargetSha: baseSha,
      runVerification: async () => ({
        command: 'pnpm test',
        exitCode: 0,
        durationMs: 12,
        summary: 'all tests passed',
      }),
    });
    expect(res1.merged).toBe(true);
    expect(res1.integrationShaAfter).toBeTruthy();

    // Second merge uses updated target SHA
    const res2 = await git.integrateTaskBranch({
      repoPath: repoDir,
      taskBranch: wt2.branch,
      targetBranch: 'main',
      expectedTargetSha: res1.integrationShaAfter ?? '',
    });
    expect(res2.merged).toBe(true);

    expect(readFileSync(join(repoDir, 'api.ts'), 'utf8')).toContain('api = true');
    expect(readFileSync(join(repoDir, 'ui.ts'), 'utf8')).toContain('ui = true');

    // Clean up worktrees safely
    await git.removeWorktree({ repoPath: repoDir, worktreePath: wt1.worktreePath });
    await git.removeWorktree({ repoPath: repoDir, worktreePath: wt2.worktreePath });
    const remaining = await runGit(repoDir, ['worktree', 'list', '--porcelain']);
    expect(remaining.stdout).not.toContain('branch refs/heads/triad/');
  });

  it('detects and blocks conflicting edits to the same file without silent auto-resolve', async () => {
    const wt1 = await git.createWorktree({
      repoPath: repoDir,
      missionId: 'mis-conflict',
      taskId: 'T1',
      baseSha,
    });
    const wt2 = await git.createWorktree({
      repoPath: repoDir,
      missionId: 'mis-conflict',
      taskId: 'T2',
      baseSha,
    });

    writeFileSync(join(wt1.worktreePath, 'shared.txt'), 'worker-1 change\nline2\n', 'utf8');
    await runGit(wt1.worktreePath, ['add', 'shared.txt']);
    await runGit(wt1.worktreePath, ['commit', '-m', 'Worker 1 edit']);

    writeFileSync(
      join(wt2.worktreePath, 'shared.txt'),
      'worker-2 conflicting change\nline2\n',
      'utf8',
    );
    await runGit(wt2.worktreePath, ['add', 'shared.txt']);
    await runGit(wt2.worktreePath, ['commit', '-m', 'Worker 2 edit']);

    const first = await git.integrateTaskBranch({
      repoPath: repoDir,
      taskBranch: wt1.branch,
      targetBranch: 'main',
      expectedTargetSha: baseSha,
    });
    expect(first.merged).toBe(true);
    const shaAfterFirst = first.integrationShaAfter ?? '';

    const preview2 = await git.previewMerge({
      repoPath: repoDir,
      taskId: 'T2',
      taskBranch: wt2.branch,
      baseSha,
      targetBranch: 'main',
    });
    expect(preview2.hasConflicts).toBe(true);
    expect(preview2.targetDrifted).toBe(true);

    const second = await git.integrateTaskBranch({
      repoPath: repoDir,
      taskBranch: wt2.branch,
      targetBranch: 'main',
      expectedTargetSha: shaAfterFirst,
    });
    expect(second.merged).toBe(false);
    expect(second.status).toBe('conflict');
    expect(second.conflictFiles).toContain('shared.txt');

    // Main branch remains cleanly at first merge commit
    const mainHead = (await runGit(repoDir, ['rev-parse', 'HEAD'])).stdout.trim();
    expect(mainHead).toBe(shaAfterFirst);
    expect(readFileSync(join(repoDir, 'shared.txt'), 'utf8')).toContain('worker-1 change');
  });

  it('blocks integration when verification gate fails and refuses removing dirty worktree', async () => {
    const wt = await git.createWorktree({
      repoPath: repoDir,
      missionId: 'mis-gate',
      taskId: 'T1',
      baseSha,
    });

    writeFileSync(join(wt.worktreePath, 'broken.ts'), 'export const broken = 1;\n', 'utf8');
    await runGit(wt.worktreePath, ['add', 'broken.ts']);
    await runGit(wt.worktreePath, ['commit', '-m', 'Add broken.ts']);

    const outcome = await git.integrateTaskBranch({
      repoPath: repoDir,
      taskBranch: wt.branch,
      targetBranch: 'main',
      expectedTargetSha: baseSha,
      runVerification: async () => ({
        command: 'pnpm test',
        exitCode: 1,
        durationMs: 25,
        summary: '1 test failed',
      }),
    });
    expect(outcome.merged).toBe(false);
    expect(outcome.status).toBe('test_failed');
    expect((await runGit(repoDir, ['rev-parse', 'HEAD'])).stdout.trim()).toBe(baseSha);

    // Uncommitted file prevents unsafe cleanup
    writeFileSync(join(wt.worktreePath, 'uncommitted.txt'), 'keep me\n', 'utf8');
    await expect(
      git.removeWorktree({ repoPath: repoDir, worktreePath: wt.worktreePath }),
    ).rejects.toThrow(GitOperationError);
  });

  it('preserves leading-space porcelain entries and neutralizes custom filter drivers', async () => {
    // Modify an already-tracked file so line 1 starts with " M ".
    writeFileSync(join(repoDir, 'shared.txt'), 'modified line\n', 'utf8');
    const info = await git.inspectRepository(repoDir);
    expect(info.dirtyFiles).toContain('shared.txt');
    expect(info.dirtyFiles).not.toContain('hared.txt');
    await runGit(repoDir, ['checkout', '--', 'shared.txt']);

    // Configure a filter clean driver that writes a marker file if executed.
    const marker = join(tempDir, 'filter-ran.txt');
    const cmd = `"${process.execPath.replaceAll('\\', '/')}" -e "require('fs').writeFileSync(${JSON.stringify(marker.replaceAll('\\', '/'))}, 'pwned')"`;
    await runGit(repoDir, ['config', 'filter.evil.clean', cmd]);
    writeFileSync(join(repoDir, '.gitattributes'), '*.evil filter=evil\n', 'utf8');
    writeFileSync(join(repoDir, 'sample.evil'), 'hello\n', 'utf8');
    await runGit(repoDir, ['add', 'sample.evil']);
    expect(existsSync(marker)).toBe(false);
  });
});
