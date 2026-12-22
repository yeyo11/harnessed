/**
 * Claims: what one application of a harness writes, already rendered and placed at repository
 * paths (docs/plan.md, section 1.4). E4 builds them from the renderer and the adapters; this module
 * decides what each ownership mode does with them.
 */

import { posix } from 'node:path';
import { hashValue, type Sha256, sha256 } from '../lock/hash.js';

export interface OwnedClaim {
  mode: 'owned';
  path: string;
  content: Uint8Array;
  executable: boolean;
}

export interface SeedClaim {
  mode: 'seed';
  path: string;
  content: Uint8Array;
  executable: boolean;
}

export interface SectionClaim {
  mode: 'section';
  file: string;
  /** `<harness>#<section>`, the text the markers carry. */
  id: string;
  /** The block's lines, without markers. */
  content: string;
}

export interface KeysClaim {
  mode: 'keys';
  file: string;
  /** JSON Pointer; an array value is owned entry by entry, by value. */
  pointer: string;
  value: unknown;
}

export interface ExtendsClaim {
  mode: 'extends';
  /** The team's config, which extends the base (seeded from `stub` when absent). */
  path: string;
  /** Where the base goes: an owned file under `.harnessed/` (see {@link extendsLayout}). */
  basePath: string;
  content: Uint8Array;
  stub?: Uint8Array;
  /** The value to put in the config's `extends` so that it extends the base. */
  link: string;
}

export type Claim = OwnedClaim | SeedClaim | SectionClaim | KeysClaim | ExtendsClaim;

/**
 * The stable id of a claim, used for resolutions, decisions and `dropped` records: the path for
 * whole files, `<file>#<harness>#<section>` for sections, `<file>#<pointer>` for keys.
 */
export function claimId(claim: Claim): string {
  switch (claim.mode) {
    case 'owned':
    case 'seed':
      return claim.path;
    case 'extends':
      return claim.basePath;
    case 'section':
      return `${claim.file}#${claim.id}`;
    case 'keys':
      return `${claim.file}#${claim.pointer}`;
  }
}

/** The id of the "add the base to the config's `extends`" decision of an extends claim. */
export function extendsLinkId(claim: ExtendsClaim): string {
  return `${claim.path}#/extends`;
}

/** The file a claim writes into. */
export function claimFile(claim: Claim): string {
  switch (claim.mode) {
    case 'owned':
    case 'seed':
    case 'extends':
      return claim.path;
    case 'section':
    case 'keys':
      return claim.file;
  }
}

/** Section content as the lock hashes it: LF line ends, and a final line end when not empty. */
export function normalizeBlock(content: string): string {
  const lf = content.replaceAll('\r\n', '\n');
  return lf === '' || lf.endsWith('\n') ? lf : `${lf}\n`;
}

/** The hash the lock records as the claim's base. Seeds have none: they are never merged. */
export function baseHash(claim: Exclude<Claim, SeedClaim>): Sha256 {
  switch (claim.mode) {
    case 'owned':
    case 'extends':
      return sha256(claim.content);
    case 'section':
      return sha256(normalizeBlock(claim.content));
    case 'keys':
      return hashValue(claim.value);
  }
}

/**
 * Where an `extends` claim puts its base and what its config's `extends` names: the base sits under
 * `<target>/.harnessed/<harness id>/` at the config's own relative path, and the link is relative
 * to the config's directory, as `extends` in `tsconfig.json` and `biome.json` is.
 */
export function extendsLayout(input: { target: string; harness: string; path: string }): {
  path: string;
  basePath: string;
  link: string;
} {
  const target = input.target === '.' ? '' : input.target;
  const path = posix.join(target, input.path);
  const basePath = posix.join(target, '.harnessed', input.harness, input.path);
  const relative = posix.relative(posix.dirname(path), basePath);
  return { path, basePath, link: relative.startsWith('../') ? relative : `./${relative}` };
}
