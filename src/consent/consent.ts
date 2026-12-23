/**
 * Consent bound to content (docs/plan.md, section 6.3). The caller accepts items by id and hash;
 * the engine writes or runs an executable item only when the hash it computes again from the
 * content equals an accepted one. There is no "accept all": each item is accepted on its own.
 */

import { canonicalJson, SHA256_PATTERN, type Sha256, sha256 } from '../lock/hash.js';
import type { LockExecRecord } from '../lock/types.js';
import type { FileChange } from '../modes/run.js';
import {
  type CollectInput,
  collectItems,
  type ExecItem,
  foldChanges,
  forbiddenWrites,
  hashSource,
  quoteArg,
} from './items.js';

/** Accepted hashes by item id. */
export type Consents = ReadonlyMap<string, string>;

export class ConsentError extends Error {
  override readonly name = 'ConsentError';
  constructor(
    message: string,
    /** The items that stopped the operation; empty for a malformed consent or a forbidden write. */
    readonly items: readonly ExecItem[] = [],
  ) {
    super(message);
  }
}

/**
 * One `--accept <id>=<sha256>` value. The id is everything before the last `=`: a hash has none,
 * and an allowed command may (`Bash(pnpm test --reporter=dot)`).
 */
export function parseAccept(text: string): { id: string; hash: Sha256 } {
  const at = text.lastIndexOf('=');
  const id = at === -1 ? '' : text.slice(0, at);
  const hash = at === -1 ? '' : text.slice(at + 1);
  if (id === '' || !SHA256_PATTERN.test(hash)) {
    throw new ConsentError(
      `"${text}" is not a consent; write it as <item id>=sha256:<64 hex digits>, as the plan shows it.`,
    );
  }
  return { id, hash: hash as Sha256 };
}

/** Consents from `--accept` values or from records; one id accepted with two hashes is refused. */
export function consentsFrom(
  entries: Iterable<string | { id: string; hash: string }>,
): Map<string, Sha256> {
  const out = new Map<string, Sha256>();
  for (const entry of entries) {
    const { id, hash } =
      typeof entry === 'string' ? parseAccept(entry) : parseAccept(`${entry.id}=${entry.hash}`);
    const existing = out.get(id);
    if (existing !== undefined && existing !== hash) {
      throw new ConsentError(`"${id}" is accepted with two different hashes; accept it once.`);
    }
    out.set(id, hash);
  }
  return out;
}

/** The hash of an item, computed from its content; an item whose `hash` field lies is refused. */
export function verifiedHash(item: ExecItem): Sha256 {
  const hash = hashSource(item.source);
  if (hash !== item.hash) {
    throw new ConsentError(
      `The item "${item.id}" does not match its own content; the plan was changed after it was made.`,
      [item],
    );
  }
  return hash;
}

export type RefusalReason =
  /** The caller did not accept this id. */
  | 'not-accepted'
  /** The caller accepted the id with another hash: the content changed since it was shown. */
  | 'changed'
  /** An item it only works with was refused. */
  | 'linked';

export interface Refusal {
  item: ExecItem;
  reason: RefusalReason;
  /** Plain English. */
  detail: string;
}

export interface ConsentReview {
  accepted: ExecItem[];
  refused: Refusal[];
}

/** Sorts items into accepted and refused; a refusal spreads to every linked item. */
export function reviewConsent(items: readonly ExecItem[], consents: Consents): ConsentReview {
  const refused = new Map<string, Refusal>();
  for (const item of items) {
    const hash = verifiedHash(item);
    const accepted = consents.get(item.id);
    if (accepted === undefined) {
      refused.set(item.id, {
        item,
        reason: 'not-accepted',
        detail: `${item.id} was not accepted.`,
      });
    } else if (accepted !== hash) {
      refused.set(item.id, {
        item,
        reason: 'changed',
        detail: `${item.id} changed since it was accepted; it must be accepted again as it is now.`,
      });
    }
  }
  const byId = new Map(items.map((item) => [item.id, item]));
  const queue = [...refused.keys()];
  for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
    for (const linked of byId.get(id)?.links ?? []) {
      const item = byId.get(linked);
      if (item === undefined || refused.has(linked)) continue;
      refused.set(linked, {
        item,
        reason: 'linked',
        detail: `${linked} is left out with ${id}, which it only works with.`,
      });
      queue.push(linked);
    }
  }
  return {
    accepted: items.filter((item) => !refused.has(item.id)),
    refused: items.flatMap((item) => {
      const refusal = refused.get(item.id);
      return refusal === undefined ? [] : [refusal];
    }),
  };
}

/** The flag that accepts an item, ready to paste into a POSIX shell. */
export function acceptFlag(item: ExecItem): string {
  return `--accept ${quoteArg(`${item.id}=${item.hash}`)}`;
}

/** An item as the plan shows it: what it is, why, its content and how to accept it. */
export function describeItem(item: ExecItem): string {
  const lines = [item.summary];
  if (item.why !== undefined) lines.push(`Why: ${item.why}`);
  if (item.links.length > 0) lines.push(`Only together with: ${item.links.join(', ')}`);
  lines.push('', ...item.content.split('\n').map((line) => `    ${line}`), '');
  lines.push(`To accept: ${acceptFlag(item)}`);
  return lines.join('\n');
}

/**
 * Throws unless every item is accepted with its current hash. The last check before anything is
 * written or run: an operation that reaches it with a refused item stops whole.
 */
export function assertConsented(items: readonly ExecItem[], consents: Consents): void {
  const { refused } = reviewConsent(items, consents);
  if (refused.length === 0) return;
  const count = refused.length === 1 ? 'an executable item' : `${refused.length} executable items`;
  const lines = [`Nothing was written: ${count} not accepted.`];
  for (const { item, detail } of refused) lines.push(`  ${detail} ${acceptFlag(item)}`);
  throw new ConsentError(
    lines.join('\n'),
    refused.map((refusal) => refusal.item),
  );
}

/** Refuses a consent that both accepts and declines one item: which one was meant is unknown. */
export function assertDistinct(consents: Consents, declined: Iterable<string>): void {
  const both = [...new Set(declined)].filter((id) => consents.has(id)).sort();
  if (both.length > 0) {
    throw new ConsentError(
      `${both.join(', ')} ${both.length === 1 ? 'is' : 'are'} both accepted and declined; give one answer per item.`,
    );
  }
}

/**
 * The gate an operation calls with exactly what it is about to write and run: refuses what the
 * engine never writes, then any declined item that is still there (whatever was accepted), then
 * every item not accepted. Returns the items, for the lock's `exec`.
 */
export function guardWrites(
  input: CollectInput,
  consents: Consents,
  declined: ReadonlySet<string> = new Set(),
): ExecItem[] {
  const forbidden = forbiddenWrites(foldChanges(input.changes));
  if (forbidden.length > 0) {
    throw new ConsentError(['Nothing was written:', ...forbidden.map((f) => `  ${f}`)].join('\n'));
  }
  const items = collectItems(input);
  const writtenAnyway = items.filter((item) => declined.has(item.id));
  if (writtenAnyway.length > 0) {
    throw new ConsentError(
      [
        'Nothing was written: the plan still holds items that were declined.',
        ...writtenAnyway.map((item) => `  ${item.id}`),
      ].join('\n'),
      writtenAnyway,
    );
  }
  assertConsented(items, consents);
  return items;
}

/** The lock's `exec` records for an application's items, sorted by id. */
export function execRecords(items: readonly ExecItem[]): LockExecRecord[] {
  return items
    .map((item) => ({ id: item.id, hash: verifiedHash(item) }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function stateKey(state: FileChange['before']): [string, boolean] | null {
  return state === undefined ? null : [sha256(state.content), state.executable];
}

/**
 * The plan's hash, over every executable item and every file change (text files too), so a plan
 * that differs in any byte from the one the person saw has another hash. `context` is whatever
 * else the caller binds (the operation, the harness, the version), as plain JSON.
 */
export function planHash(input: {
  items: readonly ExecItem[];
  changes: readonly FileChange[];
  context?: unknown;
}): Sha256 {
  const items = input.items
    .map((item) => [item.id, verifiedHash(item)])
    .sort((a, b) => ((a[0] ?? '') < (b[0] ?? '') ? -1 : 1));
  const changes = input.changes
    .map((change, index) => ({ change, index }))
    .sort((a, b) =>
      a.change.path < b.change.path ? -1 : a.change.path > b.change.path ? 1 : a.index - b.index,
    )
    .map(({ change }) => [change.path, stateKey(change.before), stateKey(change.after)]);
  return sha256(canonicalJson({ plan: 1, items, changes, context: input.context ?? null }));
}
