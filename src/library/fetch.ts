/**
 * Fetching a library with the person's own git (docs/plan.md, section 8.3): their SSH keys and
 * credential helpers, never a credential of ours. The copy is a bare repository in the engine's
 * cache, so git's object store is the content-addressed cache (a commit once fetched needs no
 * network again) and nothing of the library is ever checked out or run.
 */

import { createHash } from 'node:crypto';
import { access, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { git } from '../git/git.js';
import { resolveCommit } from '../git/tree.js';
import { OperationError } from '../ops/types.js';
import { checkLibraryUrl, normalizeUrl } from './url.js';

/** The ref the library's default branch is fetched into. */
export const HEAD_REF = 'refs/harnessed/head';

const DEFAULT_TIMEOUT_MS = 120_000;

/** The bare repository that holds the library at `url`. */
export function cacheRepoPath(cacheDir: string, url: string): string {
  const key = createHash('sha256').update(normalizeUrl(url)).digest('hex').slice(0, 32);
  return join(cacheDir, 'libraries', `${key}.git`);
}

export async function hasCache(repo: string): Promise<boolean> {
  try {
    await access(join(repo, 'HEAD'));
    return true;
  } catch {
    return false;
  }
}

export interface FetchOptions {
  timeoutMs?: number;
}

/**
 * Brings the library's default branch and tags into the cache and returns the cache repository.
 * git never prompts (a missing credential is an error, not a hang), `ext::` is off and every
 * object is checked as it arrives.
 */
export async function fetchLibrary(
  cacheDir: string,
  url: string,
  options: FetchOptions = {},
): Promise<string> {
  const address = checkLibraryUrl(url);
  const repo = cacheRepoPath(cacheDir, address);
  await mkdir(join(cacheDir, 'libraries'), { recursive: true });
  if (!(await hasCache(repo))) {
    await git(['init', '--bare', '--quiet', repo], { cwd: join(cacheDir, 'libraries') });
  }
  // A person's own GIT_SSH_COMMAND stays; without one, ssh must not ask a question nobody sees.
  const env: Record<string, string> =
    process.env.GIT_SSH_COMMAND === undefined ? { GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' } : {};
  try {
    await git(
      [
        '-c',
        'protocol.ext.allow=never',
        '-c',
        'transfer.fsckObjects=true',
        'fetch',
        '--quiet',
        '--prune',
        '--no-tags',
        '--no-recurse-submodules',
        '--no-write-fetch-head',
        '--',
        address,
        `+HEAD:${HEAD_REF}`,
        '+refs/tags/*:refs/tags/*',
      ],
      { cwd: repo, env, timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS },
    );
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    throw new OperationError(
      `Could not fetch the library ${address}: ${why}\nCheck the address, and that your own git can reach it (an SSH key or a credential helper).`,
    );
  }
  if ((await resolveCommit(repo, HEAD_REF)) === undefined) {
    throw new OperationError(`The library ${address} has no commit on its default branch.`);
  }
  return repo;
}
