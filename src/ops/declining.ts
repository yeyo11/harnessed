/**
 * What declining each executable item of a plan would leave out, for a program that answers the
 * items on its own (`--json`). Each effect is found by planning again with that one item declined
 * as well, so it is exactly what the engine would do, links between items included (a declined
 * hook takes its script, a declined script the hook entries that run it).
 */

import { LOCK_FILE } from '../lock/types.js';
import { bytesEqual } from '../merge/merge-file.js';
import type { FileChange, FileState } from '../modes/run.js';
import {
  type OperationPlan,
  type OperationRequest,
  type PlanOptions,
  planOperation,
} from './plan.js';
import { OperationError } from './types.js';

export interface DeclineEffect {
  /** The item declined. */
  id: string;
  /** False when the item cannot be left out alone; `reason` says why, and it must be accepted. */
  possible: boolean;
  reason?: string;
  /** Every item that would be left out, the declined one included, sorted. */
  items: string[];
  /**
   * Files whose writing would change: `not-written` when the plan would leave the file as it is,
   * `changed` when it would write other content. The lock is left out: it always records a decline.
   */
  files: { path: string; effect: 'not-written' | 'changed' }[];
}

function sameState(a: FileState | undefined, b: FileState | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.executable === b.executable && bytesEqual(a.content, b.content);
}

function byPath(changes: readonly FileChange[]): Map<string, FileChange> {
  return new Map(changes.filter((c) => c.path !== LOCK_FILE).map((c) => [c.path, c]));
}

function fileEffects(
  before: readonly FileChange[],
  after: readonly FileChange[],
): DeclineEffect['files'] {
  const was = byPath(before);
  const now = byPath(after);
  const out: DeclineEffect['files'] = [];
  for (const path of [...new Set([...was.keys(), ...now.keys()])].sort()) {
    const a = was.get(path);
    const b = now.get(path);
    if (b === undefined) out.push({ path, effect: 'not-written' });
    else if (a === undefined || !sameState(a.after, b.after)) out.push({ path, effect: 'changed' });
  }
  return out;
}

/**
 * The effect of declining each item of `plan` that needs consent, besides what `options.declined`
 * already leaves out. `options` must read the same tree the plan was made over.
 */
export async function declineEffects(
  request: OperationRequest,
  options: PlanOptions,
  plan: OperationPlan,
): Promise<DeclineEffect[]> {
  const already = options.declined ?? new Set<string>();
  const wasDeclined = new Set(plan.declined.map((item) => item.id));
  const effects: DeclineEffect[] = [];
  for (const item of plan.items.filter((i) => i.needsConsent)) {
    let other: OperationPlan;
    try {
      other = await planOperation(request, {
        ...options,
        declined: new Set([...already, item.id]),
      });
    } catch (error) {
      if (!(error instanceof OperationError)) throw error;
      effects.push({ id: item.id, possible: false, reason: error.message, items: [], files: [] });
      continue;
    }
    const kept = new Set(other.items.map((i) => i.id));
    const items = new Set([
      ...plan.items.filter((i) => !kept.has(i.id)).map((i) => i.id),
      ...other.declined.filter((d) => !wasDeclined.has(d.id)).map((d) => d.id),
    ]);
    effects.push({
      id: item.id,
      possible: true,
      items: [...items].sort(),
      files: fileEffects(plan.preview, other.preview),
    });
  }
  return effects;
}
