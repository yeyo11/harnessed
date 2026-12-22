/**
 * Read-only view of a repository. Workspace and stack detection read through this interface so they
 * work on a checkout, on a temporary worktree and on an in-memory tree in tests alike, and so that
 * none of them can follow a symbolic link out of the repository.
 */

import { lstatSync, readdirSync, readFileSync, type Stats } from 'node:fs';
import { basename, join } from 'node:path';
import { decodeText } from '../validate/context.js';

export type EntryKind = 'file' | 'dir' | 'symlink' | 'other';

export interface DirEntry {
  name: string;
  kind: EntryKind;
}

export interface RepoReader {
  /** The repository directory's own name, a fallback for the root's name. */
  readonly rootName: string | undefined;
  /**
   * The file as UTF-8 text, or `undefined` when it is absent, not a regular file, binary or too
   * large to be a manifest. Paths are forward-slash, relative to the root; `.` is the root.
   */
  readText(path: string): string | undefined;
  /** The entries of a directory, sorted by name, or `undefined` when it is not a real directory. */
  list(path: string): DirEntry[] | undefined;
  /** What the path is, without following a symbolic link; `undefined` when nothing is there. */
  kindOf(path: string): EntryKind | undefined;
}

/** No manifest, lockfile or config detection reads is anywhere near this size. */
const MAX_TEXT_BYTES = 2 * 1024 * 1024;

/**
 * A normal form for repository paths: `.` for the root, otherwise `a/b` with no leading `./`, no
 * trailing slash and no empty segment. A path that leaves the repository (`..`, absolute) is `undefined`.
 */
export function cleanPath(path: string): string | undefined {
  if (path.startsWith('/') || path.startsWith('\\') || /^[A-Za-z]:/.test(path)) return undefined;
  const segments: string[] = [];
  for (const part of path.replaceAll('\\', '/').split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') return undefined;
    segments.push(part);
  }
  return segments.length === 0 ? '.' : segments.join('/');
}

export function joinPath(base: string, child: string): string {
  if (base === '.' || base === '') return child;
  return `${base}/${child}`;
}

export function parentPath(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash === -1 ? '.' : path.slice(0, slash);
}

/** The path from `path` back to the root: `../..` for `apps/web`, `.` for the root. */
export function pathToRoot(path: string): string {
  if (path === '.') return '.';
  return path
    .split('/')
    .map(() => '..')
    .join('/');
}

function byName(a: DirEntry, b: DirEntry): number {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

/** A reader over files held in memory, for tests and for callers that already have the tree. */
export function memoryReader(
  files: Readonly<Record<string, string>>,
  rootName?: string,
): RepoReader {
  const fileMap = new Map<string, string>();
  const dirs = new Map<string, Set<string>>([['.', new Set()]]);
  for (const [raw, content] of Object.entries(files)) {
    const path = cleanPath(raw);
    if (path === undefined || path === '.') continue;
    fileMap.set(path, content);
    let child = path;
    for (;;) {
      const parent = parentPath(child);
      const entries = dirs.get(parent) ?? new Set<string>();
      entries.add(child);
      dirs.set(parent, entries);
      if (parent === '.') break;
      child = parent;
    }
  }
  const kindOf = (raw: string): EntryKind | undefined => {
    const path = cleanPath(raw);
    if (path === undefined) return undefined;
    if (fileMap.has(path)) return 'file';
    return dirs.has(path) ? 'dir' : undefined;
  };
  return {
    rootName,
    kindOf,
    readText(raw) {
      const path = cleanPath(raw);
      return path === undefined ? undefined : fileMap.get(path);
    },
    list(raw) {
      const path = cleanPath(raw);
      const children = path === undefined ? undefined : dirs.get(path);
      if (children === undefined) return undefined;
      const entries: DirEntry[] = [];
      for (const child of children) {
        const kind = kindOf(child);
        if (kind !== undefined)
          entries.push({ name: child.slice(child.lastIndexOf('/') + 1), kind });
      }
      return entries.sort(byName);
    },
  };
}

function kindOfStats(stats: Stats): EntryKind {
  if (stats.isSymbolicLink()) return 'symlink';
  if (stats.isDirectory()) return 'dir';
  return stats.isFile() ? 'file' : 'other';
}

/** A reader over a directory on disk. A symbolic link anywhere on a path makes the path not exist. */
export function fsReader(root: string): RepoReader {
  const absolute = (path: string): string =>
    join(root, ...path.split('/').filter((s) => s !== '.'));

  const kindOf = (raw: string): EntryKind | undefined => {
    const path = cleanPath(raw);
    if (path === undefined) return undefined;
    try {
      let kind = kindOfStats(lstatSync(root));
      let current = '.';
      for (const segment of path === '.' ? [] : path.split('/')) {
        // Every ancestor is checked, so `link/package.json` is not read through a link.
        if (kind !== 'dir') return undefined;
        current = joinPath(current, segment);
        kind = kindOfStats(lstatSync(absolute(current)));
      }
      return kind;
    } catch {
      return undefined;
    }
  };

  return {
    rootName: basename(root),
    kindOf,
    readText(raw) {
      const path = cleanPath(raw);
      if (path === undefined || kindOf(path) !== 'file') return undefined;
      try {
        const bytes = readFileSync(absolute(path));
        return bytes.length > MAX_TEXT_BYTES ? undefined : decodeText(bytes);
      } catch {
        return undefined;
      }
    },
    list(raw) {
      const path = cleanPath(raw);
      if (path === undefined || kindOf(path) !== 'dir') return undefined;
      try {
        return readdirSync(absolute(path), { withFileTypes: true })
          .map((entry): DirEntry => {
            if (entry.isSymbolicLink()) return { name: entry.name, kind: 'symlink' };
            if (entry.isDirectory()) return { name: entry.name, kind: 'dir' };
            return { name: entry.name, kind: entry.isFile() ? 'file' : 'other' };
          })
          .sort(byName);
      } catch {
        return undefined;
      }
    },
  };
}
