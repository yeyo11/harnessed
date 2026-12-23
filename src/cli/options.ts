/**
 * Reading the command line: flags, repeated `key=value` options, and the harness reference.
 */

import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import type { PackageManager } from '../format/types.js';
import type { Resolution } from '../modes/run.js';

export class UsageError extends Error {
  override readonly name = 'UsageError';
}

const OPTIONS = {
  library: { type: 'string' },
  target: { type: 'string' },
  param: { type: 'string', multiple: true },
  resolve: { type: 'string', multiple: true },
  accept: { type: 'string', multiple: true },
  decline: { type: 'string', multiple: true },
  to: { type: 'string' },
  pm: { type: 'string' },
  'dry-run': { type: 'boolean' },
  here: { type: 'boolean' },
  yes: { type: 'boolean' },
  adopt: { type: 'boolean' },
  seeds: { type: 'boolean' },
  fetch: { type: 'boolean' },
  check: { type: 'boolean' },
  offline: { type: 'boolean' },
  'wait-days': { type: 'string' },
  namespace: { type: 'string' },
  name: { type: 'string' },
  maintainer: { type: 'string', multiple: true },
  diff: { type: 'boolean' },
  json: { type: 'boolean' },
  resume: { type: 'boolean' },
  'plan-hash': { type: 'string' },
  pr: { type: 'boolean' },
  host: { type: 'string' },
  repo: { type: 'string' },
  base: { type: 'string' },
  remote: { type: 'string' },
  'api-url': { type: 'string' },
  help: { type: 'boolean', short: 'h' },
} as const;

export interface Parsed {
  positionals: string[];
  library?: string;
  target?: string;
  params: Record<string, string>;
  resolutions: Map<string, Resolution>;
  accepted: Map<string, string>;
  /** Executable items to leave out, by id. */
  declined: Set<string>;
  to?: string;
  pm?: PackageManager;
  dryRun: boolean;
  here: boolean;
  yes: boolean;
  adopt: boolean;
  seeds: boolean;
  fetch: boolean;
  check: boolean;
  offline: boolean;
  waitDays?: number;
  namespace?: string;
  name?: string;
  maintainers: string[];
  diff: boolean;
  /** Print one JSON document (schema/output.schema.json) instead of text, and never ask. */
  json: boolean;
  /** new, init: `create` already ran into the directory; go on with the apply. */
  resume: boolean;
  /** The hash of the plan the caller read: the run is refused if the plan made now differs. */
  planHash?: string;
  /** update: open or refresh one pull request per harness instead of a local branch. */
  pr: boolean;
  host?: string;
  repo?: string;
  base?: string;
  remote?: string;
  apiUrl?: string;
  help: boolean;
}

function pairs(values: readonly string[] | undefined, flag: string): [string, string][] {
  return (values ?? []).map((value) => {
    const at = value.indexOf('=');
    if (at <= 0) throw new UsageError(`--${flag} takes key=value, not "${value}".`);
    return [value.slice(0, at), value.slice(at + 1)];
  });
}

const RESOLUTION = /^(.+?)=(ours|theirs|skip|replace|adopt|@.+)$/;

function resolution(value: string): [string, Resolution] {
  const match = RESOLUTION.exec(value);
  if (match === null) {
    throw new UsageError(
      `--resolve takes <path or claim>=ours|theirs|skip|replace|adopt|@<file with the merged content>, not "${value}".`,
    );
  }
  const [, key, answer] = match as unknown as [string, string, string];
  if (!answer.startsWith('@')) return [key, answer as Resolution];
  try {
    return [key, { content: new Uint8Array(readFileSync(answer.slice(1))) }];
  } catch {
    throw new UsageError(`Cannot read ${answer.slice(1)}, given to --resolve ${key}.`);
  }
}

const MANAGERS: readonly PackageManager[] = ['pnpm', 'npm', 'yarn', 'bun'];

function parse(argv: readonly string[]) {
  try {
    return parseArgs({ args: [...argv], options: OPTIONS, allowPositionals: true, strict: true });
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
}

export function parseOptions(argv: readonly string[]): Parsed {
  const values = parse(argv);
  const v = values.values;
  const pm = v.pm;
  if (pm !== undefined && !MANAGERS.includes(pm as PackageManager)) {
    throw new UsageError(`--pm must be one of ${MANAGERS.join(', ')}.`);
  }
  const accepted = new Map<string, string>();
  for (const value of v.accept ?? []) {
    const at = value.lastIndexOf('=');
    if (at <= 0 || !/^sha256:[0-9a-f]{64}$/.test(value.slice(at + 1))) {
      throw new UsageError(`--accept takes <item id>=sha256:<64 hex digits>, not "${value}".`);
    }
    accepted.set(value.slice(0, at), value.slice(at + 1));
  }
  const declined = new Set<string>();
  for (const id of v.decline ?? []) {
    if (id === '' || /^sha256:[0-9a-f]{64}$/.test(id.slice(id.lastIndexOf('=') + 1))) {
      throw new UsageError(`--decline takes the id of an item, without a hash, not "${id}".`);
    }
    if (accepted.has(id)) {
      throw new UsageError(`${id} is both accepted and declined; give one answer.`);
    }
    declined.add(id);
  }
  const parsed: Parsed = {
    positionals: values.positionals,
    params: Object.fromEntries(pairs(v.param, 'param')),
    resolutions: new Map((v.resolve ?? []).map(resolution)),
    accepted,
    declined,
    dryRun: v['dry-run'] === true,
    here: v.here === true,
    yes: v.yes === true,
    adopt: v.adopt === true,
    seeds: v.seeds === true,
    fetch: v.fetch === true,
    check: v.check === true,
    offline: v.offline === true,
    maintainers: v.maintainer ?? [],
    diff: v.diff === true,
    json: v.json === true,
    resume: v.resume === true,
    pr: v.pr === true,
    help: v.help === true,
  };
  if (v.library !== undefined) parsed.library = v.library;
  if (v.target !== undefined) parsed.target = v.target;
  if (v.to !== undefined) parsed.to = v.to;
  if (v.namespace !== undefined) parsed.namespace = v.namespace;
  if (v.name !== undefined) parsed.name = v.name;
  if (v.host !== undefined) parsed.host = v.host;
  if (v.repo !== undefined) parsed.repo = v.repo;
  if (v.base !== undefined) parsed.base = v.base;
  if (v.remote !== undefined) parsed.remote = v.remote;
  if (v['api-url'] !== undefined) parsed.apiUrl = v['api-url'];
  if (v['plan-hash'] !== undefined) {
    if (!/^sha256:[0-9a-f]{64}$/.test(v['plan-hash'])) {
      throw new UsageError(`--plan-hash takes sha256:<64 hex digits>, not "${v['plan-hash']}".`);
    }
    parsed.planHash = v['plan-hash'];
  }
  if (v['wait-days'] !== undefined) {
    const days = Number(v['wait-days']);
    if (!/^\d+$/.test(v['wait-days']) || days > 365) {
      throw new UsageError('--wait-days takes a whole number of days from 0 to 365.');
    }
    parsed.waitDays = days;
  }
  if (pm !== undefined) parsed.pm = pm as PackageManager;
  return parsed;
}

/** `public/react-vite@1.2.0` → id and version. */
export function harnessRef(
  text: string | undefined,
  command: string,
): { id: string; version?: string } {
  if (text === undefined)
    throw new UsageError(`${command} needs a harness, as <namespace>/<name>[@version].`);
  const at = text.indexOf('@');
  const id = at === -1 ? text : text.slice(0, at);
  if (!/^[a-z0-9]+(-[a-z0-9]+)*\/[a-z0-9]+(-[a-z0-9]+)*$/.test(id)) {
    throw new UsageError(
      `"${text}" is not a harness: write <namespace>/<name>[@version], as public/react-vite.`,
    );
  }
  return at === -1 ? { id } : { id, version: text.slice(at + 1) };
}
