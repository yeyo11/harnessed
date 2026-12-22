/**
 * Reading and writing the repository's files for an operation. A path that goes through a symbolic
 * link is refused both ways: a link committed to a repository could otherwise make the engine read
 * or write outside it.
 */

import { chmod, lstat, mkdir, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { bytesEqual } from '../merge/merge-file.js';
import type { FileChange, FileState } from '../modes/run.js';
import { OperationError } from './types.js';

function checkPath(path: string): void {
  const parts = path.split('/');
  if (
    path === '' ||
    path.startsWith('/') ||
    parts.some((part) => part === '' || part === '.' || part === '..') ||
    parts[0] === '.git'
  ) {
    throw new OperationError(
      `Refusing the path "${path}": it is not a plain path inside the repository.`,
    );
  }
}

async function kind(absolute: string): Promise<'file' | 'dir' | 'link' | 'other' | undefined> {
  try {
    const stat = await lstat(absolute);
    if (stat.isSymbolicLink()) return 'link';
    if (stat.isDirectory()) return 'dir';
    if (stat.isFile()) return 'file';
    return 'other';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** Refuses a path any of whose directories is a link or not a directory. */
async function checkParents(root: string, path: string): Promise<void> {
  const parts = path.split('/');
  for (let i = 1; i < parts.length; i++) {
    const at = parts.slice(0, i).join('/');
    const found = await kind(join(root, at));
    if (found === undefined) return;
    if (found !== 'dir') {
      throw new OperationError(
        `Refusing ${path}: ${at} is ${found === 'link' ? 'a symbolic link' : 'not a directory'}.`,
      );
    }
  }
}

/** Reads a repository file for the plans; `undefined` when absent. */
export function diskReader(root: string): (path: string) => Promise<FileState | undefined> {
  return async (path) => {
    checkPath(path);
    await checkParents(root, path);
    const absolute = join(root, path);
    const found = await kind(absolute);
    if (found === undefined) return undefined;
    if (found !== 'file') {
      throw new OperationError(
        `Refusing ${path}: it is ${found === 'link' ? 'a symbolic link' : 'not a regular file'}.`,
      );
    }
    const stat = await lstat(absolute);
    return {
      content: new Uint8Array(await readFile(absolute)),
      executable: (stat.mode & 0o111) !== 0,
    };
  };
}

/**
 * The repository as earlier plans of one operation leave it, so later applications see their
 * writes. Remembers what each path held first, to give the operation's net changes at the end.
 */
export class Overlay {
  private readonly originals = new Map<string, FileState | undefined>();
  private readonly current = new Map<string, FileState | undefined>();

  constructor(private readonly disk: (path: string) => Promise<FileState | undefined>) {}

  read = async (path: string): Promise<FileState | undefined> => {
    if (this.current.has(path)) return this.current.get(path);
    if (!this.originals.has(path)) this.originals.set(path, await this.disk(path));
    return this.originals.get(path);
  };

  async apply(changes: readonly FileChange[]): Promise<void> {
    for (const change of changes) {
      await this.read(change.path);
      this.current.set(change.path, change.after);
    }
  }

  /** The net change per path, sorted by path. */
  changes(): FileChange[] {
    const out: FileChange[] = [];
    for (const [path, after] of [...this.current].sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    )) {
      const before = this.originals.get(path);
      if (before === undefined && after === undefined) continue;
      if (
        before !== undefined &&
        after !== undefined &&
        before.executable === after.executable &&
        bytesEqual(before.content, after.content)
      ) {
        continue;
      }
      const change: FileChange = { path };
      if (before !== undefined) change.before = before;
      if (after !== undefined) change.after = after;
      out.push(change);
    }
    return out;
  }
}

async function pruneEmptyParents(root: string, path: string): Promise<void> {
  let dir = dirname(path);
  while (dir !== '.' && dir !== '') {
    try {
      await rmdir(join(root, dir));
    } catch {
      return;
    }
    dir = dirname(dir);
  }
}

/** Writes the changes into `root`, checking each path again right before it is written. */
export async function writeChanges(root: string, changes: readonly FileChange[]): Promise<void> {
  for (const change of changes) {
    checkPath(change.path);
    await checkParents(root, change.path);
    const absolute = join(root, change.path);
    const found = await kind(absolute);
    if (found !== undefined && found !== 'file') {
      throw new OperationError(`Refusing to write ${change.path}: it is not a regular file.`);
    }
    if (change.after === undefined) {
      await rm(absolute, { force: true });
      await pruneEmptyParents(root, change.path);
      continue;
    }
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, change.after.content);
    const mode = found === undefined ? 0o644 : (await lstat(absolute)).mode & 0o777;
    await chmod(absolute, change.after.executable ? mode | 0o111 : mode & ~0o111);
  }
}
