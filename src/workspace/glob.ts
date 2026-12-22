/**
 * Glob matching for workspace member patterns and `file` detectors: `*`, `?`, `[set]`, `{a,b}` and
 * `**`, the subset pnpm, npm, yarn, Cargo and the detectors actually use. Written here because the
 * standard library's `path.matchesGlob` and `fs.glob` are still experimental in Node 22, and a glob
 * package would be one more thing to audit for a few dozen lines.
 */

import { joinPath, type RepoReader } from './reader.js';

const MAX_ALTERNATIVES = 256;
const MAX_DEPTH = 16;
/** Directories a wildcard never enters: they hold other people's code, not the repository's. */
const NEVER_WALKED = new Set(['node_modules']);

export function hasGlobChars(text: string): boolean {
  return /[*?[{\\]/.test(text);
}

/** `a/{b,c}/d` becomes `a/b/d` and `a/c/d`; braces without a comma stay as they are. */
export function expandBraces(pattern: string): string[] {
  let depth = 0;
  let open = -1;
  const commas: number[] = [];
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '\\') {
      i++;
    } else if (c === '{') {
      if (depth === 0) {
        open = i;
        commas.length = 0;
      }
      depth++;
    } else if (c === ',' && depth === 1) {
      commas.push(i);
    } else if (c === '}' && depth > 0) {
      depth--;
      if (depth === 0 && commas.length > 0) {
        const head = pattern.slice(0, open);
        const tail = pattern.slice(i + 1);
        const bounds = [open, ...commas, i];
        const out: string[] = [];
        for (let k = 0; k < bounds.length - 1; k++) {
          const alternative = pattern.slice((bounds[k] ?? 0) + 1, bounds[k + 1]);
          for (const expanded of expandBraces(head + alternative + tail)) out.push(expanded);
          if (out.length > MAX_ALTERNATIVES) return out.slice(0, MAX_ALTERNATIVES);
        }
        return out;
      }
    }
  }
  return [pattern];
}

function escapeRegExp(c: string): string {
  return /[.*+?^${}()|[\]\\/]/.test(c) ? `\\${c}` : c;
}

/** One path segment's pattern as an anchored regular expression. */
function segmentRegExp(segment: string): RegExp {
  let out = '';
  for (let i = 0; i < segment.length; i++) {
    const c = segment[i] ?? '';
    if (c === '\\' && i + 1 < segment.length) {
      out += escapeRegExp(segment[++i] ?? '');
    } else if (c === '*') {
      out += '[^/]*';
    } else if (c === '?') {
      out += '[^/]';
    } else if (c === '[') {
      let j = i + 1;
      const negated = segment[j] === '!' || segment[j] === '^';
      if (negated) j++;
      const first = j;
      while (j < segment.length && (segment[j] !== ']' || j === first)) j++;
      if (j >= segment.length) {
        out += '\\[';
      } else {
        const body = segment.slice(first, j).replaceAll(/[\\\]^[]/g, (m) => `\\${m}`);
        out += `[${negated ? '^' : ''}${body}]`;
        i = j;
      }
    } else {
      out += escapeRegExp(c);
    }
  }
  return new RegExp(`^${out}$`);
}

function segmentsOf(pattern: string): string[] {
  return pattern.split('/').filter((s) => s !== '' && s !== '.');
}

function matchSegments(patterns: string[], pi: number, names: string[], ni: number): boolean {
  for (let p = pi, n = ni; ; p++, n++) {
    const pattern = patterns[p];
    if (pattern === undefined) return n === names.length;
    if (pattern === '**') {
      if (p === patterns.length - 1) return true;
      for (let k = n; k <= names.length; k++) {
        if (matchSegments(patterns, p + 1, names, k)) return true;
      }
      return false;
    }
    const name = names[n];
    if (name === undefined) return false;
    if (!(hasGlobChars(pattern) ? segmentRegExp(pattern).test(name) : pattern === name)) {
      return false;
    }
  }
}

/** Whether a whole repository-relative path matches a pattern (braces included). */
export function matchGlob(pattern: string, path: string): boolean {
  const names = path.split('/');
  return expandBraces(pattern).some((alternative) =>
    matchSegments(segmentsOf(alternative), 0, names, 0),
  );
}

/** Whether the path, or any directory above it, matches (Cargo's `exclude` is a path prefix). */
export function matchesGlobOrAncestor(pattern: string, path: string): boolean {
  const names = path.split('/');
  for (let n = 1; n <= names.length; n++) {
    if (matchGlob(pattern, names.slice(0, n).join('/'))) return true;
  }
  return false;
}

export type GlobKind = 'file' | 'dir' | 'any';

/**
 * The paths under `base` that match `pattern`, sorted. Symbolic links are never followed or
 * returned; a wildcard never matches a name starting with `.` unless the pattern's segment does, and
 * never enters `node_modules`.
 */
export function expandGlob(
  reader: RepoReader,
  base: string,
  pattern: string,
  kind: GlobKind = 'any',
): string[] {
  const found = new Set<string>();

  const walk = (dir: string, segments: string[], index: number, depth: number): void => {
    const segment = segments[index];
    if (segment === undefined) {
      const actual = reader.kindOf(dir);
      if ((actual === 'file' || actual === 'dir') && (kind === 'any' || kind === actual)) {
        found.add(dir);
      }
      return;
    }
    if (segment === '**') {
      walk(dir, segments, index + 1, depth);
      if (depth >= MAX_DEPTH) return;
      for (const entry of reader.list(dir) ?? []) {
        if (entry.kind !== 'dir' || entry.name.startsWith('.') || NEVER_WALKED.has(entry.name)) {
          continue;
        }
        walk(joinPath(dir, entry.name), segments, index, depth + 1);
      }
      return;
    }
    if (!hasGlobChars(segment)) {
      const child = joinPath(dir, segment);
      const actual = reader.kindOf(child);
      if (actual === undefined) return;
      if (index === segments.length - 1 || actual === 'dir')
        walk(child, segments, index + 1, depth);
      return;
    }
    const matcher = segmentRegExp(segment);
    for (const entry of reader.list(dir) ?? []) {
      if (!matcher.test(entry.name)) continue;
      if (entry.name.startsWith('.') && !segment.startsWith('.')) continue;
      if (NEVER_WALKED.has(entry.name)) continue;
      if (entry.kind !== 'dir' && entry.kind !== 'file') continue;
      if (index < segments.length - 1 && entry.kind !== 'dir') continue;
      walk(joinPath(dir, entry.name), segments, index + 1, depth);
    }
  };

  for (const alternative of expandBraces(pattern)) {
    const segments = segmentsOf(alternative);
    if (segments.length > 0) walk(base, segments, 0, 0);
  }
  return [...found].sort();
}
