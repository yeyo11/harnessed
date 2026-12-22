import type {
  FileEntry,
  HarnessManifest,
  HarnessSource,
  Intent,
  Part,
  PermissionsManifest,
} from '../format/types.js';
import type { Issues } from './issues.js';

export const PARTS: readonly Part[] = ['root', 'package'];

export interface Context {
  source: HarnessSource;
  manifest: HarnessManifest;
  permissions: PermissionsManifest;
  issues: Issues;
  /** The file decoded as UTF-8, or `undefined` when it is absent or binary. */
  text(path: string): string | undefined;
}

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * Text is valid UTF-8 with no NUL byte. A byte order mark is kept in the decoded text (ignoreBOM)
 * so that the hidden-text check sees U+FEFF.
 */
export function decodeText(bytes: Uint8Array): string | undefined {
  if (bytes.includes(0)) return undefined;
  try {
    return decoder.decode(bytes);
  } catch {
    return undefined;
  }
}

export function textReader(source: HarnessSource): (path: string) => string | undefined {
  const cache = new Map<string, string | undefined>();
  return (path) => {
    if (cache.has(path)) return cache.get(path);
    const file = source.get(path);
    const text = file === undefined || file.symlink ? undefined : decodeText(file.bytes);
    cache.set(path, text);
    return text;
  };
}

/** The parts the scope includes. */
export function partsInScope(manifest: HarnessManifest): Part[] {
  return manifest.scope === 'both' ? ['root', 'package'] : [manifest.scope];
}

export function fileEntries(manifest: HarnessManifest, part: Part): FileEntry[] {
  return manifest.files?.[part] ?? [];
}

export function intentOf(manifest: HarnessManifest, part: Part): Intent {
  return manifest.intent?.[part] ?? {};
}

/** Where a part's file lives in the harness directory. */
export function sourcePath(part: Part, path: string): string {
  return `files/${part}/${path}`;
}

export function lineCount(text: string): number {
  if (text === '') return 0;
  const lines = text.split('\n');
  return text.endsWith('\n') ? lines.length - 1 : lines.length;
}

/** 1-based line and column of a UTF-16 offset. */
export function positionOf(text: string, index: number): { line: number; column: number } {
  const before = text.slice(0, index);
  const lineStart = before.lastIndexOf('\n') + 1;
  return {
    line: before.split('\n').length,
    column: [...before.slice(lineStart)].length + 1,
  };
}
