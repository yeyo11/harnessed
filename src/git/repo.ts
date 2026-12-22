/**
 * The git operations the engine makes on a person's repository: a temporary worktree at `HEAD`, one
 * commit on a new branch, and the diff stat. Nothing here writes into the person's checkout.
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DIFF_SAFETY, GitError, git, gitText } from './git.js';

/** The top of the repository holding `dir`, or `undefined` when it is not in one. */
export async function repositoryRoot(dir: string): Promise<string | undefined> {
  try {
    return await gitText(['rev-parse', '--show-toplevel'], { cwd: dir });
  } catch (error) {
    if (error instanceof GitError) return undefined;
    throw error;
  }
}

/** The full SHA of `HEAD`, or `undefined` in a repository with no commit yet. */
export async function headCommit(repo: string): Promise<string | undefined> {
  try {
    return await gitText(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { cwd: repo });
  } catch (error) {
    if (error instanceof GitError) return undefined;
    throw error;
  }
}

export async function branchExists(repo: string, branch: string): Promise<boolean> {
  const result = await git(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], {
    cwd: repo,
    okCodes: [1],
  });
  return result.code === 0;
}

/** `base`, or `base-2`, `base-3`… : the first branch name not taken yet. */
export async function freeBranchName(repo: string, base: string): Promise<string> {
  if (!(await branchExists(repo, base))) return base;
  for (let n = 2; ; n++) {
    const name = `${base}-${n}`;
    if (!(await branchExists(repo, name))) return name;
  }
}

export interface Worktree {
  repo: string;
  dir: string;
  commit: string;
}

/**
 * A detached worktree of `commit` in a new temporary directory. Detached, so a plan that is never
 * written leaves no branch behind; {@link commitWorktree} names the branch when it commits.
 */
export async function addWorktree(repo: string, commit: string): Promise<Worktree> {
  const dir = await mkdtemp(join(tmpdir(), 'harnessed-'));
  try {
    await git(['worktree', 'add', '--detach', '--quiet', dir, commit], { cwd: repo });
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
  return { repo, dir, commit };
}

export async function removeWorktree(worktree: Worktree): Promise<void> {
  try {
    await git(['worktree', 'remove', '--force', worktree.dir], { cwd: worktree.repo });
  } finally {
    await rm(worktree.dir, { recursive: true, force: true });
    await git(['worktree', 'prune'], { cwd: worktree.repo }).catch(() => undefined);
  }
}

export interface Committed {
  branch: string;
  commit: string;
  /** `git diff --stat` of the commit. */
  stat: string;
}

/**
 * Stages every change in the worktree, commits it as one commit on a new branch, and returns the
 * branch, the commit and its diff stat. Hooks do not run (`core.hooksPath` is nulled and
 * `--no-verify` is given), so the repository's code stays out of it.
 */
export async function commitWorktree(
  worktree: Worktree,
  branch: string,
  message: string,
): Promise<Committed> {
  const cwd = worktree.dir;
  await git(['switch', '--quiet', '--create', branch], { cwd });
  await git(['add', '--all'], { cwd });
  await git(['commit', '--quiet', '--no-verify', '--allow-empty', '--file', '-'], {
    cwd,
    input: message,
  });
  const commit = await gitText(['rev-parse', 'HEAD'], { cwd });
  const stat = await gitText(['diff', ...DIFF_SAFETY, '--stat', `${worktree.commit}`, commit], {
    cwd,
  });
  return { branch, commit, stat };
}

/** `git init` and one commit of everything in `dir`, for a project `new` just created. */
export async function initRepository(dir: string, message: string): Promise<string> {
  await git(['init', '--quiet'], { cwd: dir });
  await git(['add', '--all'], { cwd: dir });
  await git(['commit', '--quiet', '--no-verify', '--file', '-'], { cwd: dir, input: message });
  return gitText(['rev-parse', 'HEAD'], { cwd: dir });
}
