/**
 * Whole-file modes (docs/plan.md, section 1.2): `owned`, `seed`, and `extends` (an owned base plus
 * a stub the team owns that extends it).
 */

import { sha256 } from '../lock/hash.js';
import type { LockFileRecord, LockSeedRecord } from '../lock/types.js';
import { bytesEqual } from '../merge/merge-file.js';
import {
  type Claim,
  claimId,
  type ExtendsClaim,
  extendsLinkId,
  type OwnedClaim,
  type SeedClaim,
} from './claims.js';
import { EditError, type EditOp, editorFor, editStructured } from './editors/structured.js';
import { decodeText } from './editors/text.js';
import { type ClaimRef, type FileState, type Run, resolutionBytes, resolutionText } from './run.js';

export function refOf(claim: Claim): ClaimRef {
  const id = claimId(claim);
  switch (claim.mode) {
    case 'owned':
    case 'seed':
      return { id, mode: claim.mode, path: claim.path };
    case 'extends':
      return { id, mode: claim.mode, path: claim.basePath };
    case 'section':
    case 'keys':
      return { id, mode: claim.mode, path: claim.file };
  }
}

/** Apply: write a file the harness owns. `skipped` means the person kept theirs. */
async function applyWhole(run: Run, ref: ClaimRef, next: FileState): Promise<'held' | 'skipped'> {
  const current = await run.read(ref.path);
  if (current === undefined) {
    await run.write(ref.path, next);
    run.outcome(ref, 'created', 'written');
    return 'held';
  }
  if (bytesEqual(current.content, next.content)) {
    if (current.executable !== next.executable) await run.write(ref.path, next);
    run.outcome(ref, 'unchanged', 'already as the harness has it');
    return 'held';
  }
  const chosen = run.decide(
    ref,
    `${ref.path} exists with other content: keep yours (skip), replace it, or adopt it (yours stays and the next update merges)`,
    ['ours', 'theirs', 'adopt'],
    'ours',
  );
  if (chosen === 'ours') {
    run.outcome(ref, 'skipped', 'exists with other content; kept yours and left it out', true);
    return 'skipped';
  }
  if (chosen === 'adopt') {
    run.outcome(ref, 'adopted', 'kept yours as the current version; the next update merges', true);
    return 'held';
  }
  const content = chosen === 'theirs' ? next.content : resolutionBytes(chosen);
  await run.write(ref.path, { content, executable: next.executable });
  run.outcome(ref, 'replaced', 'replaced with the harness version', true);
  return 'held';
}

/** Update: replace when untouched, merge three ways when edited, keep a deletion. */
async function updateWhole(
  run: Run,
  ref: ClaimRef,
  base: Uint8Array,
  next: FileState,
): Promise<'held' | 'conflict'> {
  const current = await run.read(ref.path);
  if (current === undefined) {
    run.outcome(ref, 'kept', 'you deleted it; it stays deleted', true);
    return 'held';
  }
  const executable = next.executable || current.executable;
  if (bytesEqual(current.content, next.content)) {
    if (current.executable !== executable) await run.write(ref.path, { ...current, executable });
    run.outcome(ref, 'unchanged', 'already as the new version has it');
    return 'held';
  }
  if (bytesEqual(current.content, base)) {
    await run.write(ref.path, { content: next.content, executable });
    run.outcome(ref, 'updated', 'replaced with the new version');
    return 'held';
  }
  if (bytesEqual(next.content, base)) {
    if (current.executable !== executable) await run.write(ref.path, { ...current, executable });
    run.outcome(ref, 'kept', 'your edits kept; the harness did not change it');
    return 'held';
  }
  const merged = await run.merge(base, current.content, next.content);
  if (merged.clean) {
    await run.write(ref.path, { content: merged.content, executable });
    run.outcome(ref, 'merged', 'your edits and the new version merged');
    return 'held';
  }
  const answer = run.conflictResolution(ref.id);
  if (answer === 'ours') {
    run.outcome(ref, 'resolved', 'conflict resolved: kept yours', true);
    return 'held';
  }
  if (answer === 'theirs') {
    await run.write(ref.path, { content: next.content, executable });
    run.outcome(ref, 'resolved', 'conflict resolved: took the harness version', true);
    return 'held';
  }
  if (answer !== undefined) {
    await run.write(ref.path, { content: resolutionBytes(answer), executable });
    run.outcome(ref, 'resolved', 'conflict resolved with your merged content', true);
    return 'held';
  }
  const conflict: Parameters<Run['conflict']>[1] = {
    kind: 'content',
    detail: merged.binary
      ? 'you and the new version both changed this binary file'
      : `you and the new version both changed the same lines (${merged.conflicts} conflicting hunk${merged.conflicts === 1 ? '' : 's'})`,
    options: ['ours', 'theirs', 'content'],
  };
  const text = merged.binary ? undefined : decodeText(merged.content);
  if (text !== undefined) conflict.merged = text;
  run.conflict(ref, conflict);
  return 'conflict';
}

/** Remove: delete when untouched; an edited file is the team's from now on. */
async function removeWhole(run: Run, ref: ClaimRef, base: Uint8Array): Promise<void> {
  const current = await run.read(ref.path);
  if (current === undefined) {
    run.outcome(ref, 'unchanged', 'already gone');
  } else if (bytesEqual(current.content, base)) {
    await run.write(ref.path, undefined);
    run.outcome(ref, 'deleted', 'deleted');
  } else {
    run.outcome(ref, 'kept', 'you edited it, so it was kept; it is yours now', true);
  }
}

// ---------------------------------------------------------------------------------------------
// owned

function ownedRecord(claim: OwnedClaim): LockFileRecord {
  const record: LockFileRecord = { path: claim.path, mode: 'owned', base: sha256(claim.content) };
  if (claim.executable) record.executable = true;
  return record;
}

export async function applyOwned(run: Run, claim: OwnedClaim): Promise<void> {
  const ref = refOf(claim);
  const held = await applyWhole(run, ref, { content: claim.content, executable: claim.executable });
  if (held === 'held') run.records.files.push(ownedRecord(claim));
  else run.drop(ref);
}

export async function updateOwned(run: Run, base: OwnedClaim, next: OwnedClaim): Promise<void> {
  const state = { content: next.content, executable: next.executable };
  if ((await updateWhole(run, refOf(next), base.content, state)) === 'held') {
    run.records.files.push(ownedRecord(next));
  }
}

export async function removeOwned(run: Run, base: OwnedClaim): Promise<void> {
  await removeWhole(run, refOf(base), base.content);
}

// ---------------------------------------------------------------------------------------------
// seed: written once if absent, never touched again

export async function applySeed(run: Run, claim: SeedClaim): Promise<void> {
  const ref = refOf(claim);
  if ((await run.read(claim.path)) !== undefined) {
    run.outcome(ref, 'kept', 'already exists; kept yours', true);
    return;
  }
  await run.write(claim.path, { content: claim.content, executable: claim.executable });
  run.records.seeds.push({ path: claim.path, written: sha256(claim.content) });
  run.outcome(ref, 'created', 'seeded; it is yours from now on');
}

/** Update of a seed both versions have: never touched; the record carries over. */
export function keepSeed(run: Run, claim: SeedClaim, previous: LockSeedRecord | undefined): void {
  if (previous !== undefined) run.records.seeds.push(previous);
  run.outcome(refOf(claim), 'unchanged', 'a seed; updates never touch it');
}

async function removeSeedFile(
  run: Run,
  ref: ClaimRef,
  record: LockSeedRecord | undefined,
  removeSeeds: boolean,
): Promise<'deleted' | 'kept'> {
  const current = await run.read(ref.path);
  if (record === undefined || current === undefined) {
    run.outcome(ref, 'unchanged', current === undefined ? 'already gone' : 'kept; it is yours');
    return 'kept';
  }
  if (!removeSeeds) {
    run.outcome(ref, 'kept', 'a seed; kept (remove --seeds deletes it if unchanged)');
    return 'kept';
  }
  if (sha256(current.content) === record.written) {
    await run.write(ref.path, undefined);
    run.outcome(ref, 'deleted', 'unchanged seed deleted');
    return 'deleted';
  }
  run.outcome(ref, 'kept', 'you edited this seed, so it was kept', true);
  return 'kept';
}

export async function removeSeed(
  run: Run,
  claim: SeedClaim,
  record: LockSeedRecord | undefined,
  removeSeeds: boolean,
): Promise<void> {
  await removeSeedFile(run, refOf(claim), record, removeSeeds);
}

// ---------------------------------------------------------------------------------------------
// extends

function extendsValue(text: string, path: string): unknown {
  const editor = editorFor(path);
  if (editor === undefined) throw new EditError(`${path} is not a JSON, YAML or TOML file`);
  const root = editor.parse(text);
  return typeof root === 'object' && root !== null && !Array.isArray(root)
    ? (root as Record<string, unknown>).extends
    : undefined;
}

function hasLink(value: unknown, link: string): boolean {
  return value === link || (Array.isArray(value) && value.includes(link));
}

function linkOp(value: unknown, link: string): EditOp {
  if (value === undefined) return { kind: 'set', path: ['extends'], value: [link] };
  if (typeof value === 'string') return { kind: 'set', path: ['extends'], value: [value, link] };
  if (Array.isArray(value)) return { kind: 'append', path: ['extends'], value: link };
  throw new EditError('its "extends" is neither a path nor a list of paths');
}

function unlinkOp(value: unknown, link: string): EditOp | undefined {
  if (value === link) return { kind: 'remove', path: ['extends'] };
  if (!Array.isArray(value)) return undefined;
  const index = value.indexOf(link);
  if (index === -1) return undefined;
  return value.length === 1
    ? { kind: 'remove', path: ['extends'] }
    : { kind: 'removeAt', path: ['extends'], index };
}

function message(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/\.$/, '');
}

export async function applyExtends(run: Run, claim: ExtendsClaim): Promise<void> {
  const ref = refOf(claim);
  const base = { content: claim.content, executable: false };
  if ((await applyWhole(run, ref, base)) === 'skipped') {
    run.drop(ref);
    return;
  }
  const record: LockFileRecord = {
    path: claim.basePath,
    mode: 'extends',
    base: sha256(claim.content),
    stub: claim.path,
  };
  run.records.files.push(record);
  const stubRef: ClaimRef = { id: extendsLinkId(claim), mode: 'extends', path: claim.path };
  const current = await run.readText(claim.path);
  if (current === undefined) {
    if (claim.stub === undefined) {
      run.outcome(stubRef, 'kept', `nothing at ${claim.path} extends the base yet`, true);
      return;
    }
    await run.write(claim.path, { content: claim.stub, executable: false });
    run.records.seeds.push({ path: claim.path, written: sha256(claim.stub) });
    const stubText = decodeText(claim.stub);
    try {
      if (stubText !== undefined && hasLink(extendsValue(stubText, claim.path), claim.link)) {
        record.link = claim.link;
      }
    } catch {
      // A stub the editor cannot read still gets seeded; it only cannot be unlinked on remove.
    }
    run.outcome(stubRef, 'created', 'seeded the config that extends the base; it is yours');
    return;
  }
  const manual = `add "${claim.link}" to the "extends" of ${claim.path} by hand`;
  if (current === 'binary' || editorFor(claim.path) === undefined) {
    run.outcome(stubRef, 'kept', manual, true);
    return;
  }
  let op: EditOp;
  try {
    const value = extendsValue(current.text, claim.path);
    if (hasLink(value, claim.link)) {
      run.outcome(stubRef, 'unchanged', 'your config already extends the base');
      return;
    }
    op = linkOp(value, claim.link);
  } catch (error) {
    run.outcome(
      stubRef,
      'kept',
      `${claim.path} cannot be read (${message(error)}); ${manual}`,
      true,
    );
    return;
  }
  const chosen = run.decide(
    stubRef,
    `${claim.path} is yours: add the harness base to its "extends" (theirs, the default) or leave it (ours)`,
    ['theirs', 'ours'],
    'theirs',
  );
  if (chosen === 'ours') {
    run.outcome(stubRef, 'skipped', `left as it is; ${manual} to use the base`, true);
    return;
  }
  if (typeof chosen === 'object') {
    await run.writeText(claim.path, resolutionText(chosen), current.executable);
    run.outcome(stubRef, 'resolved', 'written with your content', true);
    return;
  }
  await run.writeText(claim.path, editStructured(claim.path, current.text, op), current.executable);
  record.link = claim.link;
  run.outcome(stubRef, 'updated', `added "${claim.link}" to its "extends"`);
}

/** Update: the base like `owned`; the team's config is never touched. */
export async function updateExtends(
  run: Run,
  base: ExtendsClaim,
  next: ExtendsClaim,
  previous: { file?: LockFileRecord; seed?: LockSeedRecord },
): Promise<void> {
  const state = { content: next.content, executable: false };
  if ((await updateWhole(run, refOf(next), base.content, state)) === 'conflict') return;
  const record: LockFileRecord = {
    path: next.basePath,
    mode: 'extends',
    base: sha256(next.content),
    stub: next.path,
  };
  if (previous.file?.link !== undefined) record.link = previous.file.link;
  run.records.files.push(record);
  if (previous.seed !== undefined) run.records.seeds.push(previous.seed);
}

/**
 * Remove: the base like `owned`; the config keeps everything but the entry the engine added (a
 * seeded config, unchanged, goes with `--seeds`).
 */
export async function removeExtends(
  run: Run,
  base: ExtendsClaim,
  previous: { file?: LockFileRecord; seed?: LockSeedRecord },
  removeSeeds: boolean,
): Promise<void> {
  await removeWhole(run, refOf(base), base.content);
  const stubRef: ClaimRef = { id: extendsLinkId(base), mode: 'extends', path: base.path };
  if (previous.seed !== undefined) {
    if ((await removeSeedFile(run, stubRef, previous.seed, removeSeeds)) === 'deleted') return;
  }
  const link = previous.file?.link;
  if (link === undefined) return;
  const current = await run.readText(base.path);
  if (current === undefined || current === 'binary') return;
  try {
    const op = unlinkOp(extendsValue(current.text, base.path), link);
    if (op === undefined) return;
    await run.writeText(base.path, editStructured(base.path, current.text, op), current.executable);
    run.outcome(stubRef, 'updated', `removed "${link}" from its "extends"`);
  } catch (error) {
    run.outcome(
      stubRef,
      'kept',
      `remove "${link}" from its "extends" by hand (${message(error)})`,
      true,
    );
  }
}
