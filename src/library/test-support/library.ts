import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { LibraryIndex, Revocation } from '../../format/types.js';
import {
  commitAll,
  demo,
  type HarnessSpec,
  newRepo,
  publish,
} from '../../ops/test-support/fixtures.js';
import { buildIndex, serializeIndex } from '../index.js';

/** Runs `fn` with git's commit dates set, so a version is published at a time the test chooses. */
export async function at<T>(date: string, fn: () => Promise<T>): Promise<T> {
  process.env.GIT_COMMITTER_DATE = date;
  process.env.GIT_AUTHOR_DATE = date;
  try {
    return await fn();
  } finally {
    delete process.env.GIT_COMMITTER_DATE;
    delete process.env.GIT_AUTHOR_DATE;
  }
}

/** The `acme/demo` harness at a version. */
export function acme(version: string, guide?: string): HarnessSpec {
  return { ...demo(version, guide), id: 'acme/demo' };
}

export async function emptyLibrary(): Promise<string> {
  return newRepo({ CODEOWNERS: '/harnesses/demo/ @acme-team\n' });
}

export async function release(library: string, spec: HarnessSpec, date: string): Promise<string> {
  return at(date, () => publish(library, [spec]));
}

/** Writes and commits the index, the way a library owner (or its CI) does. */
export async function writeIndex(
  library: string,
  options: {
    revoked?: Revocation[];
    namespace?: string;
    edit?: (index: LibraryIndex) => void;
  } = {},
): Promise<LibraryIndex> {
  const index = await buildIndex({
    dir: library,
    namespace: options.namespace ?? 'acme',
    name: 'Acme',
    revoked: options.revoked ?? [],
  });
  options.edit?.(index);
  await writeFile(join(library, 'index.json'), serializeIndex(index));
  await commitAll(library, 'index');
  return index;
}

/** A library with `acme/demo` 1.0.0 (long ago) and 1.1.0 (just before `now`), indexed. */
export async function twoVersions(): Promise<{
  library: string;
  now: Date;
  index: LibraryIndex;
}> {
  const library = await emptyLibrary();
  await release(library, acme('1.0.0'), '2026-06-01T00:00:00Z');
  await release(
    library,
    acme('1.1.0', 'line 1\nline 2 from 1.1.0\nline 3\nline 4\nline 5\n'),
    '2026-06-13T00:00:00Z',
  );
  const index = await writeIndex(library);
  return { library, now: new Date('2026-06-15T00:00:00Z'), index };
}
