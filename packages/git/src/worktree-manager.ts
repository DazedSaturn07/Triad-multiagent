import { existsSync, mkdirSync, realpathSync, readdirSync, rmSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { GitShaSchema, type MergePreview, type TestEvidence } from '@triad/contracts';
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
const MAX_COMMIT_FILE_BYTES = 50 * 1024 * 1024;

function realpathNative(p: string): string {
  return typeof realpathSync.native === 'function' ? realpathSync.native(p) : realpathSync(p);
}

function assertValidSha(sha: string, code = 'INVALID_BASE_SHA'): string {
  const parsed = GitShaSchema.safeParse(sha);
  if (!parsed.success) {
    throw new GitOperationError(code, `Invalid Git commit SHA: ${sha}`);
  }
  return parsed.data;
}

function parsePorcelainZ(status: string): string[] {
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
  return files;
}

function sanitizeSlug(raw: string, label: string): string {
  const normalized = raw
    .replace(/[^a-zA-Z0-9._-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.-]+/, '');
  let end = normalized.length;
  while (end > 0 && (normalized[end - 1] === '.' || normalized[end - 1] === '-')) end--;
  const hasDoubleDot = normalized.slice(0, end).includes('..');
  // Truncation can expose a trailing dot or a reserved .lock suffix.
  end = Math.min(48, end);
  while (end > 0) {
    if (normalized[end - 1] === '.' || normalized[end - 1] === '-') end--;
    else if (end >= 5 && normalized.slice(end - 5, end).toLowerCase() === '.lock') end -= 5;
    else break;
  }
  const cleaned = normalized.slice(0, end);
  if (!cleaned || hasDoubleDot || !SLUG_SAFE.test(cleaned)) {
    throw new GitOperationError(
      'INVALID_IDENTIFIER',
      `Invalid ${label} for git branch/path: ${raw}`,
    );
  }
  return cleaned;
}

async function readDiff(rootPath: string, baseSha: string, headSha: string) {
  const validBase = assertValidSha(baseSha, 'INVALID_BASE_SHA');
  const validHead = assertValidSha(headSha, 'INVALID_HEAD_SHA');
  const range = `${validBase}..${validHead}`;
  const [names, stat, patchRes] = await Promise.all([
    execGitOrThrow(rootPath, ['diff', '--name-only', '--no-renames', '-z', range, '--']),
    execGitOrThrow(rootPath, ['diff', '--stat', range, '--']),
    runGit(rootPath, ['diff', '--no-color', range, '--'], {
      timeoutMs: 30_000,
      maxBytes: 2 * 1024 * 1024,
      truncateOnLimit: true,
    }),
  ]);
  const patch = patchRes.exitCode === 0 ? patchRes.stdout : '';
  return {
    changedFiles: names.split('\0').filter(Boolean),
    diffStat: stat,
    diffPreview:
      patch.length > 24_000 || patchRes.truncated
        ? `${patch.slice(0, 24_000)}\n…[diff truncated]`
        : patch,
  };
}

export class GitWorktreeManager {
  private readonly mergeLocks = new Map<string, Promise<unknown>>();

  private serializeForRepo<T>(repoPath: string, fn: () => Promise<T>): Promise<T> {
    const resolved = existsSync(repoPath) ? realpathNative(repoPath) : resolve(repoPath);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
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
    let folder: string;
    try {
      folder = realpathNative(inputPath);
      if (!statSync(folder).isDirectory()) {
        throw new GitOperationError('INVALID_PROJECT_PATH', 'Choose a folder, not a file.');
      }
    } catch (err) {
      if (err instanceof GitOperationError) throw err;
      throw new GitOperationError('INVALID_PROJECT_PATH', 'Project folder does not exist.');
    }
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

    return realpathNative(match[1].replace(/\r$/, ''));
  }

  async inspectRepository(inputPath: string): Promise<RepoInfo> {
    const rootPath = await this.repositoryRoot(inputPath);
    const [headRes, branchRes, statusOut] = await Promise.all([
      runGit(rootPath, ['rev-parse', 'HEAD']),
      runGit(rootPath, ['symbolic-ref', '--short', 'HEAD']),
      execGitOrThrow(rootPath, ['status', '--porcelain', '-z', '--untracked-files=normal']),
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

    const dirtyFiles = parsePorcelainZ(statusOut).filter(
      (f) => !f.startsWith('.triad/') && f !== '.triad',
    );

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
    const baseSha = assertValidSha(params.baseSha, 'INVALID_BASE_SHA');
    const missionSlug = sanitizeSlug(params.missionId, 'missionId');
    const taskSlug = sanitizeSlug(params.taskId, 'taskId');
    const rawSuffix = createHash('sha256')
      .update(`${params.missionId}\0${params.taskId}`)
      .digest('hex')
      .slice(0, 8);
    const branch = `triad/${missionSlug}/${taskSlug}-${rawSuffix}`;

    const triadWorktreesRoot = projectDataPath(rootPath, 'worktrees');
    mkdirSync(triadWorktreesRoot, { recursive: true });
    // Keep full task identity in the branch and the directory short for Git on Windows.
    const directory = createHash('sha256')
      .update(`${params.missionId}\0${params.taskId}`)
      .digest('hex')
      .slice(0, 16);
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
      ['rev-parse', '--verify', `${baseSha}^{commit}`],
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
      worktreePath: realpathNative(targetWorktree),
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
    const files = parsePorcelainZ(status);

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
    for (const rel of files) {
      const abs = join(params.worktreePath, rel);
      try {
        const st = statSync(abs);
        if (st.isFile() && st.size > MAX_COMMIT_FILE_BYTES) {
          throw new GitOperationError(
            'FILE_TOO_LARGE',
            `Changed file exceeds the 50 MB commit limit: ${rel}`,
          );
        }
      } catch (err) {
        if (err instanceof GitOperationError) throw err;
        // Deleted or non-existent path is fine
      }
    }

    const identity = await runGit(params.worktreePath, ['config', 'user.email']);
    const identityArgs =
      identity.exitCode === 0 && identity.stdout.trim()
        ? []
        : ['-c', 'user.name=Triad', '-c', 'user.email=triad@localhost'];
    await execGitOrThrow(params.worktreePath, ['add', '-A', '--', '.']);
    // Re-check staged paths after `git add` to close the TOCTOU window.
    if (params.isPathAllowed) {
      const stagedNames = await execGitOrThrow(params.worktreePath, [
        'diff',
        '--cached',
        '--name-only',
        '--no-renames',
        '-z',
      ]);
      const lateRejected = stagedNames.split('\0').filter((f) => f && !params.isPathAllowed?.(f));
      if (lateRejected.length > 0) {
        await runGit(params.worktreePath, ['reset', '--quiet']);
        return { committed: false, headSha: headBefore, files, rejectedFiles: lateRejected };
      }
    }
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
    const baseSha = assertValidSha(params.baseSha, 'INVALID_BASE_SHA');
    const headSha = await execGitOrThrow(params.worktreePath, ['rev-parse', 'HEAD']);
    const [ancestor, statusOut, changes] = await Promise.all([
      runGit(params.worktreePath, ['merge-base', '--is-ancestor', baseSha, headSha]),
      execGitOrThrow(params.worktreePath, ['status', '--porcelain', '-z']),
      readDiff(params.worktreePath, baseSha, headSha),
    ]);
    const uncommittedFiles = parsePorcelainZ(statusOut);

    return {
      headSha,
      hasNewCommit: headSha !== baseSha && ancestor.exitCode === 0,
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
    const baseSha = assertValidSha(params.baseSha, 'INVALID_BASE_SHA');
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
      readDiff(rootPath, baseSha, headSha),
      runGit(rootPath, ['merge-tree', '--write-tree', '--name-only', '-z', targetHeadSha, headSha]),
    ]);

    let hasConflicts = false;
    const conflictFiles: string[] = [];
    if (mergeTree.exitCode !== 0) {
      hasConflicts = true;
      const tokens = mergeTree.stdout.split('\0');
      // Format with -z: token 0 = tree OID, subsequent non-empty tokens until empty token = conflicted paths
      for (let i = 1; i < tokens.length; i += 1) {
        const token = tokens[i] ?? '';
        if (token.length === 0) break;
        conflictFiles.push(token);
      }
      if (conflictFiles.length === 0) {
        for (const token of tokens) {
          const match = /Merge conflict in (.+)$/.exec(token);
          if (match?.[1]) conflictFiles.push(match[1].trim());
        }
      }
    }

    return {
      taskId: params.taskId,
      branch: params.taskBranch,
      baseSha,
      headSha,
      targetBranch: params.targetBranch,
      targetHeadSha,
      ...changes,
      hasConflicts,
      conflictFiles: [...new Set(conflictFiles)],
      targetDrifted: targetHeadSha !== baseSha,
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
        try {
          await runGit(repo.rootPath, ['worktree', 'remove', '--force', intWorktree]);
          await runGit(repo.rootPath, ['branch', '-D', intBranch]);
          await runGit(repo.rootPath, ['worktree', 'prune']);
          rmSync(projectDataPath(repo.rootPath, 'integration', integrationId), {
            recursive: true,
            force: true,
            maxRetries: 3,
            retryDelay: 100,
          });
        } catch {
          // Never mask a committed merge or merge error with transient Windows cleanup locks.
        }
      };

      try {
        const identity = await runGit(intWorktree, ['config', 'user.email']);
        const identityArgs =
          identity.exitCode === 0 && identity.stdout.trim()
            ? []
            : ['-c', 'user.name=Triad', '-c', 'user.email=triad@localhost'];
        const mergeRes = await runGit(intWorktree, [
          ...identityArgs,
          'merge',
          '--no-ff',
          '--no-edit',
          taskSha,
        ]);

        if (mergeRes.exitCode !== 0) {
          const conflictOut = await runGit(intWorktree, [
            'diff',
            '--name-only',
            '--diff-filter=U',
            '-z',
          ]);
          const conflictFiles = conflictOut.stdout.split('\0').filter(Boolean);
          await runGit(intWorktree, ['merge', '--abort']);
          if (conflictFiles.length === 0) {
            const detail = (mergeRes.stderr.trim() || mergeRes.stdout.trim()).slice(0, 500);
            return {
              merged: false,
              status: 'aborted',
              integrationShaBefore: currentTargetSha,
              taskSha,
              conflictFiles: [],
              testResult: null,
              integrationShaAfter: null,
              message: `Git merge failed without unmerged conflict entries: ${detail || 'unknown error'}`,
            };
          }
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
