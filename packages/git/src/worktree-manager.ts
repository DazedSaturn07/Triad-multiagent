import { existsSync, mkdirSync, realpathSync, readdirSync, rmSync } from 'node:fs';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { MergePreview, TestEvidence } from '@triad/contracts';
import { projectDataPath } from '@triad/core';
import { execGitOrThrow, GitOperationError, runGit } from './git-command.js';

export interface RepoInfo {
  readonly rootPath: string;
  readonly name: string;
  readonly defaultBranch: string;
  readonly headSha: string;
  readonly isClean: boolean;
  readonly dirtyFiles: string[];
}

export interface WorktreeInspection {
  readonly headSha: string;
  readonly hasNewCommit: boolean;
  readonly changedFiles: string[];
  readonly uncommittedFiles: string[];
  readonly diffStat: string;
  readonly diffPreview: string;
}

export interface IntegrationOutcome {
  readonly merged: boolean;
  readonly status: 'merged' | 'conflict' | 'test_failed' | 'aborted';
  readonly integrationShaBefore: string;
  readonly taskSha: string;
  readonly conflictFiles: string[];
  readonly testResult: TestEvidence | null;
  readonly integrationShaAfter: string | null;
  readonly message: string;
}

const SLUG_SAFE = /^[a-zA-Z0-9._-]+$/;

function sanitizeSlug(raw: string, label: string): string {
  const cleaned = raw
    .replace(/[^a-zA-Z0-9._-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  if (
    !cleaned ||
    cleaned === '.' ||
    cleaned === '..' ||
    cleaned.includes('..') ||
    !SLUG_SAFE.test(cleaned)
  ) {
    throw new GitOperationError(
      'INVALID_IDENTIFIER',
      `Invalid ${label} for git branch/path: ${raw}`,
    );
  }
  return cleaned.slice(0, 48);
}

async function readDiff(rootPath: string, baseSha: string, headSha: string) {
  const range = `${baseSha}..${headSha}`;
  const [names, stat, patch] = await Promise.all([
    execGitOrThrow(rootPath, ['diff', '--name-only', '--no-renames', '-z', range, '--']),
    execGitOrThrow(rootPath, ['diff', '--stat', range, '--']),
    execGitOrThrow(rootPath, ['diff', '--no-color', range, '--']),
  ]);
  return {
    changedFiles: names.split('\0').filter(Boolean),
    diffStat: stat,
    diffPreview: patch.length > 24_000 ? `${patch.slice(0, 24_000)}\n…[diff truncated]` : patch,
  };
}

export class GitWorktreeManager {
  private readonly mergeLocks = new Map<string, Promise<unknown>>();

  private serializeForRepo<T>(repoPath: string, fn: () => Promise<T>): Promise<T> {
    const path = resolve(repoPath);
    const key = process.platform === 'win32' ? path.toLowerCase() : path;
    const prev = this.mergeLocks.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const lock = next.catch(() => undefined);
    this.mergeLocks.set(key, lock);
    void lock.then(() => {
      if (this.mergeLocks.get(key) === lock) this.mergeLocks.delete(key);
    });
    return next;
  }

  async initializeRepository(inputPath: string): Promise<void> {
    if (!isAbsolute(inputPath))
      throw new GitOperationError('INVALID_PROJECT_PATH', 'Choose an absolute project folder.');
    const folder = realpathSync(inputPath);
    const existing = await runGit(folder, ['rev-parse', '--is-inside-work-tree']);
    if (existing.exitCode === 0 || readdirSync(folder).length > 0) {
      throw new GitOperationError(
        'PROJECT_FOLDER_NOT_EMPTY',
        'Choose an empty folder for a new repository, or open an existing repository.',
      );
    }
    await execGitOrThrow(folder, ['init', '-b', 'main']);
    await execGitOrThrow(folder, [
      '-c',
      'user.name=Triad',
      '-c',
      'user.email=triad@localhost',
      '-c',
      'commit.gpgSign=false',
      'commit',
      '--allow-empty',
      '-m',
      'Initialize project',
    ]);
  }

  private async repositoryRoot(inputPath: string): Promise<string> {
    const resolved = resolve(inputPath);
    if (!existsSync(resolved)) {
      throw new GitOperationError('REPO_NOT_FOUND', `Directory does not exist: ${resolved}`);
    }
    const check = await runGit(resolved, ['rev-parse', '--is-inside-work-tree', '--show-toplevel']);
    const match = /^true\r?\n([\s\S]+)\r?\n$/.exec(check.stdout);
    if (check.exitCode !== 0 || !match?.[1]) {
      throw new GitOperationError(
        'NOT_A_GIT_REPO',
        `Directory is not a Git repository: ${resolved}. Initialize with "git init" first.`,
      );
    }

    return realpathSync(match[1].replace(/\r$/, ''));
  }

  async inspectRepository(inputPath: string): Promise<RepoInfo> {
    const rootPath = await this.repositoryRoot(inputPath);
    const [headRes, branchRes, statusOut] = await Promise.all([
      runGit(rootPath, ['rev-parse', 'HEAD']),
      runGit(rootPath, ['symbolic-ref', '--short', 'HEAD']),
      execGitOrThrow(rootPath, ['status', '--porcelain', '--untracked-files=normal']),
    ]);
    if (headRes.exitCode !== 0) {
      throw new GitOperationError(
        'EMPTY_GIT_REPO',
        'Repository has no commits yet. Create an initial commit before starting a Triad mission.',
      );
    }
    const headSha = headRes.stdout.trim();

    const defaultBranch =
      branchRes.exitCode === 0 && branchRes.stdout.trim() ? branchRes.stdout.trim() : 'HEAD';

    const dirtyFiles = statusOut
      .split(/\r?\n/)
      .filter((l) => l.length > 0)
      .map((l) => l.slice(3).trim())
      .filter((f) => !f.startsWith('.triad/') && f !== '.triad');

    return {
      rootPath,
      name: basename(rootPath),
      defaultBranch,
      headSha,
      isClean: dirtyFiles.length === 0,
      dirtyFiles,
    };
  }

  async createWorktree(params: {
    repoPath: string;
    missionId: string;
    taskId: string;
    baseSha: string;
  }): Promise<{ branch: string; worktreePath: string; baseSha: string }> {
    const rootPath = await this.repositoryRoot(params.repoPath);
    const missionSlug = sanitizeSlug(params.missionId, 'missionId');
    const taskSlug = sanitizeSlug(params.taskId, 'taskId');
    const branch = `triad/${missionSlug}/${taskSlug}`;

    const triadWorktreesRoot = projectDataPath(rootPath, 'worktrees');
    mkdirSync(triadWorktreesRoot, { recursive: true });
    // Keep full task identity in the branch and the directory short for Git on Windows.
    const directory = createHash('sha256').update(branch).digest('hex').slice(0, 16);
    const targetWorktree = projectDataPath(rootPath, 'worktrees', directory);

    if (existsSync(targetWorktree)) {
      throw new GitOperationError(
        'WORKTREE_EXISTS',
        `Worktree already exists for task ${params.taskId}: ${targetWorktree}`,
      );
    }

    // Verify baseSha exists in repo
    const verifiedSha = await execGitOrThrow(
      rootPath,
      ['rev-parse', '--verify', `${params.baseSha}^{commit}`],
      'INVALID_BASE_SHA',
    );

    // Check if branch already exists (e.g. task retry) -> attach unique retry suffix or reuse cleanly
    const branchExists =
      (await runGit(rootPath, ['show-ref', '--verify', `refs/heads/${branch}`])).exitCode === 0;
    if (branchExists) {
      await execGitOrThrow(
        rootPath,
        ['worktree', 'add', targetWorktree, branch],
        'WORKTREE_CREATE_FAILED',
      );
    } else {
      await execGitOrThrow(
        rootPath,
        ['worktree', 'add', '-b', branch, targetWorktree, verifiedSha],
        'WORKTREE_CREATE_FAILED',
      );
    }

    return {
      branch,
      worktreePath: realpathSync(targetWorktree),
      baseSha: verifiedSha,
    };
  }

  async removeWorktree(params: {
    repoPath: string;
    worktreePath: string;
    allowDirty?: boolean;
  }): Promise<void> {
    const rootPath = await this.repositoryRoot(params.repoPath);
    const triadWorktreesRoot = projectDataPath(rootPath, 'worktrees');
    const target = relative(triadWorktreesRoot, resolve(triadWorktreesRoot, params.worktreePath));
    if (!target || isAbsolute(target) || target === '..' || target.startsWith('..' + sep)) {
      throw new GitOperationError('PATH_TRAVERSAL_BLOCKED', 'Choose a Triad-managed worktree.');
    }
    const safeTarget = projectDataPath(rootPath, 'worktrees', target);

    if (!existsSync(safeTarget)) {
      await runGit(rootPath, ['worktree', 'prune']);
      return;
    }

    if (!params.allowDirty) {
      const status = await runGit(safeTarget, ['status', '--porcelain']);
      if (status.exitCode === 0 && status.stdout.trim().length > 0) {
        throw new GitOperationError(
          'WORKTREE_DIRTY',
          `Refusing to remove worktree with uncommitted changes: ${safeTarget}`,
        );
      }
    }

    const args = params.allowDirty
      ? ['worktree', 'remove', '--force', safeTarget]
      : ['worktree', 'remove', safeTarget];
    await execGitOrThrow(rootPath, args, 'WORKTREE_REMOVE_FAILED');
    await runGit(rootPath, ['worktree', 'prune']);
  }

  /**
   * Commits every change in a task worktree on behalf of a worker that could not commit
   * (sandboxed CLIs and API models). Repository hooks and commit signing are disabled so no
   * repository script runs and no passphrase prompt can block the run. If any changed path
   * fails `isPathAllowed`, nothing is committed and the offending paths are returned.
   */
  async commitWorktreeChanges(params: {
    worktreePath: string;
    message: string;
    isPathAllowed?: (path: string) => boolean;
    maxFiles?: number;
  }): Promise<{ committed: boolean; headSha: string; files: string[]; rejectedFiles: string[] }> {
    const status = await execGitOrThrow(params.worktreePath, [
      'status',
      '--porcelain',
      '-z',
      '--untracked-files=all',
    ]);
    const files: string[] = [];
    const entries = status.split('\0');
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (!entry || entry.length < 4) continue;
      files.push(entry.slice(3));
      const xy = entry.slice(0, 2);
      if (xy.includes('R') || xy.includes('C')) {
        const previousPath = entries[++i];
        if (previousPath) files.push(previousPath);
      }
    }

    const headBefore = await execGitOrThrow(params.worktreePath, ['rev-parse', 'HEAD']);
    if (files.length === 0) {
      return { committed: false, headSha: headBefore, files, rejectedFiles: [] };
    }
    const rejectedFiles = params.isPathAllowed
      ? files.filter((f) => !params.isPathAllowed?.(f))
      : [];
    if (rejectedFiles.length > 0) {
      return { committed: false, headSha: headBefore, files, rejectedFiles };
    }
    const maxFiles = params.maxFiles ?? 1000;
    if (files.length > maxFiles) {
      throw new GitOperationError(
        'TOO_MANY_CHANGES',
        `The worker changed ${files.length} files, more than the ${maxFiles} allowed. Check for generated or dependency folders that should be ignored.`,
      );
    }

    const identity = await runGit(params.worktreePath, ['config', 'user.email']);
    const identityArgs =
      identity.exitCode === 0 && identity.stdout.trim()
        ? []
        : ['-c', 'user.name=Triad', '-c', 'user.email=triad@localhost'];
    await execGitOrThrow(params.worktreePath, ['add', '-A', '--', '.']);
    // Line-ending normalization can stage nothing even when files looked modified.
    const staged = await runGit(params.worktreePath, ['diff', '--cached', '--quiet']);
    if (staged.exitCode === 0) {
      return { committed: false, headSha: headBefore, files, rejectedFiles: [] };
    }
    await execGitOrThrow(params.worktreePath, [...identityArgs, 'commit', '-m', params.message]);
    const headSha = await execGitOrThrow(params.worktreePath, ['rev-parse', 'HEAD']);
    return { committed: headSha !== headBefore, headSha, files, rejectedFiles: [] };
  }

  async inspectWorktree(params: {
    worktreePath: string;
    baseSha: string;
  }): Promise<WorktreeInspection> {
    const headSha = await execGitOrThrow(params.worktreePath, ['rev-parse', 'HEAD']);
    const [ancestor, statusOut, changes] = await Promise.all([
      runGit(params.worktreePath, ['merge-base', '--is-ancestor', params.baseSha, headSha]),
      execGitOrThrow(params.worktreePath, ['status', '--porcelain']),
      readDiff(params.worktreePath, params.baseSha, headSha),
    ]);
    const uncommittedFiles = statusOut
      .split(/\r?\n/)
      .filter((line) => line.length > 0)
      .map((line) => line.slice(3).trim());

    return {
      headSha,
      hasNewCommit: headSha !== params.baseSha && ancestor.exitCode === 0,
      uncommittedFiles,
      ...changes,
    };
  }

  async previewMerge(params: {
    repoPath: string;
    taskId: string;
    taskBranch: string;
    baseSha: string;
    targetBranch: string;
  }): Promise<MergePreview> {
    const rootPath = await this.repositoryRoot(params.repoPath);
    const [targetHeadSha, headSha] = await Promise.all([
      execGitOrThrow(
        rootPath,
        ['rev-parse', '--verify', `refs/heads/${params.targetBranch}`],
        'TARGET_BRANCH_NOT_FOUND',
      ),
      execGitOrThrow(
        rootPath,
        ['rev-parse', '--verify', `refs/heads/${params.taskBranch}`],
        'TASK_BRANCH_NOT_FOUND',
      ),
    ]);

    // Git 2.38+ can check for conflicts without moving either branch.
    const [changes, mergeTree] = await Promise.all([
      readDiff(rootPath, params.baseSha, headSha),
      runGit(rootPath, ['merge-tree', '--write-tree', '--name-only', targetHeadSha, headSha]),
    ]);

    let hasConflicts = false;
    let conflictFiles: string[] = [];
    if (mergeTree.exitCode !== 0) {
      hasConflicts = true;
      const lines = mergeTree.stdout.split(/\r?\n/).map((l) => l.trim());
      // Output format: line 0 = tree OID, subsequent non-empty lines before blank line = conflicted paths
      conflictFiles = lines
        .slice(1)
        .filter((l) => l.length > 0 && !l.startsWith('CONFLICT') && !l.startsWith('Auto-merging'));
      if (conflictFiles.length === 0) {
        // Fallback parse CONFLICT (...) in <file>
        for (const l of lines) {
          const match = /Merge conflict in (.+)$/.exec(l);
          if (match?.[1]) conflictFiles.push(match[1].trim());
        }
      }
    }

    return {
      taskId: params.taskId,
      branch: params.taskBranch,
      baseSha: params.baseSha,
      headSha,
      targetBranch: params.targetBranch,
      targetHeadSha,
      ...changes,
      hasConflicts,
      conflictFiles: [...new Set(conflictFiles)],
      targetDrifted: targetHeadSha !== params.baseSha,
    };
  }

  /**
   * Serialized integration merge into targetBranch via temporary integration worktree.
   * Never uses `-X theirs`, `--force`, or silent auto-resolution.
   */
  async integrateTaskBranch(params: {
    repoPath: string;
    taskBranch: string;
    targetBranch: string;
    expectedTargetSha: string;
    expectedTaskSha?: string;
    runVerification?: (integrationWorktreePath: string) => Promise<TestEvidence>;
  }): Promise<IntegrationOutcome> {
    return this.serializeForRepo(params.repoPath, async () => {
      const repo = await this.inspectRepository(params.repoPath);
      if (!repo.isClean) {
        throw new GitOperationError(
          'REPO_DIRTY',
          `Cannot integrate into "${params.targetBranch}" while main working tree has uncommitted changes: ${repo.dirtyFiles.join(', ')}`,
        );
      }

      const currentTargetSha = await execGitOrThrow(
        repo.rootPath,
        ['rev-parse', '--verify', `refs/heads/${params.targetBranch}`],
        'TARGET_BRANCH_NOT_FOUND',
      );
      const taskSha = await execGitOrThrow(
        repo.rootPath,
        ['rev-parse', '--verify', `refs/heads/${params.taskBranch}`],
        'TASK_BRANCH_NOT_FOUND',
      );

      if (currentTargetSha !== params.expectedTargetSha) {
        return {
          merged: false,
          status: 'aborted',
          integrationShaBefore: currentTargetSha,
          taskSha,
          conflictFiles: [],
          testResult: null,
          integrationShaAfter: null,
          message: `Target branch "${params.targetBranch}" drifted (expected ${params.expectedTargetSha.slice(0, 8)}, found ${currentTargetSha.slice(0, 8)}). Refresh preview before approving merge.`,
        };
      }
      if (params.expectedTaskSha && taskSha !== params.expectedTaskSha) {
        throw new GitOperationError('TASK_HEAD_CHANGED', 'Task branch changed after review.');
      }

      const integrationId = randomUUID().slice(0, 8);
      const intBranch = `triad/integration/${integrationId}`;
      const intRoot = projectDataPath(repo.rootPath, 'integration');
      mkdirSync(intRoot, { recursive: true });
      const intWorktree = projectDataPath(repo.rootPath, 'integration', integrationId);

      await execGitOrThrow(
        repo.rootPath,
        ['worktree', 'add', '-b', intBranch, intWorktree, currentTargetSha],
        'INTEGRATION_WORKTREE_FAILED',
      );

      const cleanup = async () => {
        await runGit(repo.rootPath, ['worktree', 'remove', '--force', intWorktree]);
        await runGit(repo.rootPath, ['branch', '-D', intBranch]);
        await runGit(repo.rootPath, ['worktree', 'prune']);
        rmSync(projectDataPath(repo.rootPath, 'integration', integrationId), {
          recursive: true,
          force: true,
        });
      };

      try {
        const mergeRes = await runGit(intWorktree, ['merge', '--no-ff', '--no-edit', taskSha]);

        if (mergeRes.exitCode !== 0) {
          const conflictOut = await runGit(intWorktree, ['diff', '--name-only', '--diff-filter=U']);
          const conflictFiles = conflictOut.stdout
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean);
          await runGit(intWorktree, ['merge', '--abort']);
          return {
            merged: false,
            status: 'conflict',
            integrationShaBefore: currentTargetSha,
            taskSha,
            conflictFiles,
            testResult: null,
            integrationShaAfter: null,
            message: `Merge conflict detected in ${conflictFiles.length} file(s): ${conflictFiles.join(', ')}. Manual resolution required.`,
          };
        }

        const integratedSha = await execGitOrThrow(intWorktree, ['rev-parse', 'HEAD']);
        const checkStarted = Date.now();
        const diffCheck = await runGit(intWorktree, [
          'diff',
          '--check',
          currentTargetSha,
          integratedSha,
          '--',
        ]);
        let testResult: TestEvidence = {
          command: 'git diff --check',
          exitCode: diffCheck.exitCode,
          durationMs: Date.now() - checkStarted,
          summary:
            diffCheck.exitCode === 0
              ? 'Integrated diff passed Git checks.'
              : 'Integrated diff failed Git checks.',
        };
        if (testResult.exitCode === 0 && params.runVerification) {
          testResult = await params.runVerification(intWorktree);
        }
        if (testResult.exitCode !== 0) {
          return {
            merged: false,
            status: 'test_failed',
            integrationShaBefore: currentTargetSha,
            taskSha,
            conflictFiles: [],
            testResult,
            integrationShaAfter: null,
            message: `Integration verification failed (exit ${testResult.exitCode}): ${testResult.summary}`,
          };
        }
        const targetNow = await execGitOrThrow(repo.rootPath, [
          'rev-parse',
          '--verify',
          `refs/heads/${params.targetBranch}`,
        ]);
        if (targetNow !== currentTargetSha) {
          throw new GitOperationError(
            'TARGET_HEAD_CHANGED',
            'Target branch changed during verification. Refresh the preview.',
          );
        }
        if ((await execGitOrThrow(intWorktree, ['rev-parse', 'HEAD'])) !== integratedSha) {
          throw new GitOperationError(
            'VERIFICATION_CHANGED_HEAD',
            'Integration verification changed the candidate commit.',
          );
        }

        // Fast-forward target branch in main repo
        const currentBranchRes = await runGit(repo.rootPath, ['symbolic-ref', '--short', 'HEAD']);
        const checkedOutBranch =
          currentBranchRes.exitCode === 0 ? currentBranchRes.stdout.trim() : null;

        if (checkedOutBranch === params.targetBranch) {
          await execGitOrThrow(
            repo.rootPath,
            ['merge', '--ff-only', integratedSha],
            'TARGET_FF_FAILED',
          );
        } else {
          await execGitOrThrow(
            repo.rootPath,
            ['update-ref', `refs/heads/${params.targetBranch}`, integratedSha, currentTargetSha],
            'TARGET_REF_UPDATE_FAILED',
          );
        }

        return {
          merged: true,
          status: 'merged',
          integrationShaBefore: currentTargetSha,
          taskSha,
          conflictFiles: [],
          testResult,
          integrationShaAfter: integratedSha,
          message: `Integrated ${params.taskBranch} into ${params.targetBranch} (${integratedSha.slice(0, 8)}).`,
        };
      } finally {
        await cleanup();
      }
    });
  }
}
