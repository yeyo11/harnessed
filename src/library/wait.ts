/**
 * The 7-day wait and revocation (docs/plan.md, section 6.5). A version is offered only once
 * `waitDays` have passed since the merge time the library's CI recorded, and never when the index
 * revokes it; naming a version explicitly can still reach one that is waiting, never a revoked one.
 */

import type { IndexHarness, IndexVersion, LibraryIndex, Revocation } from '../format/types.js';

export const DEFAULT_WAIT_DAYS = 7;
const DAY_MS = 86_400_000;

export type VersionState = 'offered' | 'waiting' | 'revoked';

export interface VersionInfo {
  version: string;
  commit: string;
  tree: string;
  publishedAt: string;
  state: VersionState;
  /** When the version is (or was) first offered. */
  offeredAt: string;
  revocation?: Revocation;
  entry: IndexVersion;
}

/** The first instant a version published at `publishedAt` is offered. */
export function offeredAt(publishedAt: string, waitDays: number): Date {
  return new Date(Date.parse(publishedAt) + waitDays * DAY_MS);
}

/** The revocation that covers `version` of `id` (by version or by commit), if any. */
export function revocationFor(
  index: LibraryIndex,
  id: string,
  version: string,
  commit: string,
): Revocation | undefined {
  return index.revoked.find(
    (r) =>
      r.id === id &&
      (r.versions?.includes(version) === true || r.commits?.includes(commit) === true),
  );
}

/** Every version of a harness with its state at `now`. A publication date in the future waits. */
export function versionInfos(
  index: LibraryIndex,
  harness: IndexHarness,
  waitDays: number,
  now: Date,
): VersionInfo[] {
  return harness.versions.map((entry) => {
    const revocation = revocationFor(index, harness.id, entry.version, entry.commit);
    const ready = offeredAt(entry.publishedAt, waitDays);
    const state: VersionState =
      revocation !== undefined
        ? 'revoked'
        : ready.getTime() <= now.getTime()
          ? 'offered'
          : 'waiting';
    return {
      version: entry.version,
      commit: entry.commit,
      tree: entry.tree,
      publishedAt: entry.publishedAt,
      state,
      offeredAt: ready.toISOString(),
      ...(revocation === undefined ? {} : { revocation }),
      entry,
    };
  });
}

export function describeRevocation(revocation: Revocation): string {
  return revocation.advisory === undefined
    ? revocation.reason
    : `${revocation.reason} (${revocation.advisory})`;
}
