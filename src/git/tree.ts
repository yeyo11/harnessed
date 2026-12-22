/**
 * Reading files out of git objects: a harness directory at a pinned commit (its bytes, executable
 * bits and tree SHA), and the tags of a library. No checkout, so nothing of the library runs.
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HarnessSource, SourceFile } from '../format/types.js';
import { DIFF_SAFETY, GitError, git, gitText } from './git.js';

/** The full SHA of the commit `ref` names, or `undefined` when it names none. */
export async function resolveCommit(repo: string, ref: string): Promise<string | undefined> {
  try {
    return await gitText(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { cwd: repo });
  } catch (error) {
    if (error instanceof GitError) return undefined;
    throw error;
  }
}

/** The SHA of the tree at `path` in `commit`, or `undefined` when there is no directory there. */
export async function treeAt(
  repo: string,
  commit: string,
  path: string,
): Promise<string | undefined> {
  try {
    const sha = await gitText(['rev-parse', '--verify', '--quiet', `${commit}:${path}`], {
      cwd: repo,
    });
    const type = await gitText(['cat-file', '-t', sha], { cwd: repo });
    return type === 'tree' ? sha : undefined;
  } catch (error) {
    if (error instanceof GitError) return undefined;
    throw error;
  }
}

/** The names directly under `path` in `commit` (directories and files). */
export async function listDir(repo: string, commit: string, path: string): Promise<string[]> {
  const out = await git(['ls-tree', '-z', '--name-only', `${commit}:${path}`], {
    cwd: repo,
    okCodes: [128],
  });
  if (out.code !== 0) return [];
  return out.stdout
    .toString('utf8')
    .split('\0')
    .filter((name) => name !== '');
}

/** One file's bytes at a commit, or `undefined` when it does not exist. */
export async function readBlob(
  repo: string,
  commit: string,
  path: string,
): Promise<Uint8Array | undefined> {
  const out = await git(['cat-file', 'blob', `${commit}:${path}`], { cwd: repo, okCodes: [128] });
  return out.code === 0 ? new Uint8Array(out.stdout) : undefined;
}

interface TreeEntry {
  mode: string;
  type: string;
  sha: string;
  path: string;
}

async function lsTree(repo: string, tree: string): Promise<TreeEntry[]> {
  const out = await git(['ls-tree', '-r', '-z', '--full-tree', tree], { cwd: repo });
  const entries: TreeEntry[] = [];
  for (const record of out.stdout.toString('utf8').split('\0')) {
    if (record === '') continue;
    const tab = record.indexOf('\t');
    const [mode = '', type = '', sha = ''] = record.slice(0, tab).split(' ');
    entries.push({ mode, type, sha, path: record.slice(tab + 1) });
  }
  return entries;
}

/** Reads many blobs in one `git cat-file --batch`, keyed by SHA. */
async function readBlobs(repo: string, shas: readonly string[]): Promise<Map<string, Uint8Array>> {
  const unique = [...new Set(shas)];
  const blobs = new Map<string, Uint8Array>();
  if (unique.length === 0) return blobs;
  const out = (await git(['cat-file', '--batch'], { cwd: repo, input: `${unique.join('\n')}\n` }))
    .stdout;
  let at = 0;
  for (const sha of unique) {
    const newline = out.indexOf(0x0a, at);
    const header = out.subarray(at, newline).toString('utf8').split(' ');
    const size = Number(header[2]);
    if (header[0] !== sha || header[1] !== 'blob' || !Number.isInteger(size)) {
      throw new GitError(`could not read object ${sha} from ${repo}`, null, '');
    }
    blobs.set(sha, new Uint8Array(out.subarray(newline + 1, newline + 1 + size)));
    at = newline + 1 + size + 1;
  }
  return blobs;
}

/**
 * Every file under the tree `tree`, as a harness source: forward-slash paths relative to it, the
 * executable bit from the git mode, and symbolic links recorded (never followed), so validate can
 * refuse them as it does on disk. A submodule is refused here: it has no content to read.
 */
export async function readTree(repo: string, tree: string): Promise<HarnessSource> {
  const entries = await lsTree(repo, tree);
  const blobs = await readBlobs(
    repo,
    entries.filter((entry) => entry.type === 'blob' && entry.mode !== '120000').map((e) => e.sha),
  );
  const files = new Map<string, SourceFile>();
  for (const entry of entries) {
    if (entry.type !== 'blob') {
      throw new GitError(`${entry.path} is a submodule; a harness cannot hold one`, null, '');
    }
    if (entry.mode === '120000') {
      files.set(entry.path, { bytes: new Uint8Array(), executable: false, symlink: true });
      continue;
    }
    files.set(entry.path, {
      bytes: blobs.get(entry.sha) ?? new Uint8Array(),
      executable: entry.mode === '100755',
      symlink: false,
    });
  }
  return files;
}

/** Tag names matching a `git tag --list` pattern. */
export async function listTags(repo: string, pattern: string): Promise<string[]> {
  const out = await gitText(['tag', '--list', pattern], { cwd: repo });
  return out === '' ? [] : out.split('\n');
}

/**
 * A unified diff of one file, made by git from two temporary files and relabelled with the
 * repository path. `undefined` on a side means the file is absent there.
 */
export async function unifiedDiff(
  path: string,
  before: Uint8Array | undefined,
  after: Uint8Array | undefined,
): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'harnessed-diff-'));
  try {
    await writeFile(join(dir, 'a'), before ?? new Uint8Array());
    await writeFile(join(dir, 'b'), after ?? new Uint8Array());
    const out = await git(['diff', '--no-index', ...DIFF_SAFETY, '--', 'a', 'b'], {
      cwd: dir,
      okCodes: [1],
    });
    const lines = out.stdout.toString('utf8').split('\n');
    const body = lines.slice(lines.findIndex((line) => line.startsWith('---')) + 2);
    const from = before === undefined ? '/dev/null' : `a/${path}`;
    const to = after === undefined ? '/dev/null' : `b/${path}`;
    if (lines.some((line) => line.startsWith('Binary files'))) {
      return `Binary file ${path} differs\n`;
    }
    if (out.code === 0) return '';
    return [`--- ${from}`, `+++ ${to}`, ...body].join('\n');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
