/**
 * Planning one application: apply, update or remove its claims by the rules of their modes
 * (docs/plan.md, sections 1.2 and 4). Pure apart from reading files: nothing is written here. The
 * plan says what to write, and it is atomic: with any conflict, or a base that does not match the
 * lock, it has nothing to write and no lock records, so the caller cannot advance half of it.
 */

import type { Sha256 } from '../lock/hash.js';
import type { ClaimRecords, LockKeyRecord, LockSectionRecord } from '../lock/types.js';
import type { MergeOptions } from '../merge/merge-file.js';
import { baseHash, type Claim, claimId, type ExtendsClaim } from './claims.js';
import { applyKey, removeKey, updateKey } from './keys.js';
import {
  type Conflict,
  type Decision,
  type FileChange,
  type Outcome,
  type ReadFile,
  type Resolution,
  Run,
} from './run.js';
import { applySection, removeSection, updateSection } from './section.js';
import {
  applyExtends,
  applyOwned,
  applySeed,
  keepSeed,
  refOf,
  removeExtends,
  removeOwned,
  removeSeed,
  updateExtends,
  updateOwned,
} from './whole.js';

export interface BaseMismatch {
  claim: string;
  /** What the lock recorded; absent when the re-rendered base has a claim the lock does not. */
  expected?: Sha256;
  /** What the re-render gave; absent when the lock has a claim the re-render does not. */
  actual?: Sha256;
}

export interface PlanStop {
  reason: 'base-mismatch';
  detail: string;
  mismatches: BaseMismatch[];
}

export interface ApplicationPlan {
  /** True when the plan can be written: no conflict and no stop. */
  ok: boolean;
  stop?: PlanStop;
  /** The changes to write, in order; empty unless `ok`. */
  writes: FileChange[];
  /** The changes the plan would make, for showing the diff, even when it cannot be written. */
  preview: FileChange[];
  outcomes: Outcome[];
  decisions: Decision[];
  conflicts: Conflict[];
  /** The claim records of the new lock entry; only when `ok`. */
  record?: Required<ClaimRecords>;
}

interface Common {
  /** The repository's files as they are before this application (earlier ones' writes included). */
  read: ReadFile;
  resolutions?: ReadonlyMap<string, Resolution>;
  merge?: MergeOptions;
}

export interface ApplyInput extends Common {
  claims: readonly Claim[];
}

export interface UpdateInput extends Common {
  /** The old version's claims, re-rendered from the lock's pinned source and parameters. */
  base: readonly Claim[];
  /** The new version's claims. */
  claims: readonly Claim[];
  /** The claim records of the lock entry being updated. */
  previous: ClaimRecords;
}

export interface RemoveInput extends Common {
  base: readonly Claim[];
  previous: ClaimRecords;
  /** `remove --seeds`: also delete seeds still as they were written. */
  removeSeeds?: boolean;
}

export class ClaimsError extends Error {
  override readonly name = 'ClaimsError';
}

function byId(claims: readonly Claim[], what: string): Map<string, Claim> {
  const map = new Map<string, Claim>();
  for (const claim of claims) {
    const id = claimId(claim);
    if (map.has(id)) throw new ClaimsError(`${what} claims "${id}" twice.`);
    map.set(id, claim);
  }
  return map;
}

function droppedIds(previous: ClaimRecords): Set<string> {
  return new Set((previous.dropped ?? []).map((entry) => entry.claim));
}

/**
 * Checks the re-rendered base against the hashes the lock recorded. Any difference, in content or
 * in the set of claims, means the merge would run against the wrong base, so the update stops.
 */
export function verifyBase(previous: ClaimRecords, base: readonly Claim[]): BaseMismatch[] {
  const dropped = droppedIds(previous);
  const expected = new Map<string, Sha256>();
  for (const file of previous.files) expected.set(file.path, file.base);
  for (const section of previous.sections)
    expected.set(`${section.file}#${section.id}`, section.base);
  for (const key of previous.keys) expected.set(`${key.file}#${key.pointer}`, key.base);
  const mismatches: BaseMismatch[] = [];
  const seen = new Set<string>();
  for (const claim of base) {
    if (claim.mode === 'seed') continue;
    const id = claimId(claim);
    if (dropped.has(id)) continue;
    seen.add(id);
    const actual = baseHash(claim);
    const wanted = expected.get(id);
    if (wanted !== actual) {
      const mismatch: BaseMismatch = { claim: id, actual };
      if (wanted !== undefined) mismatch.expected = wanted;
      mismatches.push(mismatch);
    }
  }
  for (const [id, wanted] of expected) {
    if (!seen.has(id)) mismatches.push({ claim: id, expected: wanted });
  }
  return mismatches;
}

async function finish(run: Run, stop?: PlanStop): Promise<ApplicationPlan> {
  const preview = stop === undefined ? await run.finish() : [];
  const ok = stop === undefined && run.conflicts.length === 0;
  const plan: ApplicationPlan = {
    ok,
    writes: ok ? preview : [],
    preview,
    outcomes: run.outcomes,
    decisions: run.decisions,
    conflicts: run.conflicts,
  };
  if (stop !== undefined) plan.stop = stop;
  if (ok) plan.record = run.records;
  return plan;
}

function baseMismatchStop(mismatches: BaseMismatch[]): PlanStop {
  return {
    reason: 'base-mismatch',
    detail: `the applied version, rendered again, differs from what the lock recorded for ${mismatches.length} claim${mismatches.length === 1 ? '' : 's'}; working from it could lose your edits, so nothing was planned`,
    mismatches,
  };
}

async function applyClaim(run: Run, claim: Claim): Promise<void> {
  switch (claim.mode) {
    case 'owned':
      return applyOwned(run, claim);
    case 'seed':
      return applySeed(run, claim);
    case 'section':
      return applySection(run, claim);
    case 'keys':
      return applyKey(run, claim);
    case 'extends':
      return applyExtends(run, claim);
  }
}

interface Previous {
  files: Map<string, ClaimRecords['files'][number]>;
  sections: Map<string, LockSectionRecord>;
  keys: Map<string, LockKeyRecord>;
  seeds: Map<string, ClaimRecords['seeds'][number]>;
}

function indexPrevious(previous: ClaimRecords): Previous {
  return {
    files: new Map(previous.files.map((record) => [record.path, record])),
    sections: new Map(previous.sections.map((record) => [`${record.file}#${record.id}`, record])),
    keys: new Map(previous.keys.map((record) => [`${record.file}#${record.pointer}`, record])),
    seeds: new Map(previous.seeds.map((record) => [record.path, record])),
  };
}

function extendsPrevious(previous: Previous, claim: ExtendsClaim) {
  const out: Parameters<typeof updateExtends>[3] = {};
  const file = previous.files.get(claim.basePath);
  const seed = previous.seeds.get(claim.path);
  if (file !== undefined) out.file = file;
  if (seed !== undefined) out.seed = seed;
  return out;
}

async function removeClaim(
  run: Run,
  claim: Claim,
  previous: Previous,
  removeSeeds: boolean,
): Promise<void> {
  switch (claim.mode) {
    case 'owned':
      return removeOwned(run, claim);
    case 'seed':
      return removeSeed(run, claim, previous.seeds.get(claim.path), removeSeeds);
    case 'section':
      return removeSection(run, claim, previous.sections.get(claimId(claim)));
    case 'keys':
      return removeKey(run, claim, previous.keys.get(claimId(claim)));
    case 'extends':
      return removeExtends(run, claim, extendsPrevious(previous, claim), removeSeeds);
  }
}

async function updateClaim(run: Run, base: Claim, next: Claim, previous: Previous): Promise<void> {
  const id = claimId(next);
  if (base.mode !== next.mode) {
    // A claim that changes mode is the old one removed and the new one applied.
    await removeClaim(run, base, previous, false);
    return applyClaim(run, next);
  }
  switch (next.mode) {
    case 'owned':
      return updateOwned(run, base as typeof next, next);
    case 'seed':
      return keepSeed(run, next, previous.seeds.get(next.path));
    case 'section':
      return updateSection(run, base as typeof next, next, previous.sections.get(id));
    case 'keys':
      return updateKey(run, base as typeof next, next, previous.keys.get(id));
    case 'extends':
      return updateExtends(run, base as typeof next, next, extendsPrevious(previous, next));
  }
}

/** Plans a first application: every claim by its mode's apply rule. */
export async function planApply(input: ApplyInput): Promise<ApplicationPlan> {
  byId(input.claims, 'The harness');
  const run = new Run(input);
  for (const claim of input.claims) await applyClaim(run, claim);
  return finish(run);
}

/**
 * Plans an update: claims only in the old version are removed, claims only in the new one are
 * applied, and the rest follow their mode's update rule against the verified base.
 */
export async function planUpdate(input: UpdateInput): Promise<ApplicationPlan> {
  const base = byId(input.base, 'The old version');
  const next = byId(input.claims, 'The new version');
  const run = new Run(input);
  const mismatches = verifyBase(input.previous, input.base);
  if (mismatches.length > 0) return finish(run, baseMismatchStop(mismatches));
  const previous = indexPrevious(input.previous);
  const dropped = new Map((input.previous.dropped ?? []).map((entry) => [entry.claim, entry]));
  for (const [id, claim] of base) {
    if (next.has(id) || dropped.has(id)) continue;
    await removeClaim(run, claim, previous, false);
  }
  for (const [id, claim] of next) {
    const skipped = dropped.get(id);
    if (skipped?.reason === 'skipped') {
      run.records.dropped.push(skipped);
      run.outcome(
        refOf(claim),
        'kept',
        'yours since the first apply; the harness leaves it alone',
        false,
      );
      continue;
    }
    const old = base.get(id);
    if (old === undefined || skipped !== undefined) await applyClaim(run, claim);
    else await updateClaim(run, old, claim, previous);
  }
  return finish(run);
}

/** Plans a removal: every claim by its mode's remove rule. */
export async function planRemove(input: RemoveInput): Promise<ApplicationPlan> {
  const base = byId(input.base, 'The applied version');
  const run = new Run(input);
  const mismatches = verifyBase(input.previous, input.base);
  if (mismatches.length > 0) return finish(run, baseMismatchStop(mismatches));
  const previous = indexPrevious(input.previous);
  const dropped = droppedIds(input.previous);
  for (const [id, claim] of base) {
    if (dropped.has(id)) continue;
    await removeClaim(run, claim, previous, input.removeSeeds === true);
  }
  return finish(run);
}
