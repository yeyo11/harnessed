/**
 * The executable claims an application holds, recorded in the lock's `exec` so `status` can tell
 * when one was edited by hand (docs/plan.md, section 4.4). What a person is asked to accept is not
 * computed here: the plan reads it from what it really writes, through the consent module (E5).
 */

import type { ExecItemKind } from '../consent/items.js';
import {
  EXECUTABLE_SETTINGS_POINTERS,
  executableFileKind,
  isToolSettingsFile,
  pointerWithin,
} from '../format/executables.js';
import { canonicalJson, hashValue, type Sha256, sha256 } from '../lock/hash.js';
import type { LockExecRecord } from '../lock/types.js';
import { type Claim, normalizeBlock } from '../modes/claims.js';

export type ItemKind =
  'file' | 'section' | 'settings' | 'package-script' | 'dependency' | 'script' | 'create';

export interface ExecutableItem {
  /** As the consent module names them (`file:<path>`, `allow-rule:<file>#<rule>`, `script:<id>`…). */
  id: string;
  kind: ItemKind | ExecItemKind;
  harness: string;
  /** What runs, as a person should read it: the file's text, the value as JSON, the argv. */
  content: string;
  hash: Sha256;
  why?: string;
  /** False when the lock already holds this id with this hash: an update need not ask again. */
  needsConsent: boolean;
}

function basename(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

function contentText(bytes: Uint8Array): string {
  const text = Buffer.from(bytes).toString('utf8');
  return text.includes('\u0000') ? `(binary, ${bytes.length} bytes)` : text;
}

/** The pointer is at or under `ancestor`, or holds it: either way its value can carry what runs. */
function touches(pointer: string, ancestor: string): boolean {
  return pointerWithin(pointer, ancestor) || pointerWithin(ancestor, pointer);
}

function keyKind(file: string, pointer: string): ItemKind | undefined {
  if (isToolSettingsFile(file)) {
    return EXECUTABLE_SETTINGS_POINTERS.some((p) => touches(pointer, p)) ? 'settings' : undefined;
  }
  const name = basename(file);
  if (name === 'package.json') {
    if (touches(pointer, '/scripts')) return 'package-script';
    const groups = [
      '/dependencies',
      '/devDependencies',
      '/optionalDependencies',
      '/peerDependencies',
    ];
    if (groups.some((group) => touches(pointer, group))) return 'dependency';
    return undefined;
  }
  if (name === 'Cargo.toml') {
    const groups = [
      '/dependencies',
      '/dev-dependencies',
      '/build-dependencies',
      '/workspace/dependencies',
      '/target',
    ];
    return groups.some((group) => touches(pointer, group)) ? 'dependency' : undefined;
  }
  return undefined;
}

/** The executable items among one application's claims. */
export function claimItems(
  harness: string,
  claims: readonly Claim[],
): Omit<ExecutableItem, 'needsConsent'>[] {
  const items: Omit<ExecutableItem, 'needsConsent'>[] = [];
  const file = (path: string, bytes: Uint8Array, executable: boolean): void => {
    if (executableFileKind(path, bytes, executable) === undefined) return;
    items.push({
      id: `file:${path}`,
      kind: 'file',
      harness,
      content: contentText(bytes),
      hash: sha256(bytes),
    });
  };
  for (const claim of claims) {
    switch (claim.mode) {
      case 'owned':
      case 'seed':
        file(claim.path, claim.content, claim.executable);
        break;
      case 'extends':
        file(claim.basePath, claim.content, false);
        if (claim.stub !== undefined) file(claim.path, claim.stub, false);
        break;
      case 'section':
        if (executableFileKind(claim.file, undefined, false) !== undefined) {
          const block = normalizeBlock(claim.content);
          items.push({
            id: `section:${claim.file}#${claim.id}`,
            kind: 'section',
            harness,
            content: block,
            hash: sha256(block),
          });
        }
        break;
      case 'keys': {
        const kind = keyKind(claim.file, claim.pointer);
        if (kind !== undefined) {
          items.push({
            id: `key:${claim.file}#${claim.pointer}`,
            kind,
            harness,
            content: JSON.stringify(claim.value, null, 2),
            hash: hashValue(claim.value),
          });
        }
        break;
      }
    }
  }
  return items;
}

/** The hash of an argv, the content of a `script` or `create` item. */
export function commandHash(argv: readonly string[]): Sha256 {
  return sha256(canonicalJson(argv));
}

/** Marks the items the lock already accepted with the same content. */
export function withConsent(
  items: readonly Omit<ExecutableItem, 'needsConsent'>[],
  accepted: readonly LockExecRecord[] = [],
): ExecutableItem[] {
  const known = new Map(accepted.map((record) => [record.id, record.hash]));
  return items.map((item) => ({ ...item, needsConsent: known.get(item.id) !== item.hash }));
}
