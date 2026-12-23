import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Part } from '../format/types.js';
import { SHA256_PATTERN, type Sha256 } from './hash.js';
import {
  LOCK_FILE,
  LOCK_VERSION,
  type LockApplication,
  type LockDeclinedRecord,
  type LockDroppedRecord,
  type LockExecRecord,
  type LockFileRecord,
  type Lockfile,
  type LockKeyRecord,
  type LockRoot,
  type LockSectionRecord,
  type LockSeedRecord,
  type LockSource,
  type ParamValue,
} from './types.js';

export class LockError extends Error {
  override readonly name = 'LockError';
}

export function emptyLock(renderer: number): Lockfile {
  return { lockVersion: LOCK_VERSION, renderer, applications: [], roots: [] };
}

// ---------------------------------------------------------------------------------------------
// Reading. The lock is written by the engine only, so anything unexpected is refused rather than
// guessed at: a wrong guess would make an update merge against the wrong base.

type Json = Record<string, unknown>;

function fail(where: string, message: string): never {
  throw new LockError(`${LOCK_FILE}: ${where} ${message}`);
}

function object(value: unknown, where: string, allowed: readonly string[]): Json {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail(where, 'must be an object.');
  }
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) fail(where, `has an unknown field "${key}".`);
  }
  return value as Json;
}

function string(value: unknown, where: string): string {
  if (typeof value !== 'string') fail(where, 'must be a string.');
  return value;
}

function optionalString(value: unknown, where: string): string | undefined {
  return value === undefined ? undefined : string(value, where);
}

function hash(value: unknown, where: string): Sha256 {
  const text = string(value, where);
  if (!SHA256_PATTERN.test(text)) fail(where, 'must be "sha256:" and 64 hex digits.');
  return text as Sha256;
}

function sha1(value: unknown, where: string): string {
  const text = string(value, where);
  if (!/^[0-9a-f]{40}$/.test(text)) fail(where, 'must be a full 40-character git SHA.');
  return text;
}

function trueFlag(value: unknown, where: string): true | undefined {
  if (value === undefined) return undefined;
  if (value !== true) fail(where, 'must be true when present.');
  return true;
}

function array<T>(value: unknown, where: string, item: (v: unknown, w: string) => T): T[] {
  if (!Array.isArray(value)) fail(where, 'must be an array.');
  return value.map((entry, index) => item(entry, `${where}[${index}]`));
}

function stringMap<T>(value: unknown, where: string, item: (v: unknown, w: string) => T) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail(where, 'must be an object.');
  }
  const out: Record<string, T> = {};
  for (const [key, entry] of Object.entries(value)) out[key] = item(entry, `${where}.${key}`);
  return out;
}

function withOptional<T extends object, K extends string, V>(
  target: T,
  key: K,
  value: V | undefined,
): T & Partial<Record<K, V>> {
  if (value !== undefined) (target as Record<string, unknown>)[key] = value;
  return target;
}

function readSource(value: unknown, where: string): LockSource {
  const o = object(value, where, ['library', 'path', 'commit', 'tree']);
  return {
    library: string(o.library, `${where}.library`),
    path: string(o.path, `${where}.path`),
    commit: sha1(o.commit, `${where}.commit`),
    tree: sha1(o.tree, `${where}.tree`),
  };
}

function readFileRecord(value: unknown, where: string): LockFileRecord {
  const o = object(value, where, ['path', 'mode', 'base', 'executable', 'stub', 'link']);
  if (o.mode !== 'owned' && o.mode !== 'extends')
    fail(`${where}.mode`, 'must be owned or extends.');
  const record: LockFileRecord = {
    path: string(o.path, `${where}.path`),
    mode: o.mode,
    base: hash(o.base, `${where}.base`),
  };
  withOptional(record, 'executable', trueFlag(o.executable, `${where}.executable`));
  withOptional(record, 'stub', optionalString(o.stub, `${where}.stub`));
  withOptional(record, 'link', optionalString(o.link, `${where}.link`));
  if (record.mode === 'owned' && (record.stub !== undefined || record.link !== undefined)) {
    fail(where, 'is owned, so it cannot have a stub or a link.');
  }
  return record;
}

function readSectionRecord(value: unknown, where: string): LockSectionRecord {
  const o = object(value, where, ['file', 'id', 'base', 'created']);
  const id = string(o.id, `${where}.id`);
  if (!/^[^#]+#[^#]+$/.test(id)) fail(`${where}.id`, 'must be "<harness>#<section>".');
  const record: LockSectionRecord = {
    file: string(o.file, `${where}.file`),
    id,
    base: hash(o.base, `${where}.base`),
  };
  return withOptional(record, 'created', trueFlag(o.created, `${where}.created`));
}

function pointer(value: unknown, where: string): string {
  const text = string(value, where);
  if (text !== '' && !text.startsWith('/')) fail(where, 'must be a JSON Pointer.');
  return text;
}

function readKeyRecord(value: unknown, where: string): LockKeyRecord {
  const o = object(value, where, ['file', 'pointer', 'base', 'created', 'shared']);
  const record: LockKeyRecord = {
    file: string(o.file, `${where}.file`),
    pointer: pointer(o.pointer, `${where}.pointer`),
    base: hash(o.base, `${where}.base`),
  };
  if (record.pointer === '') fail(`${where}.pointer`, 'cannot own the whole file.');
  if (o.created !== undefined) {
    const created = pointer(o.created, `${where}.created`);
    if (!isAncestorOrSelf(created, record.pointer)) {
      fail(`${where}.created`, `must be "${record.pointer}" or one of its parents.`);
    }
    record.created = created;
  }
  if (o.shared !== undefined) record.shared = array(o.shared, `${where}.shared`, hash);
  return record;
}

function isAncestorOrSelf(ancestor: string, pointerText: string): boolean {
  return ancestor === pointerText || pointerText.startsWith(`${ancestor}/`);
}

function readSeedRecord(value: unknown, where: string): LockSeedRecord {
  const o = object(value, where, ['path', 'written']);
  return { path: string(o.path, `${where}.path`), written: hash(o.written, `${where}.written`) };
}

function readExecRecord(value: unknown, where: string): LockExecRecord {
  const o = object(value, where, ['id', 'hash']);
  return { id: string(o.id, `${where}.id`), hash: hash(o.hash, `${where}.hash`) };
}

function readDeclinedRecord(value: unknown, where: string): LockDeclinedRecord {
  const o = object(value, where, ['id', 'hash', 'onlyFor']);
  const record: LockDeclinedRecord = {
    id: string(o.id, `${where}.id`),
    hash: hash(o.hash, `${where}.hash`),
  };
  return withOptional(record, 'onlyFor', optionalString(o.onlyFor, `${where}.onlyFor`));
}

function readDropped(value: unknown, where: string): LockDroppedRecord {
  const o = object(value, where, ['claim', 'reason', 'by']);
  if (o.reason !== 'skipped' && o.reason !== 'overridden') {
    fail(`${where}.reason`, 'must be skipped or overridden.');
  }
  const record: LockDroppedRecord = { claim: string(o.claim, `${where}.claim`), reason: o.reason };
  return withOptional(record, 'by', optionalString(o.by, `${where}.by`));
}

function paramValue(value: unknown, where: string): ParamValue {
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isInteger(value)) return value;
  fail(where, 'must be a string, a boolean or an integer.');
}

function part(value: unknown, where: string): Part {
  if (value !== 'root' && value !== 'package') fail(where, 'must be root or package.');
  return value;
}

function readApplication(value: unknown, where: string): LockApplication {
  const o = object(value, where, [
    'harness',
    'version',
    'part',
    'target',
    'source',
    'params',
    'adapters',
    'files',
    'sections',
    'keys',
    'seeds',
    'exec',
    'dropped',
    'declined',
  ]);
  const application: LockApplication = {
    harness: string(o.harness, `${where}.harness`),
    version: string(o.version, `${where}.version`),
    part: part(o.part, `${where}.part`),
    target: string(o.target, `${where}.target`),
    source: readSource(o.source, `${where}.source`),
    params: stringMap(o.params, `${where}.params`, paramValue),
    adapters: stringMap(o.adapters, `${where}.adapters`, string),
    files: array(o.files, `${where}.files`, readFileRecord),
    sections: array(o.sections, `${where}.sections`, readSectionRecord),
    keys: array(o.keys, `${where}.keys`, readKeyRecord),
    seeds: array(o.seeds, `${where}.seeds`, readSeedRecord),
    exec: array(o.exec, `${where}.exec`, readExecRecord),
  };
  if (o.dropped !== undefined) {
    application.dropped = array(o.dropped, `${where}.dropped`, readDropped);
  }
  if (o.declined !== undefined) {
    application.declined = array(o.declined, `${where}.declined`, readDeclinedRecord);
  }
  return application;
}

function readRoot(value: unknown, where: string): LockRoot {
  const o = object(value, where, ['harness', 'for']);
  return {
    harness: string(o.harness, `${where}.harness`),
    for: array(o.for, `${where}.for`, string),
  };
}

/** Parses and checks a lockfile; a higher `lockVersion` is refused, never rewritten. */
export function parseLock(text: string): Lockfile {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (error) {
    throw new LockError(
      `${LOCK_FILE} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const o = object(data, 'the top level', ['lockVersion', 'renderer', 'applications', 'roots']);
  if (typeof o.lockVersion !== 'number' || !Number.isInteger(o.lockVersion)) {
    fail('lockVersion', 'must be an integer.');
  }
  if (o.lockVersion > LOCK_VERSION) {
    throw new LockError(
      `${LOCK_FILE} has lockVersion ${o.lockVersion}, newer than this engine reads (${LOCK_VERSION}); update harnessed. The lock was left as it is.`,
    );
  }
  if (o.lockVersion !== LOCK_VERSION) fail('lockVersion', `must be ${LOCK_VERSION}.`);
  if (typeof o.renderer !== 'number' || !Number.isInteger(o.renderer) || o.renderer < 1) {
    fail('renderer', 'must be a positive integer.');
  }
  const lock: Lockfile = {
    lockVersion: LOCK_VERSION,
    renderer: o.renderer,
    applications: array(o.applications, 'applications', readApplication),
    roots: array(o.roots, 'roots', readRoot),
  };
  const seen = new Set<string>();
  for (const application of lock.applications) {
    const key = applicationKey(application);
    if (seen.has(key)) {
      fail('applications', `holds ${describeApplication(application)} twice.`);
    }
    seen.add(key);
  }
  return lock;
}

/** Reads the lock at a repository root; a repository without one has an empty lock. */
export async function readLock(root: string, renderer: number): Promise<Lockfile> {
  let text: string;
  try {
    text = await readFile(join(root, LOCK_FILE), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyLock(renderer);
    throw error;
  }
  return parseLock(text);
}

// ---------------------------------------------------------------------------------------------
// Writing: keys sorted at every level and every array in a fixed order, so equal locks are equal
// bytes, a diff shows only what changed, and two branches rarely touch the same lines.

const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function by<T>(...keys: ((item: T) => string)[]): (a: T, b: T) => number {
  return (a, b) => {
    for (const key of keys) {
      const order = compareText(key(a), key(b));
      if (order !== 0) return order;
    }
    return 0;
  };
}

function sortedKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedKeys);
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record)
        .filter((key) => record[key] !== undefined)
        .sort(compareText)
        .map((key) => [key, sortedKeys(record[key])]),
    );
  }
  return value;
}

export function applicationKey(application: Pick<LockApplication, 'harness' | 'part' | 'target'>) {
  return `${application.harness}\u0000${application.part}\u0000${application.target}`;
}

function describeApplication(application: Pick<LockApplication, 'harness' | 'part' | 'target'>) {
  return `${application.harness} (${application.part} part at "${application.target}")`;
}

/** The lock in canonical order, as a new value. */
export function normalizeLock(lock: Lockfile): Lockfile {
  const applications = lock.applications
    .map((application): LockApplication => {
      const normalized: LockApplication = {
        ...application,
        files: [...application.files].sort(by((f) => f.path)),
        sections: [...application.sections].sort(
          by(
            (s) => s.file,
            (s) => s.id,
          ),
        ),
        keys: [...application.keys]
          .map((k) => (k.shared === undefined ? k : { ...k, shared: [...k.shared].sort() }))
          .sort(
            by(
              (k) => k.file,
              (k) => k.pointer,
            ),
          ),
        seeds: [...application.seeds].sort(by((s) => s.path)),
        exec: [...application.exec].sort(by((e) => e.id)),
      };
      if (application.dropped === undefined || application.dropped.length === 0) {
        delete normalized.dropped;
      } else {
        normalized.dropped = [...application.dropped].sort(by((d) => d.claim));
      }
      if (application.declined === undefined || application.declined.length === 0) {
        delete normalized.declined;
      } else {
        normalized.declined = [...application.declined].sort(by((d) => d.id));
      }
      return normalized;
    })
    .sort(
      by(
        (a) => a.harness,
        (a) => a.part,
        (a) => a.target,
      ),
    );
  const roots = lock.roots
    .filter((root) => root.for.length > 0)
    .map((root) => ({ harness: root.harness, for: [...new Set(root.for)].sort(compareText) }))
    .sort(by((r) => r.harness));
  return { lockVersion: lock.lockVersion, renderer: lock.renderer, applications, roots };
}

export function serializeLock(lock: Lockfile): string {
  return `${JSON.stringify(sortedKeys(normalizeLock(lock)), null, 2)}\n`;
}

// ---------------------------------------------------------------------------------------------
// Edits, each returning a new lock.

export function findApplication(
  lock: Lockfile,
  key: Pick<LockApplication, 'harness' | 'part' | 'target'>,
): LockApplication | undefined {
  const wanted = applicationKey(key);
  return lock.applications.find((application) => applicationKey(application) === wanted);
}

/** Adds the application, or replaces the one with the same harness, part and target. */
export function putApplication(lock: Lockfile, application: LockApplication): Lockfile {
  const key = applicationKey(application);
  return {
    ...lock,
    applications: [
      ...lock.applications.filter((other) => applicationKey(other) !== key),
      application,
    ],
  };
}

export function deleteApplication(
  lock: Lockfile,
  key: Pick<LockApplication, 'harness' | 'part' | 'target'>,
): Lockfile {
  const wanted = applicationKey(key);
  return {
    ...lock,
    applications: lock.applications.filter((other) => applicationKey(other) !== wanted),
  };
}

/** Records that a package application at `target` uses the harness's root part. */
export function addRootUser(lock: Lockfile, harness: string, target: string): Lockfile {
  const existing = lock.roots.find((root) => root.harness === harness);
  const others = lock.roots.filter((root) => root.harness !== harness);
  const users = new Set(existing?.for ?? []);
  users.add(target);
  return { ...lock, roots: [...others, { harness, for: [...users].sort(compareText) }] };
}

/**
 * Drops `target` from the users of the harness's root part. `last` is true when no package uses it
 * any more, so the root part goes with this removal.
 */
export function removeRootUser(
  lock: Lockfile,
  harness: string,
  target: string,
): { lock: Lockfile; last: boolean } {
  const existing = lock.roots.find((root) => root.harness === harness);
  const others = lock.roots.filter((root) => root.harness !== harness);
  const users = (existing?.for ?? []).filter((user) => user !== target);
  return {
    lock: { ...lock, roots: users.length === 0 ? others : [...others, { harness, for: users }] },
    last: users.length === 0,
  };
}
