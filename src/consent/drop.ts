/**
 * Leaving refused items out (docs/plan.md, section 6.3: "a refused item is not written"). The
 * operation takes the claims back, without what the person refused, and plans again; the new plan
 * then holds only accepted items, which {@link guardWrites} checks before writing.
 */

import { isToolSettingsFile, pointerWithin } from '../format/executables.js';
import { valuesEqual } from '../lock/hash.js';
import { type Claim, claimId } from '../modes/claims.js';
import { isRecord } from '../modes/editors/structured.js';
import { pointerSegments } from '../validate/modes.js';
import { type ExecItem, settingsValueNames } from './items.js';

export interface DropEffect {
  claim: string;
  /**
   * `left-out`: the claim is not written. `kept-previous`: an update keeps the version applied
   * before. `trimmed`: a `keys` claim is written without the refused members or entries.
   */
  effect: 'left-out' | 'kept-previous' | 'trimmed';
  /** The refused items that caused it. */
  items: string[];
}

export interface DropResult {
  claims: Claim[];
  effects: DropEffect[];
}

/** The repository files a claim writes. */
function claimFiles(claim: Claim): string[] {
  switch (claim.mode) {
    case 'owned':
    case 'seed':
      return [claim.path];
    case 'extends':
      return [claim.path, claim.basePath];
    case 'section':
    case 'keys':
      return [claim.file];
  }
}

function relative(pointer: string, ancestor: string): string[] {
  return pointerSegments(pointer.slice(ancestor.length));
}

/** The container at `segments`, in a value that is already a private copy. */
function walk(value: unknown, segments: readonly string[]): unknown {
  let current = value;
  for (const segment of segments) {
    if (!isRecord(current)) return undefined;
    current = current[segment];
  }
  return current;
}

function removeMember(value: unknown, segments: readonly string[], base: unknown): void {
  const parent = walk(value, segments.slice(0, -1));
  const key = segments[segments.length - 1];
  if (!isRecord(parent) || key === undefined) return;
  // An update keeps the member as the version before had it.
  const previous = walk(base, segments);
  if (previous === undefined) delete parent[key];
  else parent[key] = structuredClone(previous);
}

function removeEntry(value: unknown, segments: readonly string[], entry: unknown): unknown {
  if (segments.length === 0) {
    return Array.isArray(value) ? value.filter((item) => !valuesEqual(item, entry)) : value;
  }
  const parent = walk(value, segments.slice(0, -1));
  const key = segments[segments.length - 1];
  if (isRecord(parent) && key !== undefined && Array.isArray(parent[key])) {
    parent[key] = parent[key].filter((item: unknown) => !valuesEqual(item, entry));
  }
  return value;
}

function isEmpty(value: unknown): boolean {
  return (
    (Array.isArray(value) && value.length === 0) ||
    (isRecord(value) && Object.keys(value).length === 0)
  );
}

/**
 * What leaving an item out needs to know of it: its id and where its content is written. An
 * {@link ExecItem} is one; {@link leaveOut} makes them from ids alone.
 */
export interface DropTarget {
  id: string;
  source:
    | { type: 'file'; path: string }
    | { type: 'value'; path: string; pointer: string; value?: unknown; entry: boolean }
    | { type: 'command' };
}

/**
 * The claims without the refused items. A file item, or any item inside a file written whole or
 * by section, leaves out every claim on that file; an item inside a `keys` value leaves out the
 * claim, or only the refused member or array entry when the claim owns a parent of it. In an
 * update (`base` given, the old version's claims), what is left out keeps its previous version
 * instead of being removed.
 */
export function dropRefused(
  claims: readonly Claim[],
  refused: readonly (ExecItem | DropTarget)[],
  options: { base?: readonly Claim[] } = {},
): DropResult {
  const base = new Map((options.base ?? []).map((claim) => [claimId(claim), claim]));
  const out: Claim[] = [];
  const effects: DropEffect[] = [];
  for (const claim of claims) {
    const id = claimId(claim);
    const previous = base.get(id);
    const files = claimFiles(claim);
    let drop = false;
    let value: unknown;
    const causes: string[] = [];
    for (const item of refused) {
      const source = item.source;
      if (source.type === 'command' || !files.includes(source.path)) continue;
      if (source.type === 'file' || claim.mode !== 'keys') {
        drop = true;
        causes.push(item.id);
        continue;
      }
      const owned = claim.pointer;
      const at = source.pointer;
      if (
        source.entry
          ? !pointerWithin(at, owned) && pointerWithin(owned, at)
          : pointerWithin(owned, at)
      ) {
        // The claim owns the refused value itself, or lies inside it.
        drop = true;
        causes.push(item.id);
      } else if (pointerWithin(at, owned)) {
        value ??= structuredClone(claim.value);
        const segments = relative(at, owned);
        if (source.entry) value = removeEntry(value, segments, source.value);
        else removeMember(value, segments, previous?.mode === 'keys' ? previous.value : undefined);
        causes.push(item.id);
      }
    }
    if (
      !drop &&
      value !== undefined &&
      isEmpty(value) &&
      !isEmpty(claim.mode === 'keys' ? claim.value : undefined)
    ) {
      drop = true;
    }
    if (drop) {
      if (previous !== undefined) out.push(previous);
      effects.push({
        claim: id,
        effect: previous === undefined ? 'left-out' : 'kept-previous',
        items: causes,
      });
    } else if (value !== undefined && claim.mode === 'keys') {
      out.push({ ...claim, value });
      effects.push({ claim: id, effect: 'trimmed', items: causes });
    } else {
      out.push(claim);
    }
  }
  return { claims: out, effects };
}

/** Ids of items that are commands: leaving one out touches no claim. */
const COMMAND_ID = /^(script:|install:|create$)/;

/**
 * Where an item id writes, read against the files the claims write: `file:<path>`,
 * `<kind>:<file>#<pointer>`, or `allow-rule:<file>#<rule>` for one allow rule. Ids are matched
 * against known files rather than split, since a path or a pointer may hold `#`.
 */
function targetOf(id: string, files: ReadonlySet<string>): DropTarget | undefined {
  if (COMMAND_ID.test(id)) return undefined;
  if (id.startsWith('file:')) return { id, source: { type: 'file', path: id.slice(5) } };
  const colon = id.indexOf(':');
  if (colon === -1) return undefined;
  const kind = id.slice(0, colon);
  const rest = id.slice(colon + 1);
  let file: string | undefined;
  for (const candidate of files) {
    if (rest.startsWith(`${candidate}#`) && candidate.length > (file?.length ?? -1)) {
      file = candidate;
    }
  }
  if (file === undefined) return undefined;
  const label = rest.slice(file.length + 1);
  if (kind === 'allow-rule') {
    const pointer = isToolSettingsFile(file) ? '/permissions/allow' : '/allowed-tools';
    return { id, source: { type: 'value', path: file, pointer, value: label, entry: true } };
  }
  if (!label.startsWith('/')) return undefined;
  return { id, source: { type: 'value', path: file, pointer: label, entry: false } };
}

/** The lists in a tool settings value whose entries run a command: hooks and allow rules. */
function commandLists(pointer: string, value: unknown): string[][] {
  if (pointer.startsWith('/hooks/') && Array.isArray(value)) return [[]];
  if (pointer === '/permissions/allow' && Array.isArray(value)) return [[]];
  if (pointer === '/hooks' && isRecord(value)) {
    return Object.keys(value)
      .filter((event) => Array.isArray(value[event]))
      .map((event) => [event]);
  }
  if (pointer === '/permissions' && isRecord(value) && Array.isArray(value.allow)) {
    return [['allow']];
  }
  return [];
}

/**
 * Takes out of tool settings claims the hook entries and allow rules that name a file left out,
 * so no hook runs a script that is not written: what only exists for a declined script goes too.
 */
function dropNaming(claims: readonly Claim[], files: readonly DropTarget[]): DropResult {
  const out: Claim[] = [];
  const effects: DropEffect[] = [];
  for (const claim of claims) {
    if (claim.mode !== 'keys' || files.length === 0 || !isToolSettingsFile(claim.file)) {
      out.push(claim);
      continue;
    }
    let value: unknown;
    const causes = new Set<string>();
    for (const segments of commandLists(claim.pointer, claim.value)) {
      const list = walk(claim.value, segments);
      if (!Array.isArray(list)) continue;
      const kept = list.filter((entry: unknown) => {
        const naming = files.filter(
          (target) =>
            target.source.type === 'file' &&
            settingsValueNames(claim.file, entry, target.source.path),
        );
        for (const target of naming) causes.add(target.id);
        return naming.length === 0;
      });
      if (kept.length === list.length) continue;
      value ??= structuredClone(claim.value);
      if (segments.length === 0) value = kept;
      else {
        const parent = walk(value, segments.slice(0, -1));
        const key = segments[segments.length - 1];
        if (isRecord(parent) && key !== undefined) parent[key] = kept;
      }
    }
    if (value === undefined) {
      out.push(claim);
      continue;
    }
    const id = claimId(claim);
    if (isEmpty(value) || (isRecord(value) && Object.values(value).every(isEmpty))) {
      effects.push({ claim: id, effect: 'left-out', items: [...causes] });
    } else {
      out.push({ ...claim, value });
      effects.push({ claim: id, effect: 'trimmed', items: [...causes] });
    }
  }
  return { claims: out, effects };
}

/**
 * The claims without the items of `ids`, from the ids alone, so the same result comes from the
 * claims rendered now and from the base rendered again for an update: a declined item, and what
 * only exists for it (a hook entry or an allow rule that names a declined script), is left out.
 * Unlike {@link dropRefused} in an update, nothing keeps its previous version: a base rendered
 * again from its pin could not reproduce it (docs/plan.md, section 2).
 */
export function leaveOut(claims: readonly Claim[], ids: Iterable<string>): DropResult {
  const files = new Set(claims.flatMap(claimFiles));
  const targets = [...new Set(ids)].flatMap((id) => {
    const target = targetOf(id, files);
    return target === undefined ? [] : [target];
  });
  // The items themselves first, so each declined item that left something out is named in the
  // effects (the lock keeps those ids); then what only named a declined script.
  const dropped = dropRefused(claims, targets);
  const named = dropNaming(
    dropped.claims,
    targets.filter((target) => target.source.type === 'file'),
  );
  return { claims: named.claims, effects: [...dropped.effects, ...named.effects] };
}
