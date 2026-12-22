/**
 * The `keys` mode (docs/plan.md, section 1.2): listed JSON Pointers in a structured file the team
 * owns. A value is merged three ways as a whole; an array is owned entry by entry, by value, so the
 * team's own entries in the same array are never touched.
 */

import { canonicalJson, hashValue, type Sha256, valuesEqual } from '../lock/hash.js';
import type { LockKeyRecord } from '../lock/types.js';
import type { KeysClaim } from './claims.js';
import {
  type EditOp,
  editStructured,
  isRecord,
  lookup,
  type Path,
  parseStructured,
  pathPointer,
  pointerPath,
} from './editors/structured.js';
import { type ClaimRef, ResolutionError, type Run, resolutionText } from './run.js';
import { refOf } from './whole.js';

function show(value: unknown): string {
  return value === undefined ? 'absent' : canonicalJson(value);
}

/** Applies one edit to the file as the run currently has it, creating the file when needed. */
async function edit(run: Run, file: string, op: EditOp): Promise<void> {
  const current = await run.readText(file);
  if (current === 'binary') throw new ResolutionError(`${file} is not UTF-8 text.`);
  const text = current?.text ?? '';
  await run.writeText(file, editStructured(file, text, op), current?.executable ?? false);
}

async function currentValue(run: Run, file: string): Promise<unknown> {
  const current = await run.readText(file);
  if (current === undefined || current === 'binary') return undefined;
  return parseStructured(file, current.text);
}

/**
 * The shallowest container on the key's path that did not exist before this operation started
 * ('' when the whole file is new): what remove may prune later.
 */
async function createdPointer(run: Run, file: string, path: Path): Promise<string | undefined> {
  const original = await run.readStructured(file, true);
  if (original.kind === 'absent') return '';
  if (original.kind === 'unreadable') return undefined;
  const found = lookup(original.value, path);
  return found.found ? undefined : pathPointer(path.slice(0, found.depth + 1));
}

function parseAnswer(ref: ClaimRef, answer: { content: string | Uint8Array }): unknown {
  try {
    return JSON.parse(resolutionText(answer));
  } catch {
    throw new ResolutionError(`The value given for "${ref.id}" is not valid JSON.`);
  }
}

function indexOfValue(list: readonly unknown[], value: unknown): number {
  const wanted = canonicalJson(value);
  return list.findIndex((entry) => canonicalJson(entry) === wanted);
}

function keyRecord(claim: KeysClaim, created: string | undefined, shared: Sha256[]): LockKeyRecord {
  const record: LockKeyRecord = {
    file: claim.file,
    pointer: claim.pointer,
    base: hashValue(claim.value),
  };
  if (created !== undefined) record.created = created;
  if (shared.length > 0) record.shared = [...new Set(shared)].sort();
  return record;
}

/** Reads the file for a key; an unreadable file is a conflict only "ours" settles. */
async function readForKey(
  run: Run,
  ref: ClaimRef,
  file: string,
): Promise<{ root: unknown } | 'stop'> {
  const read = await run.readStructured(file);
  if (read.kind === 'ok') return { root: read.value };
  if (read.kind === 'absent') return { root: undefined };
  const answer = run.conflictResolution(ref.id);
  if (answer === 'ours') {
    run.drop(ref);
    run.outcome(
      ref,
      'resolved',
      `${read.detail}; left the file as it is and gave up the key`,
      true,
    );
    return 'stop';
  }
  if (answer !== undefined) {
    throw new ResolutionError(
      `${file} cannot be read, so "${ref.id}" can only be answered with ours.`,
    );
  }
  run.conflict(ref, { kind: 'unreadable', detail: read.detail, options: ['ours'] });
  return 'stop';
}

// ---------------------------------------------------------------------------------------------

export async function applyKey(run: Run, claim: KeysClaim): Promise<void> {
  const ref = refOf(claim);
  const path = pointerPath(claim.pointer);
  const read = await readForKey(run, ref, claim.file);
  if (read === 'stop') return;
  const found =
    read.root === undefined
      ? ({ found: false, blocked: false, depth: 0 } as const)
      : lookup(read.root, path);
  const created = found.found ? undefined : await createdPointer(run, claim.file, path);
  if (!found.found && found.blocked) {
    const answer = run.conflictResolution(ref.id);
    if (answer === 'ours') {
      run.drop(ref);
      run.outcome(
        ref,
        'resolved',
        'a parent of the key is not an object; left the file as it is',
        true,
      );
      return;
    }
    if (answer !== undefined) {
      throw new ResolutionError(
        `"${ref.id}" cannot be set: a parent of the key is not an object; answer ours.`,
      );
    }
    run.conflict(ref, {
      kind: 'structure',
      detail: `a parent of ${claim.pointer} is not an object, so the key cannot be set`,
      options: ['ours'],
    });
    return;
  }
  if (!found.found) {
    await edit(run, claim.file, { kind: 'set', path, value: claim.value });
    run.records.keys.push(keyRecord(claim, created, []));
    run.outcome(ref, 'created', `set ${claim.pointer}`);
    return;
  }
  if (Array.isArray(claim.value) && Array.isArray(found.value)) {
    const shared: Sha256[] = [];
    let added = 0;
    for (const entry of claim.value) {
      const current = await currentValue(run, claim.file);
      const list = lookup(current, path);
      if (list.found && Array.isArray(list.value) && indexOfValue(list.value, entry) !== -1) {
        shared.push(hashValue(entry));
      } else {
        await edit(run, claim.file, { kind: 'append', path, value: entry });
        added += 1;
      }
    }
    run.records.keys.push(keyRecord(claim, undefined, shared));
    run.outcome(
      ref,
      added === 0 ? 'unchanged' : 'created',
      added === 0
        ? 'every entry is already there'
        : `added ${added} entr${added === 1 ? 'y' : 'ies'} to ${claim.pointer}`,
    );
    return;
  }
  if (valuesEqual(found.value, claim.value)) {
    run.records.keys.push(keyRecord(claim, undefined, []));
    run.outcome(ref, 'unchanged', 'already has this value');
    return;
  }
  const chosen = run.decide(
    ref,
    `${claim.pointer} is ${show(found.value)} in ${claim.file}, the harness has ${show(claim.value)}: keep yours (skip), replace it, or adopt it`,
    ['ours', 'theirs', 'adopt'],
    'ours',
  );
  if (chosen === 'ours') {
    run.drop(ref);
    run.outcome(ref, 'skipped', 'has another value; kept yours and left the key out', true);
    return;
  }
  if (chosen === 'adopt') {
    run.records.keys.push(keyRecord(claim, undefined, []));
    run.outcome(ref, 'adopted', 'kept your value as the current one; the next update merges', true);
    return;
  }
  const value = chosen === 'theirs' ? claim.value : parseAnswer(ref, chosen);
  await edit(run, claim.file, { kind: 'set', path, value });
  run.records.keys.push(keyRecord(claim, undefined, []));
  run.outcome(ref, 'replaced', `replaced ${claim.pointer} with the harness value`, true);
}

export async function updateKey(
  run: Run,
  base: KeysClaim,
  next: KeysClaim,
  previous: LockKeyRecord | undefined,
): Promise<void> {
  const ref = refOf(next);
  const path = pointerPath(next.pointer);
  const read = await readForKey(run, ref, next.file);
  if (read === 'stop') return;
  const found =
    read.root === undefined
      ? ({ found: false, blocked: false, depth: 0 } as const)
      : lookup(read.root, path);
  const current = found.found ? found.value : undefined;
  const created = previous?.created;
  const shared = new Set(previous?.shared ?? []);

  if (Array.isArray(base.value) && Array.isArray(next.value) && Array.isArray(current)) {
    let changed = 0;
    for (const entry of base.value) {
      if (indexOfValue(next.value, entry) !== -1 || shared.has(hashValue(entry))) continue;
      const list = lookup(await currentValue(run, next.file), path);
      const index = list.found && Array.isArray(list.value) ? indexOfValue(list.value, entry) : -1;
      if (index !== -1) {
        await edit(run, next.file, { kind: 'removeAt', path, index });
        changed += 1;
      }
    }
    for (const entry of next.value) {
      if (indexOfValue(base.value, entry) !== -1) continue;
      const list = lookup(await currentValue(run, next.file), path);
      if (list.found && Array.isArray(list.value) && indexOfValue(list.value, entry) !== -1) {
        shared.add(hashValue(entry));
      } else {
        await edit(run, next.file, { kind: 'append', path, value: entry });
        changed += 1;
      }
    }
    const nextHashes = new Set(next.value.map((entry) => hashValue(entry)));
    const kept = [...shared].filter((hash) => nextHashes.has(hash));
    run.records.keys.push(keyRecord(next, created, kept));
    run.outcome(
      ref,
      changed === 0 ? 'unchanged' : 'updated',
      changed === 0
        ? 'the entries are already as the new version has them'
        : `updated ${changed} entr${changed === 1 ? 'y' : 'ies'} of ${next.pointer}; yours untouched`,
    );
    return;
  }

  if (valuesEqual(current, next.value)) {
    run.records.keys.push(keyRecord(next, created, []));
    run.outcome(ref, 'unchanged', 'already has the new value');
    return;
  }
  if (valuesEqual(next.value, base.value)) {
    run.records.keys.push(keyRecord(next, created, []));
    run.outcome(
      ref,
      'kept',
      current === undefined
        ? 'you removed it; it stays removed'
        : 'your value kept; the harness did not change it',
      current === undefined,
    );
    return;
  }
  if (current !== undefined && valuesEqual(current, base.value)) {
    await edit(run, next.file, { kind: 'set', path, value: next.value });
    run.records.keys.push(keyRecord(next, created, []));
    run.outcome(ref, 'updated', `set ${next.pointer} to the new value`);
    return;
  }
  const answer = run.conflictResolution(ref.id);
  if (answer === undefined) {
    run.conflict(ref, {
      kind: found.found || !found.blocked ? 'value' : 'structure',
      detail:
        current === undefined
          ? `you removed ${next.pointer} and the new version changes it`
          : `you and the new version both changed ${next.pointer}`,
      options: found.found || !found.blocked ? ['ours', 'theirs', 'content'] : ['ours'],
      values: { base: base.value, current, next: next.value },
    });
    return;
  }
  if (answer !== 'ours') {
    if (!found.found && found.blocked) {
      throw new ResolutionError(
        `"${ref.id}" cannot be set: a parent of the key is not an object; answer ours.`,
      );
    }
    const value = answer === 'theirs' ? next.value : parseAnswer(ref, answer);
    await edit(run, next.file, { kind: 'set', path, value });
  }
  run.records.keys.push(keyRecord(next, created, []));
  run.outcome(
    ref,
    'resolved',
    answer === 'ours'
      ? 'conflict resolved: kept yours'
      : answer === 'theirs'
        ? 'conflict resolved: took the harness value'
        : 'conflict resolved with your value',
    true,
  );
}

export async function removeKey(
  run: Run,
  base: KeysClaim,
  previous: LockKeyRecord | undefined,
): Promise<void> {
  const ref = refOf(base);
  const path = pointerPath(base.pointer);
  const read = await run.readStructured(base.file);
  if (read.kind === 'absent') {
    run.outcome(ref, 'unchanged', 'already gone');
    return;
  }
  if (read.kind === 'unreadable') {
    run.outcome(ref, 'kept', `${read.detail}; left as it is, remove ${base.pointer} by hand`, true);
    return;
  }
  const found = lookup(read.value, path);
  if (!found.found) {
    run.outcome(ref, 'unchanged', 'already gone');
    return;
  }
  if (Array.isArray(base.value) && Array.isArray(found.value)) {
    const shared = new Set(previous?.shared ?? []);
    let removed = 0;
    let missing = 0;
    for (const entry of base.value) {
      if (shared.has(hashValue(entry))) continue;
      const list = lookup(await currentValue(run, base.file), path);
      const index = list.found && Array.isArray(list.value) ? indexOfValue(list.value, entry) : -1;
      if (index === -1) {
        missing += 1;
      } else {
        await edit(run, base.file, { kind: 'removeAt', path, index });
        removed += 1;
      }
    }
    schedulePrune(run, base.file, path, previous?.created);
    run.outcome(
      ref,
      missing === 0 ? 'deleted' : 'kept',
      `removed ${removed} entr${removed === 1 ? 'y' : 'ies'} of ${base.pointer}${missing === 0 ? '' : `; ${missing} you edited or removed were left as they are`}`,
      missing > 0,
    );
    return;
  }
  if (!valuesEqual(found.value, base.value)) {
    run.outcome(ref, 'kept', `you changed ${base.pointer}, so it was kept; it is yours now`, true);
    return;
  }
  await edit(run, base.file, { kind: 'remove', path });
  schedulePrune(run, base.file, path, previous?.created);
  run.outcome(ref, 'deleted', `removed ${base.pointer}`);
}

function isEmptyContainer(value: unknown): boolean {
  return (
    (Array.isArray(value) && value.length === 0) ||
    (isRecord(value) && Object.keys(value).length === 0)
  );
}

/**
 * Containers the application created and that are now empty go too, deepest first, never above
 * `created`; a file it created and left empty is deleted. Runs after every claim, so keys of one
 * file removed in any order prune the same way.
 */
function schedulePrune(run: Run, file: string, path: Path, created: string | undefined): void {
  if (created === undefined) return;
  const stop = pointerPath(created).length;
  run.later(async () => {
    for (let depth = path.length; depth >= Math.max(stop, 1); depth -= 1) {
      const sub = path.slice(0, depth);
      const root = await currentValue(run, file);
      if (root === undefined) return;
      const found = lookup(root, sub);
      if (!found.found) continue;
      if (!isEmptyContainer(found.value)) return;
      await edit(run, file, { kind: 'remove', path: sub });
    }
    if (stop === 0) {
      const root = await currentValue(run, file);
      if (root !== undefined && isEmptyContainer(root)) await run.write(file, undefined);
    }
  });
}
