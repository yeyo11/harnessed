/**
 * The executable items of an operation (docs/plan.md, sections 6.2 and 6.3) and the hash of the
 * whole plan. Each item has an id and the sha256 of its exact content; the operation refuses to
 * write or run one whose hash the caller did not accept. This is the operations' side of consent;
 * the consent task (E5) owns how a person is asked and may refine what counts.
 */

import {
  EXECUTABLE_SETTINGS_POINTERS,
  executableFileKind,
  isToolSettingsFile,
  pointerWithin,
} from '../format/executables.js';
import { canonicalJson, hashValue, type Sha256, sha256 } from '../lock/hash.js';
import type { LockExecRecord } from '../lock/types.js';
import { type Claim, normalizeBlock } from '../modes/claims.js';
import type { FileChange } from '../modes/run.js';

export type ItemKind =
  'file' | 'section' | 'settings' | 'package-script' | 'dependency' | 'script' | 'create';

export interface ExecutableItem {
  /** `file:<path>`, `section:<file>#<id>`, `key:<file>#<pointer>`, `script:<id>`, `create`. */
  id: string;
  kind: ItemKind;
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

/**
 * The hash of everything an operation would do: each file's content before and after, and each
 * executable item. Claudio shows a plan and passes its hash back; a plan that changed in between
 * is refused.
 */
export function planHash(
  op: string,
  writes: readonly FileChange[],
  items: readonly ExecutableItem[],
): Sha256 {
  return sha256(
    canonicalJson({
      op,
      writes: writes.map((change) => ({
        path: change.path,
        before:
          change.before === undefined
            ? null
            : [sha256(change.before.content), change.before.executable],
        after:
          change.after === undefined
            ? null
            : [sha256(change.after.content), change.after.executable],
      })),
      items: items.map((item) => [item.id, item.hash]),
    }),
  );
}
