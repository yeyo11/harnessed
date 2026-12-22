/**
 * Three-way merge of one file's content through `git merge-file` (docs/plan.md, section 4.1). It runs
 * no merge drivers and no repository code, and it reads no configuration: the three versions are
 * written to a fresh temporary directory outside any repository, with system and global git config
 * switched off, so the result depends on the bytes alone.
 */

import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface MergeLabels {
  current: string;
  base: string;
  next: string;
}

export interface MergeOptions {
  /** The git executable; `git` on the PATH by default. */
  git?: string;
  /** Names shown on the conflict markers. */
  labels?: Partial<MergeLabels>;
}

export interface MergeResult {
  /** True when every hunk merged on its own. */
  clean: boolean;
  /** The merged bytes; with conflict markers when not clean (the current bytes for binary files). */
  content: Uint8Array;
  /** Conflicting hunks (git truncates the count at 127). */
  conflicts: number;
  /** The files are binary, so no line merge was attempted. */
  binary: boolean;
}

export class MergeError extends Error {
  override readonly name = 'MergeError';
}

const DEFAULT_LABELS: MergeLabels = { current: 'yours', base: 'base', next: 'harness' };

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && Buffer.compare(a, b) === 0;
}

/** Git's own test: a NUL byte in the first 8000 bytes. */
export function isBinary(bytes: Uint8Array): boolean {
  return bytes.subarray(0, 8000).includes(0);
}

/**
 * Merges the changes from `base` to `next` into `current`. The trivial cases are decided here, so git
 * only runs when both sides changed the file differently.
 */
export async function mergeFile(
  base: Uint8Array,
  current: Uint8Array,
  next: Uint8Array,
  options: MergeOptions = {},
): Promise<MergeResult> {
  if (bytesEqual(current, next) || bytesEqual(base, next)) {
    return { clean: true, content: current, conflicts: 0, binary: false };
  }
  if (bytesEqual(base, current)) return { clean: true, content: next, conflicts: 0, binary: false };
  if (isBinary(base) || isBinary(current) || isBinary(next)) {
    return { clean: false, content: current, conflicts: 1, binary: true };
  }
  const labels = { ...DEFAULT_LABELS, ...options.labels };
  const dir = await mkdtemp(join(tmpdir(), 'harnessed-merge-'));
  try {
    await Promise.all([
      writeFile(join(dir, 'current'), current),
      writeFile(join(dir, 'base'), base),
      writeFile(join(dir, 'next'), next),
    ]);
    const { code, stdout, stderr } = await run(
      options.git ?? 'git',
      [
        'merge-file',
        '--stdout',
        '-L',
        labels.current,
        '-L',
        labels.base,
        '-L',
        labels.next,
        'current',
        'base',
        'next',
      ],
      dir,
    );
    // The exit code is the number of conflicts, or negative (255 once unsigned) on an error.
    if (code === null || code < 0 || code > 127) {
      throw new MergeError(
        `git merge-file failed${stderr.length > 0 ? `: ${stderr.toString('utf8').trim()}` : ''}.`,
      );
    }
    return { clean: code === 0, content: stdout, conflicts: code, binary: false };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Text convenience over {@link mergeFile}, for section blocks. */
export async function mergeText(
  base: string,
  current: string,
  next: string,
  options: MergeOptions = {},
): Promise<{ clean: boolean; text: string; conflicts: number }> {
  const encode = (text: string) => Buffer.from(text, 'utf8');
  const result = await mergeFile(encode(base), encode(current), encode(next), options);
  return {
    clean: result.clean,
    text: Buffer.from(result.content).toString('utf8'),
    conflicts: result.conflicts,
  };
}

function run(
  command: string,
  args: string[],
  cwd: string,
): Promise<{ code: number | null; stdout: Buffer; stderr: Buffer }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        PATH: process.env.PATH ?? '',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CEILING_DIRECTORIES: cwd,
        LC_ALL: 'C',
      },
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk));
    child.on('error', (error) =>
      reject(new MergeError(`could not run ${command} merge-file: ${error.message}`)),
    );
    child.on('close', (code) =>
      resolve({ code, stdout: Buffer.concat(out), stderr: Buffer.concat(err) }),
    );
  });
}
