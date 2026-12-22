/**
 * Leaving refused items out (docs/plan.md, section 6.3: "a refused item is not written"). The
 * operation takes the claims back, without what the person refused, and plans again; the new plan
 * then holds only accepted items, which {@link guardWrites} checks before writing.
 */

import { pointerWithin } from '../format/executables.js';
import { valuesEqual } from '../lock/hash.js';
import { type Claim, claimId } from '../modes/claims.js';
import { isRecord } from '../modes/editors/structured.js';
import { pointerSegments } from '../validate/modes.js';
import type { ExecItem } from './items.js';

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
 * The claims without the refused items. A file item, or any item inside a file written whole or
 * by section, leaves out every claim on that file; an item inside a `keys` value leaves out the
 * claim, or only the refused member or array entry when the claim owns a parent of it. In an
 * update (`base` given, the old version's claims), what is left out keeps its previous version
 * instead of being removed.
 */
export function dropRefused(
  claims: readonly Claim[],
  refused: readonly ExecItem[],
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
