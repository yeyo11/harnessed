/**
 * The machine-readable output of `--json` (schema/output.schema.json): one document per run, for
 * programs (Claudio, a library's CI, scripts) that read the plan, answer each executable item on
 * their own, and run the operation in a second call. The shapes here are the schema's; a change
 * that is not backward compatible raises `OUTPUT_SCHEMA`.
 */

import { collectItems, type ExecItem } from '../consent/items.js';
import type { Mode } from '../format/types.js';
import { unifiedDiff } from '../git/tree.js';
import { canonicalJson, sha256 } from '../lock/hash.js';
import type { FileState, NormalResolution } from '../modes/run.js';
import type {
  DeclineEffect,
  NewResult,
  OperationPlan,
  OperationResult,
  StarterCommand,
} from '../ops/index.js';
import type { ExecutableItem } from '../ops/items.js';

/** The version of the output format; a program refuses a higher one than it knows. */
export const OUTPUT_SCHEMA = 1;

export type OutputCommand = 'apply' | 'update' | 'remove' | 'new' | 'init';

export type OutputStatus =
  'planned' | 'written' | 'nothing-to-do' | 'needs-answers' | 'blocked' | 'declined' | 'error';

export type ErrorCode = 'usage' | 'refused' | 'consent' | 'plan-changed' | 'lock' | 'internal';

export type SourceJson =
  | { type: 'file'; path: string; executable: boolean; encoding: 'utf8' | 'base64'; data: string }
  | { type: 'value'; file: string; pointer: string; entry: boolean; value: unknown }
  | { type: 'command'; argv: string[] };

export interface DecliningJson {
  possible: boolean;
  reason?: string;
  /** Declining it stops the whole command (`create` stops `new`). */
  stops?: boolean;
  items: string[];
  files: DeclineEffect['files'];
}

export interface ItemJson {
  id: string;
  kind: string;
  harness: string;
  sha256: string;
  why?: string;
  content: string;
  source?: SourceJson;
  links: string[];
  declining?: DecliningJson;
}

export interface WriteJson {
  path: string;
  change: 'create' | 'modify' | 'delete';
  executable: boolean;
  before?: string;
  after?: string;
  claims: {
    claim: string;
    mode: Mode;
    harness: string;
    outcome: string;
    detail: string;
    attention: boolean;
  }[];
  diff?: string;
}

export interface PlanJson {
  op: OperationPlan['op'];
  subject: string;
  planHash: string;
  ok: boolean;
  steps: {
    action: string;
    harness: string;
    part: string;
    target: string;
    from?: string;
    to?: string;
    warnings: string[];
  }[];
  items: ItemJson[];
  declined: {
    id: string;
    kind: string;
    harness: string;
    sha256: string;
    why?: string;
    content: string;
    reason: string;
    because?: string;
  }[];
  writes: WriteJson[];
  decisions: {
    claim: string;
    mode: Mode;
    path: string;
    harness: string;
    detail: string;
    options: string[];
    chosen: string;
    defaulted: boolean;
  }[];
  conflicts: {
    claim: string;
    mode: Mode;
    path: string;
    harness: string;
    kind: string;
    detail: string;
    options: string[];
    merged?: string;
    values?: { base?: unknown; current?: unknown; next?: unknown };
  }[];
  stops: { harness: string; part: string; target: string; reason: string; detail: string }[];
  scripts: { id: string; harness: string; argv: string[]; cwd: string; sha256: string }[];
  warnings: string[];
}

export interface ResultJson {
  written: boolean;
  here: boolean;
  branch?: string;
  commit?: string;
  stat?: string;
  /** Every path written, the lock's included. */
  files: string[];
  /** The executable items left out because they were declined. */
  leftOut: string[];
  /** What the person should read: content of theirs kept, a file they deleted left deleted. */
  kept: { path: string; claim: string; detail: string }[];
  scripts: {
    id: string;
    harness: string;
    argv: string[];
    exitCode: number | null;
    signal: string | null;
    timedOut: boolean;
    stdout: string;
    stderr: string;
  }[];
  unreviewed: string[];
  /** new, init: the first commit, when the engine made the repository. */
  firstCommit?: string;
}

export interface CreateJson {
  id: 'create';
  kind: 'create';
  harness: string;
  version: string;
  sha256: string;
  argv: string[];
  content: string;
  why?: string;
  network: boolean;
  expects: string[];
  dir: string;
  /** True when `create` ran in this call; false on a dry run, a decline, or a resume. */
  ran: boolean;
  resumed: boolean;
  exitCode?: number | null;
  stdout?: string;
  stderr?: string;
  declining: DecliningJson;
}

export interface NeedsJson {
  /** Items with neither an accepted hash nor a decline: `--accept <id>=<sha256>` or `--decline <id>`. */
  answers: { id: string; sha256: string }[];
  /** The plan is not confirmed: `--yes`, or `--plan-hash <planHash>`. */
  confirmation: boolean;
}

export interface NextJson {
  /** What comes next: `create` runs (a dry run of `new`), or the apply of a created project. */
  after: 'create' | 'apply';
  /** The start of the command that goes on; the same --param, --library and --pm still apply. */
  command: string[];
  explanation: string;
}

export interface OutputDocument {
  schema: typeof OUTPUT_SCHEMA;
  /** apply, update, remove, new or init; in an error document, the command as it was typed. */
  command: string;
  status: OutputStatus;
  plan?: PlanJson;
  result?: ResultJson;
  create?: CreateJson;
  needs?: NeedsJson;
  next?: NextJson;
  error?: { code: ErrorCode; message: string };
}

export function serialize(document: OutputDocument): string {
  return `${JSON.stringify(document, null, 2)}\n`;
}

const strict = new TextDecoder('utf-8', { fatal: true });

/** Bytes as UTF-8 text when they are text, else base64, so the hash can be checked on them. */
function encodeBytes(bytes: Uint8Array): { encoding: 'utf8' | 'base64'; data: string } {
  if (!bytes.includes(0)) {
    try {
      return { encoding: 'utf8', data: strict.decode(bytes) };
    } catch {
      // Not UTF-8: base64 below.
    }
  }
  return { encoding: 'base64', data: Buffer.from(bytes).toString('base64') };
}

/** A value as the hash sees it: canonical JSON, with TOML dates and big integers tagged. */
function plainValue(value: unknown): unknown {
  return JSON.parse(canonicalJson(value));
}

function sourceJson(item: ExecItem): SourceJson {
  const source = item.source;
  switch (source.type) {
    case 'file':
      return {
        type: 'file',
        path: source.path,
        executable: source.executable,
        ...encodeBytes(source.bytes),
      };
    case 'value':
      return {
        type: 'value',
        file: source.path,
        pointer: source.pointer,
        entry: source.entry,
        value: plainValue(source.value),
      };
    case 'command':
      return { type: 'command', argv: [...source.argv] };
  }
}

function decliningJson(effect: DeclineEffect): DecliningJson {
  const out: DecliningJson = {
    possible: effect.possible,
    items: effect.items,
    files: effect.files,
  };
  if (effect.reason !== undefined) out.reason = effect.reason;
  return out;
}

export function itemJson(
  item: ExecutableItem,
  exec: ExecItem | undefined,
  effect: DeclineEffect | undefined,
): ItemJson {
  const out: ItemJson = {
    id: item.id,
    kind: item.kind,
    harness: item.harness,
    sha256: item.hash,
    content: item.content,
    links: exec === undefined ? [] : [...exec.links].sort(),
  };
  if (item.why !== undefined) out.why = item.why;
  if (exec !== undefined) out.source = sourceJson(exec);
  if (effect !== undefined) out.declining = decliningJson(effect);
  return out;
}

const answer = (resolution: NormalResolution | 'content'): string =>
  typeof resolution === 'string' ? resolution : 'content';

const hashOf = (state: FileState | undefined): string | undefined =>
  state === undefined ? undefined : sha256(state.content);

export async function planJson(
  plan: OperationPlan,
  effects: readonly DeclineEffect[] | undefined,
  withDiff: boolean,
): Promise<PlanJson> {
  // The same items the plan read, with their sources: the exact bytes, value or argv behind each.
  const exec = new Map(
    collectItems({ ...plan.consentInput, changes: plan.preview }).map((item) => [item.id, item]),
  );
  const effect = new Map((effects ?? []).map((e) => [e.id, e]));
  const writes: WriteJson[] = [];
  for (const change of plan.preview) {
    const write: WriteJson = {
      path: change.path,
      change:
        change.before === undefined ? 'create' : change.after === undefined ? 'delete' : 'modify',
      executable: change.after?.executable ?? false,
      claims: plan.outcomes
        .filter((o) => o.path === change.path)
        .map((o) => ({
          claim: o.claim,
          mode: o.mode,
          harness: o.harness,
          outcome: o.kind,
          detail: o.detail,
          attention: o.attention,
        })),
    };
    const before = hashOf(change.before);
    const after = hashOf(change.after);
    if (before !== undefined) write.before = before;
    if (after !== undefined) write.after = after;
    if (withDiff) {
      write.diff = await unifiedDiff(change.path, change.before?.content, change.after?.content);
    }
    writes.push(write);
  }
  return {
    op: plan.op,
    subject: plan.subject,
    planHash: plan.planHash,
    ok: plan.ok,
    steps: plan.steps.map((step) => ({
      action: step.action,
      harness: step.harness,
      part: step.part,
      target: step.target,
      ...(step.from === undefined ? {} : { from: step.from }),
      ...(step.to === undefined ? {} : { to: step.to }),
      warnings: step.warnings,
    })),
    items: plan.items
      .filter((item) => item.needsConsent)
      .map((item) => itemJson(item, exec.get(item.id), effect.get(item.id))),
    declined: plan.declined.map((item) => ({
      id: item.id,
      kind: item.kind,
      harness: item.harness,
      sha256: item.hash,
      ...(item.why === undefined ? {} : { why: item.why }),
      content: item.content,
      reason: item.reason,
      ...(item.because === undefined ? {} : { because: item.because }),
    })),
    writes,
    decisions: plan.decisions.map((d) => ({
      claim: d.claim,
      mode: d.mode,
      path: d.path,
      harness: d.harness,
      detail: d.detail,
      options: d.options.map(answer),
      chosen: answer(d.chosen),
      defaulted: d.defaulted,
    })),
    conflicts: plan.conflicts.map((c) => {
      const out: PlanJson['conflicts'][number] = {
        claim: c.claim,
        mode: c.mode,
        path: c.path,
        harness: c.harness,
        kind: c.kind,
        detail: c.detail,
        options: [...c.options],
      };
      if (c.merged !== undefined) out.merged = c.merged;
      if (c.values !== undefined) {
        // A value absent on one side (a key the team deleted) is left out, not written as null.
        const values: NonNullable<typeof out.values> = {};
        if (c.values.base !== undefined) values.base = plainValue(c.values.base);
        if (c.values.current !== undefined) values.current = plainValue(c.values.current);
        if (c.values.next !== undefined) values.next = plainValue(c.values.next);
        out.values = values;
      }
      return out;
    }),
    stops: plan.stops.map((s) => ({
      harness: s.harness,
      part: s.part,
      target: s.target,
      reason: s.stop.reason,
      detail: s.stop.detail,
    })),
    scripts: plan.scripts.map((s) => ({
      id: s.id,
      harness: s.harness,
      argv: [...s.command],
      cwd: s.cwd,
      sha256: s.hash,
    })),
    warnings: plan.warnings,
  };
}

export function resultJson(result: OperationResult, here: boolean): ResultJson {
  const out: ResultJson = {
    written: result.written,
    here,
    files: result.written ? result.plan.writes.map((change) => change.path) : [],
    leftOut: result.plan.declined.map((item) => item.id),
    kept: result.plan.outcomes
      .filter((o) => o.attention)
      .map((o) => ({ path: o.path, claim: o.claim, detail: o.detail })),
    scripts: result.scripts.map((run) => ({
      id: run.id,
      harness: run.harness,
      argv: [...run.command],
      exitCode: run.result.code,
      signal: run.result.signal,
      timedOut: run.result.timedOut,
      stdout: run.result.stdout,
      stderr: run.result.stderr,
    })),
    unreviewed: result.unreviewed ?? [],
  };
  if (result.committed !== undefined) {
    out.branch = result.committed.branch;
    out.commit = result.committed.commit;
    out.stat = result.committed.stat;
  }
  return out;
}

export function createJson(
  result: Pick<NewResult, 'dir' | 'item' | 'create' | 'resumed'> & { starter: StarterCommand },
): CreateJson {
  const out: CreateJson = {
    id: 'create',
    kind: 'create',
    harness: result.item.harness,
    version: result.starter.version,
    sha256: result.item.hash,
    argv: [...result.starter.argv],
    content: result.item.content,
    network: result.starter.network,
    expects: [...result.starter.expects],
    dir: result.dir,
    ran: result.create !== undefined,
    resumed: result.resumed === true,
    declining: { possible: true, stops: true, items: ['create'], files: [] },
  };
  if (result.item.why !== undefined) out.why = result.item.why;
  if (result.create !== undefined) {
    out.exitCode = result.create.code;
    out.stdout = result.create.stdout;
    out.stderr = result.create.stderr;
  }
  return out;
}
