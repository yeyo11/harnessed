/**
 * `harnessed.lock.json` (docs/plan.md, section 2). Written by the engine only; no timestamps and no
 * people in it. Paths are repository-relative with forward slashes.
 */

import type { Part } from '../format/types.js';
import type { Sha256 } from './hash.js';

export const LOCK_FILE = 'harnessed.lock.json';
export const LOCK_VERSION = 1;

export interface LockSource {
  library: string;
  path: string;
  /** Full 40-character commit SHA. */
  commit: string;
  /** Git tree SHA of the harness directory at that commit. */
  tree: string;
}

/** An `owned` file, or the base config of an `extends` claim. */
export interface LockFileRecord {
  path: string;
  mode: 'owned' | 'extends';
  base: Sha256;
  executable?: true;
  /** `extends` only: the team's config that extends the base. */
  stub?: string;
  /** `extends` only: the entry the engine added to the stub's `extends`, removed with the harness. */
  link?: string;
}

export interface LockSectionRecord {
  file: string;
  /** `<harness>#<section>`, as in the markers. */
  id: string;
  base: Sha256;
  /** The application created the file, so removing the last block may delete it. */
  created?: true;
}

export interface LockKeyRecord {
  file: string;
  /** JSON Pointer of the owned value. */
  pointer: string;
  /** Hash of the canonical JSON of the value; for arrays, of the owned entries. */
  base: Sha256;
  /**
   * The shallowest container the application created for this key ('' is the file itself). Remove
   * prunes containers left empty up to it, never above.
   */
  created?: string;
  /**
   * Array values: hashes of owned entries the team already had when they were applied. They are the
   * team's too, so remove leaves them.
   */
  shared?: Sha256[];
}

export interface LockSeedRecord {
  path: string;
  /** Hash of what was written; `remove --seeds` deletes a seed still equal to it. */
  written: Sha256;
}

export interface LockExecRecord {
  id: string;
  hash: Sha256;
}

/**
 * A claim the application does not hold: the person kept their own content at apply (`skipped`), or
 * a later harness overrides it (`overridden`, `by` names it). The claim id is the one of
 * `claimId` in src/modes/claims.ts.
 */
export interface LockDroppedRecord {
  claim: string;
  reason: 'skipped' | 'overridden';
  by?: string;
}

export type ParamValue = string | boolean | number;

export interface LockApplication {
  harness: string;
  version: string;
  part: Part;
  /** Repository-relative path of the target ('.' for the root). */
  target: string;
  source: LockSource;
  params: Record<string, ParamValue>;
  adapters: Record<string, string>;
  files: LockFileRecord[];
  sections: LockSectionRecord[];
  keys: LockKeyRecord[];
  seeds: LockSeedRecord[];
  exec: LockExecRecord[];
  dropped?: LockDroppedRecord[];
  /**
   * Executable items the person declined, with the hash of the content they declined: what they
   * left out (and what only existed for it) is not written and not held, the base rendered again
   * leaves it out the same way, and an update asks again only when its content changes.
   */
  declined?: LockDeclinedRecord[];
}

export interface LockDeclinedRecord {
  id: string;
  hash: Sha256;
  /**
   * The declined hook this item (its script) was left out with. It follows that hook: left out
   * while the hook stays declined, asked again with it.
   */
  onlyFor?: string;
}

export interface LockRoot {
  harness: string;
  /** The package targets whose applications share this harness's root part. */
  for: string[];
}

export interface Lockfile {
  lockVersion: typeof LOCK_VERSION;
  renderer: number;
  applications: LockApplication[];
  roots: LockRoot[];
}

/** The claim records of one application: what src/modes computes for the lock. */
export type ClaimRecords = Pick<
  LockApplication,
  'files' | 'sections' | 'keys' | 'seeds' | 'dropped'
>;
