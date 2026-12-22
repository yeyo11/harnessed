/**
 * Composition (docs/plan.md, section 1.4): the `requires` closure, `conflicts`, and the order in
 * which harnesses are applied, topological over `requires` and `after`, ties broken by id. A cycle
 * is an error that names it.
 */

import type { HarnessManifest } from '../format/types.js';
import type { Lockfile } from '../lock/types.js';
import { maxSatisfying, satisfies } from './semver.js';
import { type HarnessProvider, type LoadedHarness, OperationError } from './types.js';

export interface Requested {
  id: string;
  version?: string;
}

/**
 * The harnesses an apply brings in: the requested ones and, transitively, what they require and
 * the repository does not already have. A requirement already applied must satisfy its range.
 */
export async function requiresClosure(
  provider: HarnessProvider,
  requested: readonly Requested[],
  lock: Lockfile,
): Promise<LoadedHarness[]> {
  const chosen = new Map<string, LoadedHarness>();
  const queue: LoadedHarness[] = [];
  for (const request of requested) {
    if (chosen.has(request.id)) continue;
    const loaded = await provider.resolve(request.id, request.version);
    chosen.set(request.id, loaded);
    queue.push(loaded);
  }
  while (queue.length > 0) {
    const current = queue.shift() as LoadedHarness;
    for (const requirement of current.manifest.requires ?? []) {
      const by = `${current.manifest.id} requires ${requirement.id} ${requirement.range}`;
      const picked = chosen.get(requirement.id);
      if (picked !== undefined) {
        if (satisfies(picked.manifest.version, requirement.range) !== true) {
          throw new OperationError(
            `${by}, but version ${picked.manifest.version} is the one chosen.`,
          );
        }
        continue;
      }
      const applied = lock.applications.find((app) => app.harness === requirement.id);
      if (applied !== undefined) {
        if (satisfies(applied.version, requirement.range) !== true) {
          throw new OperationError(
            `${by}, but version ${applied.version} is applied; update it first.`,
          );
        }
        continue;
      }
      const version = maxSatisfying(await provider.versions(requirement.id), requirement.range);
      if (version === undefined) {
        throw new OperationError(`${by}, and the library has no version in that range.`);
      }
      const loaded = await provider.resolve(requirement.id, version);
      chosen.set(requirement.id, loaded);
      queue.push(loaded);
    }
  }
  return [...chosen.values()];
}

/** Refuses a pair where either side lists the other in `conflicts`. */
export function checkConflicts(
  manifests: readonly HarnessManifest[],
  appliedIds: readonly string[] = [],
): void {
  const ids = new Set([...manifests.map((m) => m.id), ...appliedIds]);
  for (const manifest of manifests) {
    for (const other of manifest.conflicts ?? []) {
      if (other !== manifest.id && ids.has(other)) {
        const where = appliedIds.includes(other) ? ', which is applied here' : '';
        throw new OperationError(
          `${manifest.id} conflicts with ${other}${where}; they cannot be applied together.`,
        );
      }
    }
  }
}

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The order to apply `manifests` in: what a harness requires, and what it lists in `after`, comes
 * first when both are in the set. Kahn's algorithm, always taking the smallest id that is ready, so
 * the order is the same on every machine.
 */
export function compositionOrder<T extends { manifest: HarnessManifest }>(
  items: readonly T[],
): T[] {
  const byId = new Map(items.map((item) => [item.manifest.id, item]));
  const before = new Map<string, Set<string>>();
  for (const [id, item] of byId) {
    const deps = new Set<string>();
    for (const requirement of item.manifest.requires ?? []) {
      if (byId.has(requirement.id) && requirement.id !== id) deps.add(requirement.id);
    }
    for (const other of item.manifest.after ?? [])
      if (byId.has(other) && other !== id) deps.add(other);
    before.set(id, deps);
  }
  const order: T[] = [];
  const done = new Set<string>();
  while (done.size < byId.size) {
    const ready = [...byId.keys()]
      .filter((id) => !done.has(id) && [...(before.get(id) ?? [])].every((dep) => done.has(dep)))
      .sort(byText);
    const next = ready[0];
    if (next === undefined)
      throw new OperationError(`The harnesses form a cycle: ${findCycle(before, done)}.`);
    done.add(next);
    order.push(byId.get(next) as T);
  }
  return order;
}

function findCycle(before: Map<string, Set<string>>, done: Set<string>): string {
  const left = [...before.keys()].filter((id) => !done.has(id)).sort(byText);
  // Every id left waits on another id left, so walking "waits on" from any of them must repeat.
  const path: string[] = [];
  let current = left[0] as string;
  while (!path.includes(current)) {
    path.push(current);
    current = [...(before.get(current) ?? [])]
      .filter((dep) => !done.has(dep))
      .sort(byText)[0] as string;
  }
  const cycle = path.slice(path.indexOf(current));
  // Shown in application order: each one comes after the one before it.
  return [...cycle, current].reverse().join(' → ');
}
