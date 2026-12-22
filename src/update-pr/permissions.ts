/**
 * What an update changes in a harness's permissions manifest (docs/plan.md, section 6.1: "diffed
 * on update"), entry by entry, for the pull request's body.
 */

import type { HarnessSource, PermissionsManifest } from '../format/types.js';
import { canonicalJson } from '../lock/hash.js';

export interface PermissionChange {
  /** The manifest's category: `hooks`, `scripts`, `dependencies`, `ci`, … */
  category: string;
  /** What the entry is known by within its category: a script's id, a workflow's file, … */
  key: string;
  change: 'added' | 'removed' | 'changed';
  before?: unknown;
  after?: unknown;
}

export function permissionsOf(source: HarnessSource): PermissionsManifest | undefined {
  const file = source.get('permissions.json');
  if (file === undefined) return undefined;
  try {
    const data: unknown = JSON.parse(Buffer.from(file.bytes).toString('utf8'));
    return typeof data === 'object' && data !== null && !Array.isArray(data)
      ? (data as PermissionsManifest)
      : undefined;
  } catch {
    return undefined;
  }
}

type Keyed = Map<string, unknown>;

function byKey<T>(list: readonly T[] | undefined, key: (entry: T) => string): Keyed {
  return new Map((list ?? []).map((entry) => [key(entry), entry]));
}

/** `name@version` → name, version (the name may start with `@`, as npm scopes do). */
function splitDependency(text: string): [string, string] {
  const at = text.lastIndexOf('@');
  return at <= 0 ? [text, ''] : [text.slice(0, at), text.slice(at + 1)];
}

function categories(manifest: PermissionsManifest | undefined): Map<string, Keyed> {
  const m = manifest ?? {};
  const out = new Map<string, Keyed>([
    ['hooks', byKey(m.hooks, (h) => `${h.event} ${h.script}`)],
    ['scripts', byKey(m.scripts, (s) => s.id)],
    ['create', m.create === undefined ? new Map() : new Map([['create', m.create]])],
    ['ci', byKey(m.ci, (c) => c.file)],
    ['packageScripts', byKey(m.packageScripts, (s) => s)],
    ['settings', byKey(m.settings, (s) => s)],
    ['allow', byKey(m.allow, (s) => s)],
    ['files', byKey(m.files, (f) => f.path)],
    ['network', byKey(m.network, (s) => s)],
  ]);
  const dependencies: Keyed = new Map();
  for (const [ecosystem, list] of Object.entries(m.dependencies ?? {})) {
    for (const entry of list ?? []) {
      const [name, version] = splitDependency(entry);
      dependencies.set(`${ecosystem} ${name}`, version);
    }
  }
  out.set('dependencies', dependencies);
  return out;
}

/** Every entry added, removed or changed, in the manifest's category order, then by key. */
export function permissionChanges(
  before: PermissionsManifest | undefined,
  after: PermissionsManifest | undefined,
): PermissionChange[] {
  const old = categories(before);
  const next = categories(after);
  const changes: PermissionChange[] = [];
  for (const [category, entries] of next) {
    const previous = old.get(category) ?? new Map();
    const keys = [...new Set([...previous.keys(), ...entries.keys()])].sort();
    for (const key of keys) {
      const was = previous.get(key);
      const is = entries.get(key);
      if (was === undefined && is !== undefined) {
        changes.push({ category, key, change: 'added', after: is });
      } else if (was !== undefined && is === undefined) {
        changes.push({ category, key, change: 'removed', before: was });
      } else if (canonicalJson(was) !== canonicalJson(is)) {
        changes.push({ category, key, change: 'changed', before: was, after: is });
      }
    }
  }
  return changes;
}
