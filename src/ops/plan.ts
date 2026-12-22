/**
 * Planning an operation (docs/plan.md, section 4): which applications it makes, updates or
 * removes, in composition order, each planned by its modes over the files the earlier ones leave,
 * with the claims of different harnesses checked against each other and the lock that results.
 * Reads only; atomic: one application that cannot be written makes the whole plan unwritable, and
 * then neither the files nor the lock change.
 */

import { posix } from 'node:path';
import { planHash as consentPlanHash } from '../consent/consent.js';
import {
  type CollectInput,
  type CommandInput,
  collectItems,
  type ExecItem,
  forbiddenWrites,
  ItemsError,
} from '../consent/items.js';
import { detectedFacts } from '../detect/detect.js';
import type { HarnessManifest, PackageManager, ParamSpec, Part } from '../format/types.js';
import { hashValue, type Sha256, sha256 } from '../lock/hash.js';
import {
  addRootUser,
  deleteApplication,
  emptyLock,
  findApplication,
  LockError,
  parseLock,
  putApplication,
  removeRootUser,
  serializeLock,
} from '../lock/lock.js';
import { LOCK_FILE, type LockApplication, type Lockfile, type ParamValue } from '../lock/types.js';
import type { MergeOptions } from '../merge/merge-file.js';
import { type Claim, claimFile, claimId } from '../modes/claims.js';
import { parseStructured } from '../modes/editors/structured.js';
import { decodeText, encodeText } from '../modes/editors/text.js';
import {
  type ApplicationPlan,
  ClaimsError,
  type PlanStop,
  planApply,
  planRemove,
  planUpdate,
} from '../modes/plan.js';
import {
  type Conflict,
  type Decision,
  type FileChange,
  type Outcome,
  type Resolution,
  ResolutionError,
} from '../modes/run.js';
import { createEnv } from '../render/env.js';
import { resolveParams } from '../render/params.js';
import { renderPart } from '../render/part.js';
import { RENDERER_VERSION } from '../render/template.js';
import { resolvePointer } from '../validate/modes.js';
import { fsReader, pathToRoot, type RepoReader } from '../workspace/reader.js';
import { detectWorkspace, type Workspace, type WorkspaceTarget } from '../workspace/workspace.js';
import { DEFAULT_ADAPTERS } from './adapters.js';
import {
  buildPart,
  checkOwnClaims,
  collide,
  describeHold,
  type Hold,
  holdsOf,
  partPlace,
  resolutionsFor,
} from './claims.js';
import { checkConflicts, compositionOrder, requiresClosure } from './compose.js';
import { diskReader, Overlay } from './files.js';
import { claimItems, commandHash, type ExecutableItem } from './items.js';
import { compareVersions, parseVersion } from './semver.js';
import { type Adapter, type HarnessProvider, type LoadedHarness, OperationError } from './types.js';

export interface ApplyRequest {
  op: 'apply';
  harness: string;
  version?: string;
  /** Repository-relative target; the root when absent. */
  target?: string;
  /** Answers for the named harness's parameters; strings are read by each parameter's type. */
  params?: Readonly<Record<string, unknown>>;
}

export interface UpdateRequest {
  op: 'update';
  /** Every applied harness when absent. */
  harness?: string;
  /** A version of the named harness; the latest when absent. */
  to?: string;
  params?: Readonly<Record<string, unknown>>;
  /**
   * When the applied version cannot be rendered again exactly, plan the update as an apply over the
   * current files (the two-way "adopt" of section 4.1) instead of stopping.
   */
  adopt?: boolean;
}

export interface RemoveRequest {
  op: 'remove';
  harness: string;
  target?: string;
  /** Also delete seeds still as they were written. */
  seeds?: boolean;
}

export type OperationRequest = ApplyRequest | UpdateRequest | RemoveRequest;
export type Op = OperationRequest['op'];

export interface PlanOptions {
  /** The tree to read: a temporary worktree at `HEAD`, or the person's directory with `--here`. */
  dir: string;
  provider: HarnessProvider;
  /** The adapters the intent goes through; the shipped ones (`agents-md`, `claude-code`) by default. */
  adapters?: readonly Adapter[];
  /** The package manager, when the repository does not say (a project `new` just created). */
  pm?: PackageManager;
  /** Answers to decisions and conflicts, by claim id or by path. */
  resolutions?: ReadonlyMap<string, Resolution>;
  merge?: MergeOptions;
}

export interface PlannedScript {
  id: string;
  harness: string;
  command: string[];
  /** Repository-relative directory it runs in. */
  cwd: string;
  hash: Sha256;
}

export interface ApplicationStep {
  action: Op;
  harness: string;
  part: Part;
  target: string;
  /** The version applied before the operation (update, remove). */
  from?: string;
  /** The version applied after it (apply, update). */
  to?: string;
  plan: ApplicationPlan;
  warnings: string[];
}

export interface OperationPlan {
  op: Op;
  /** The commit's subject. */
  subject: string;
  /** The `<op>-<name>` part of the branch name. */
  slug: string;
  steps: ApplicationStep[];
  /** True when every step can be written. */
  ok: boolean;
  /** Net changes, the lock's included; empty unless `ok`. */
  writes: FileChange[];
  /** The changes the plan would make, for the diff, even when it cannot be written. */
  preview: FileChange[];
  outcomes: (Outcome & { harness: string })[];
  decisions: (Decision & { harness: string })[];
  conflicts: (Conflict & { harness: string })[];
  stops: { harness: string; part: Part; target: string; stop: PlanStop }[];
  warnings: string[];
  /** Every executable item the writes and the scripts hold, each needing its accepted hash. */
  items: ExecutableItem[];
  /** Run after the files are written, in order, each with consent. */
  scripts: PlannedScript[];
  /**
   * What the gate before writing reads again: the writes, the scripts' argvs and the settings the
   * plan leaves alone. Executing recomputes the items from it and never trusts `items`.
   */
  consentInput: CollectInput;
  lock: { before: string | undefined; after: string };
  planHash: Sha256;
}

// ---------------------------------------------------------------------------------------------

interface Repo {
  dir: string;
  reader: RepoReader;
  workspace: Workspace;
  lock: Lockfile;
  lockText: string | undefined;
  projectName: string;
  pm: PackageManager | undefined;
}

async function openRepo(options: Pick<PlanOptions, 'dir' | 'pm'>): Promise<Repo> {
  const reader = fsReader(options.dir);
  const workspace = detectWorkspace(reader);
  const lockState = await diskReader(options.dir)(LOCK_FILE);
  const lockText = lockState === undefined ? undefined : decodeText(lockState.content);
  let lock: Lockfile;
  try {
    lock = lockText === undefined ? emptyLock(RENDERER_VERSION) : parseLock(lockText);
  } catch (error) {
    if (error instanceof LockError) throw new OperationError(error.message);
    throw error;
  }
  if (lockState !== undefined && lockText === undefined) {
    throw new OperationError(`${LOCK_FILE} is not UTF-8 text.`);
  }
  if (lock.renderer > RENDERER_VERSION) {
    throw new OperationError(
      `${LOCK_FILE} was written with renderer ${lock.renderer}, newer than this engine's (${RENDERER_VERSION}); update harnessed.`,
    );
  }
  const root = workspace.targets[0];
  return {
    dir: options.dir,
    reader,
    workspace,
    lock,
    lockText,
    projectName: root?.name ?? posix.basename(options.dir),
    pm: options.pm ?? workspace.packageManager,
  };
}

function targetAt(repo: Repo, path: string): WorkspaceTarget {
  const found = repo.workspace.targets.find((target) => target.path === path);
  if (found !== undefined) return found;
  // A package that left the workspace still has to be rendered as it was to be updated or removed.
  return {
    path,
    name: posix.basename(path),
    parts: ['package'],
    rootRel: pathToRoot(path),
    workspaces: [],
  };
}

function requireTarget(repo: Repo, path: string | undefined): WorkspaceTarget {
  const wanted = path === undefined ? '.' : posix.normalize(path).replace(/\/+$/, '') || '.';
  const found = repo.workspace.targets.find((target) => target.path === wanted);
  if (found === undefined) {
    const known = repo.workspace.targets.map((target) => target.path).join(', ');
    throw new OperationError(
      `"${wanted}" is not a target of this repository; the targets are: ${known}.`,
    );
  }
  return found;
}

/** Answers typed by each parameter's spec: `--param ci=true` gives a boolean to a boolean. */
export function coerceAnswers(
  specs: Readonly<Record<string, ParamSpec>> | undefined,
  answers: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(answers)) {
    const spec = specs?.[name];
    if (
      typeof value === 'string' &&
      spec?.type === 'boolean' &&
      (value === 'true' || value === 'false')
    ) {
      out[name] = value === 'true';
    } else if (typeof value === 'string' && spec?.type === 'integer' && /^-?\d+$/.test(value)) {
      out[name] = Number(value);
    } else {
      out[name] = value;
    }
  }
  return out;
}

interface Built {
  claims: Claim[];
  params: Record<string, ParamValue>;
  adapters: Record<string, string>;
  warnings: string[];
}

function render(
  repo: Repo,
  loaded: LoadedHarness,
  part: Part,
  target: WorkspaceTarget,
  answers: Readonly<Record<string, unknown>>,
  adapters: readonly Adapter[],
): Built {
  const { manifest } = loaded;
  const where = `${manifest.id} ${manifest.version} (${part} part at ${target.path})`;
  const resolved = resolveParams(manifest.params, coerceAnswers(manifest.params, answers));
  if (resolved.issues.length > 0) {
    throw new OperationError(
      `${where}:\n${resolved.issues.map((i) => `  ${i.message}`).join('\n')}`,
    );
  }
  const root = targetAt(repo, '.');
  const env = createEnv({
    part,
    params: resolved.values,
    projectName: repo.projectName,
    pm: repo.pm,
    target: { name: target.name, path: target.path, rootRel: target.rootRel },
    detected: detectedFacts(repo.reader, part === 'root' ? root : target),
  });
  const rendered = renderPart(loaded.source, manifest, env);
  if (rendered.issues.length > 0) {
    const lines = rendered.issues.map(
      (i) => `  ${i.file === undefined ? '' : `${i.file}: `}${i.message}`,
    );
    throw new OperationError(`${where} cannot be rendered:\n${lines.join('\n')}`);
  }
  const place = partPlace(part, target.path);
  const built = buildPart(
    manifest,
    rendered,
    { harness: manifest.id, part, target: target.path, base: place.base, rootRel: place.rootRel },
    adapters,
  );
  checkOwnClaims(manifest.id, built.claims);
  return {
    claims: built.claims,
    params: resolved.values,
    adapters: built.adapters,
    warnings: built.warnings,
  };
}

// ---------------------------------------------------------------------------------------------
// Claims held across applications.

interface Held {
  harness: string;
  /** The application key when it comes from the lock. */
  lockKey?: string;
  hold: Hold;
  id: string;
}

function lockHolds(app: LockApplication): Held[] {
  const dropped = new Set((app.dropped ?? []).map((d) => d.claim));
  const out: Held[] = [];
  const key = `${app.harness}\u0000${app.part}\u0000${app.target}`;
  const add = (hold: Hold, id: string): void => {
    if (!dropped.has(id)) out.push({ harness: app.harness, lockKey: key, hold, id });
  };
  for (const file of app.files) {
    add({ kind: 'file', path: file.path }, file.path);
    if (file.stub !== undefined) add({ kind: 'config', path: file.stub }, file.path);
  }
  for (const seed of app.seeds) add({ kind: 'file', path: seed.path }, seed.path);
  for (const section of app.sections) {
    add({ kind: 'section', file: section.file, id: section.id }, `${section.file}#${section.id}`);
  }
  for (const k of app.keys)
    add({ kind: 'key', file: k.file, pointer: k.pointer }, `${k.file}#${k.pointer}`);
  return out;
}

/** Takes a claim away from an applied application: its record goes, a `dropped` entry says why. */
function dropFromLock(app: LockApplication, id: string, by: string): LockApplication {
  return {
    ...app,
    files: app.files.filter((f) => f.path !== id),
    seeds: app.seeds.filter((s) => s.path !== id),
    sections: app.sections.filter((s) => `${s.file}#${s.id}` !== id),
    keys: app.keys.filter((k) => `${k.file}#${k.pointer}` !== id),
    dropped: [
      ...(app.dropped ?? []).filter((d) => d.claim !== id),
      { claim: id, reason: 'overridden', by },
    ],
  };
}

interface Pending {
  action: Op;
  loaded: LoadedHarness;
  part: Part;
  target: WorkspaceTarget;
  built: Built;
  previous?: LockApplication;
  base?: Built;
  /** Claim ids taken by a later harness's `overrides`. */
  overridden: Map<string, string>;
  /** Defaults for claims taken over from an applied application whose content is unedited. */
  defaults: Map<string, Resolution>;
}

/**
 * Checks every new claim against the claims already held, by the lock and by earlier steps; a
 * collision is an error unless the later harness `overrides` the earlier, which then gives it up.
 */
async function settleClaims(
  pending: readonly Pending[],
  held: Held[],
  lock: { value: Lockfile },
  read: (path: string) => Promise<{ content: Uint8Array } | undefined>,
): Promise<void> {
  for (const step of pending) {
    const manifest = step.loaded.manifest;
    for (const claim of step.built.claims) {
      const id = claimId(claim);
      for (const hold of holdsOf(claim)) {
        for (const other of held) {
          if (!collide(hold, other.hold)) continue;
          if (other.harness === manifest.id && other.lockKey === undefined) {
            throw new OperationError(
              `${manifest.id} claims ${describeHold(hold)} in two of its parts.`,
            );
          }
          if (other.harness === manifest.id) continue;
          if (!(manifest.overrides ?? []).includes(other.harness)) {
            throw new OperationError(
              `${other.harness} and ${manifest.id} both claim ${describeHold(hold)}; one of them must list the other in "overrides".`,
            );
          }
          await takeOver(pending, other, manifest.id, id, step, lock, read);
        }
      }
    }
    for (const claim of step.built.claims) {
      for (const hold of holdsOf(claim))
        held.push({ harness: manifest.id, hold, id: claimId(claim) });
    }
  }
}

async function takeOver(
  pending: readonly Pending[],
  other: Held,
  by: string,
  newId: string,
  step: Pending,
  lock: { value: Lockfile },
  read: (path: string) => Promise<{ content: Uint8Array } | undefined>,
): Promise<void> {
  if (other.lockKey === undefined) {
    const earlier = pending.find(
      (p) =>
        p.loaded.manifest.id === other.harness &&
        p.built.claims.some((c) => claimId(c) === other.id),
    );
    if (earlier !== undefined) {
      earlier.built.claims = earlier.built.claims.filter((c) => claimId(c) !== other.id);
      earlier.overridden.set(other.id, by);
    }
    return;
  }
  const app = lock.value.applications.find(
    (a) => `${a.harness}\u0000${a.part}\u0000${a.target}` === other.lockKey,
  );
  if (app === undefined) return;
  // Unedited content of the earlier harness is taken over; edited content stays a decision.
  const record =
    app.files.find((f) => f.path === other.id) ??
    app.seeds.find((s) => s.path === other.id) ??
    app.keys.find((k) => `${k.file}#${k.pointer}` === other.id);
  if (record !== undefined) {
    if ('pointer' in record) {
      const current = await read(record.file);
      const text = current === undefined ? undefined : decodeText(current.content);
      if (text !== undefined) {
        try {
          const found = resolvePointer(parseStructured(record.file, text), record.pointer);
          if (found.found && hashValue(found.value) === record.base)
            step.defaults.set(newId, 'theirs');
        } catch {
          // An unreadable file stays the person's decision.
        }
      }
    } else {
      const current = await read('path' in record ? record.path : '');
      const expected = 'base' in record ? record.base : record.written;
      if (current !== undefined && sha256(current.content) === expected)
        step.defaults.set(newId, 'replace');
    }
  }
  lock.value = putApplication(lock.value, dropFromLock(app, other.id, by));
}

// ---------------------------------------------------------------------------------------------

function placements(
  manifest: HarnessManifest,
  target: WorkspaceTarget,
  repo: Repo,
): { part: Part; target: WorkspaceTarget }[] {
  const wantRoot = manifest.scope !== 'package';
  const wantPackage = manifest.scope !== 'root';
  const root = targetAt(repo, '.');
  if (target.path === '.') {
    const parts = target.parts.filter((p) => (p === 'root' ? wantRoot : wantPackage));
    if (parts.length === 0) {
      const members = repo.workspace.targets.filter((t) => t.path !== '.').map((t) => t.path);
      throw new OperationError(
        `${manifest.id} has only a package part; choose a package with --target (${members.join(', ')}).`,
      );
    }
    return parts.map((part) => ({ part, target }));
  }
  if (!wantPackage) {
    throw new OperationError(`${manifest.id} has only a root part; apply it without --target.`);
  }
  const out: { part: Part; target: WorkspaceTarget }[] = [];
  if (wantRoot) out.push({ part: 'root', target: root });
  out.push({ part: 'package', target });
  return out;
}

function scriptsFor(
  loaded: LoadedHarness,
  when: 'apply' | 'update' | 'remove',
  steps: readonly Pending[],
): { scripts: PlannedScript[]; commands: CommandInput[] } {
  const id = loaded.manifest.id;
  const own = steps.filter((s) => s.loaded.manifest.id === id);
  const packageStep = own.find((s) => s.part === 'package');
  const scripts: PlannedScript[] = [];
  for (const entry of loaded.manifest.scripts ?? []) {
    if (entry.when !== when) continue;
    const part = entry.part ?? (packageStep === undefined ? 'root' : 'package');
    if (!own.some((s) => s.part === part)) continue;
    const cwd = part === 'root' ? '.' : (packageStep?.target.path ?? '.');
    scripts.push({
      id: `script:${entry.id}`,
      harness: id,
      command: [...entry.command],
      cwd,
      hash: commandHash(entry.command),
    });
  }
  const commands = scripts.map(
    (script): CommandInput => ({
      kind: 'script',
      id: script.id,
      argv: script.command,
      why: whyOf(loaded, script.id),
    }),
  );
  return { scripts, commands };
}

/**
 * Tool settings the plan leaves as they are, read as the plan leaves them: the root's and each
 * target's. Consent reads their hooks and allow rules, so a script they name is asked for when it
 * changes, even when no hook does.
 */
async function untouchedSettings(
  repo: Repo,
  overlay: Overlay,
  changes: readonly FileChange[],
): Promise<{ path: string; content: Uint8Array }[]> {
  const changed = new Set(changes.map((c) => c.path));
  const out: { path: string; content: Uint8Array }[] = [];
  const dirs = new Set(['.', ...repo.workspace.targets.map((t) => t.path)]);
  for (const dir of dirs) {
    for (const name of ['settings.json', 'settings.local.json']) {
      const path = dir === '.' ? `.claude/${name}` : `${dir}/.claude/${name}`;
      if (changed.has(path)) continue;
      try {
        const state = await overlay.read(path);
        if (state !== undefined) out.push({ path, content: state.content });
      } catch (error) {
        // A settings path the engine refuses to read (a link) cannot name a script it writes.
        if (!(error instanceof OperationError)) throw error;
      }
    }
  }
  return out;
}

/** The harnesses whose claims write a file: who an item comes from, as the plan shows it. */
function harnessesOf(pending: readonly Pending[], item: ExecItem): string {
  if (item.source.type === 'command') return '';
  const path = item.source.path;
  const ids = pending
    .filter((step) =>
      step.built.claims.some(
        (claim) =>
          claimFile(claim) === path || (claim.mode === 'extends' && claim.basePath === path),
      ),
    )
    .map((step) => step.loaded.manifest.id);
  return [...new Set(ids)].join(', ');
}

function whyOf(loaded: LoadedHarness, scriptId: string): string | undefined {
  return loaded.manifest.scripts?.find((s) => `script:${s.id}` === scriptId)?.why;
}

async function planStep(
  step: Pending,
  overlay: Overlay,
  options: PlanOptions,
  used: Set<string>,
  adopt: boolean,
): Promise<ApplicationPlan> {
  const claims = step.built.claims;
  const resolutions = new Map(step.defaults);
  for (const [id, answer] of resolutionsFor(
    [...claims, ...(step.base?.claims ?? [])],
    options.resolutions ?? new Map(),
    used,
  )) {
    resolutions.set(id, answer);
  }
  const common = {
    read: overlay.read,
    resolutions,
    ...(options.merge === undefined ? {} : { merge: options.merge }),
  };
  try {
    if (step.action === 'apply') return await planApply({ ...common, claims });
    if (step.action === 'remove') {
      return await planRemove({
        ...common,
        base: step.base?.claims ?? [],
        previous: step.previous as LockApplication,
      });
    }
    if (step.base === undefined) return await planApply({ ...common, claims });
    const plan = await planUpdate({
      ...common,
      base: step.base.claims,
      claims,
      previous: step.previous as LockApplication,
    });
    if (plan.stop?.reason === 'base-mismatch' && adopt)
      return await planApply({ ...common, claims });
    return plan;
  } catch (error) {
    if (error instanceof ResolutionError || error instanceof ClaimsError) {
      throw new OperationError(error.message);
    }
    throw error;
  }
}

function recordOf(
  step: Pending,
  plan: ApplicationPlan,
  items: readonly Pick<ExecutableItem, 'id' | 'hash'>[],
): LockApplication {
  const record = plan.record as NonNullable<ApplicationPlan['record']>;
  const keptOverridden = (step.previous?.dropped ?? []).filter((d) => d.reason === 'overridden');
  const overridden = [...step.overridden].map(([claim, by]) => ({
    claim,
    reason: 'overridden' as const,
    by,
  }));
  const dropped = [...record.dropped, ...keptOverridden, ...overridden];
  const app: LockApplication = {
    harness: step.loaded.manifest.id,
    version: step.loaded.manifest.version,
    part: step.part,
    target: step.target.path,
    source: step.loaded.pin,
    params: step.built.params,
    adapters: step.built.adapters,
    files: record.files,
    sections: record.sections,
    keys: record.keys,
    seeds: record.seeds,
    exec: items.map((item) => ({ id: item.id, hash: item.hash })),
  };
  if (dropped.length > 0) app.dropped = dropped;
  return app;
}

/** Builds the pending steps of the request, in the order they are planned. */
async function pendingSteps(
  request: OperationRequest,
  repo: Repo,
  options: PlanOptions,
): Promise<{ pending: Pending[]; subject: string; slug: string; warnings: string[] }> {
  const adapters = options.adapters ?? DEFAULT_ADAPTERS;
  const { provider } = options;
  const warnings: string[] = [];
  const name = (id: string) => id.slice(id.indexOf('/') + 1);

  if (request.op === 'apply') {
    const target = requireTarget(repo, request.target);
    const set = await requiresClosure(
      provider,
      [
        {
          id: request.harness,
          ...(request.version === undefined ? {} : { version: request.version }),
        },
      ],
      repo.lock,
    );
    checkConflicts(
      set.map((h) => h.manifest),
      repo.lock.applications.map((a) => a.harness),
    );
    const pending: Pending[] = [];
    for (const loaded of compositionOrder(set)) {
      const answers = loaded.manifest.id === request.harness ? (request.params ?? {}) : {};
      for (const place of placements(loaded.manifest, target, repo)) {
        const existing = findApplication(repo.lock, {
          harness: loaded.manifest.id,
          part: place.part,
          target: place.target.path,
        });
        if (existing !== undefined) {
          const shared = place.part === 'root' && target.path !== '.';
          if (shared && existing.version === loaded.manifest.version) continue;
          if (shared) {
            throw new OperationError(
              `The root part of ${loaded.manifest.id} is applied at version ${existing.version}; update it before applying ${loaded.manifest.version} to ${target.path}.`,
            );
          }
          throw new OperationError(
            `${loaded.manifest.id} is already applied (${place.part} part at ${place.target.path}); use update.`,
          );
        }
        pending.push({
          action: 'apply',
          loaded,
          part: place.part,
          target: place.target,
          built: render(repo, loaded, place.part, place.target, answers, adapters),
          overridden: new Map(),
          defaults: new Map(),
        });
      }
    }
    const main = set.find((h) => h.manifest.id === request.harness) as LoadedHarness;
    const others = set
      .filter((h) => h !== main)
      .map((h) => `${h.manifest.id} ${h.manifest.version}`);
    const where = target.path === '.' ? '' : ` to ${target.path}`;
    const subject = `apply ${main.manifest.id} ${main.manifest.version}${where}${others.length > 0 ? ` with ${others.join(', ')}` : ''}`;
    return { pending, subject, slug: `apply-${name(request.harness)}`, warnings };
  }

  if (request.op === 'update') {
    const apps = repo.lock.applications.filter(
      (app) => request.harness === undefined || app.harness === request.harness,
    );
    if (apps.length === 0) {
      throw new OperationError(
        request.harness === undefined
          ? 'No harness is applied here.'
          : `${request.harness} is not applied here.`,
      );
    }
    if (request.to !== undefined && request.harness === undefined) {
      throw new OperationError('--to needs the harness to update.');
    }
    const ids = [...new Set(apps.map((a) => a.harness))];
    const next = new Map<string, LoadedHarness>();
    for (const id of ids) {
      const explicit = id === request.harness ? request.to : undefined;
      const loaded = await provider.resolve(id, explicit);
      // The libraries' wait offers only versions old enough, which can be older than one the person
      // named earlier; going back is only ever done on purpose.
      const applied = apps.find((a) => a.harness === id)?.version;
      const [mine, theirs] = [
        applied === undefined ? undefined : parseVersion(applied),
        parseVersion(loaded.manifest.version),
      ];
      if (
        explicit === undefined &&
        mine !== undefined &&
        theirs !== undefined &&
        compareVersions(theirs, mine) < 0
      ) {
        throw new OperationError(
          `${id} ${applied} is applied, and the latest version on offer is ${loaded.manifest.version}. Nothing to update; name ${id}@${loaded.manifest.version} with --to if you mean to go back.`,
        );
      }
      next.set(id, loaded);
    }
    const versions = new Map(repo.lock.applications.map((a) => [a.harness, a.version]));
    for (const loaded of next.values()) versions.set(loaded.manifest.id, loaded.manifest.version);
    for (const loaded of next.values()) {
      for (const requirement of loaded.manifest.requires ?? []) {
        const have = versions.get(requirement.id);
        if (have === undefined) {
          throw new OperationError(
            `${loaded.manifest.id} ${loaded.manifest.version} requires ${requirement.id}, which is not applied; apply it first.`,
          );
        }
      }
    }
    checkConflicts(
      [...next.values()].map((h) => h.manifest),
      repo.lock.applications.filter((a) => !next.has(a.harness)).map((a) => a.harness),
    );
    const cache = new Map<string, Promise<LoadedHarness>>();
    const pending: Pending[] = [];
    for (const loaded of compositionOrder([...next.values()])) {
      const own = apps
        .filter((a) => a.harness === loaded.manifest.id)
        .sort((a, b) =>
          a.part === b.part ? (a.target < b.target ? -1 : 1) : a.part === 'root' ? -1 : 1,
        );
      for (const app of own) {
        const target = targetAt(repo, app.target);
        const key = `${app.source.library}\u0000${app.source.commit}\u0000${app.source.path}`;
        if (!cache.has(key)) cache.set(key, provider.load(app.source));
        let base: Built | undefined;
        try {
          const old = await (cache.get(key) as Promise<LoadedHarness>);
          base = render(repo, old, app.part, target, app.params, adapters);
        } catch (error) {
          if (!(error instanceof OperationError) || request.adopt !== true) {
            const reason = error instanceof Error ? error.message : String(error);
            throw new OperationError(
              `The applied version of ${app.harness} (${app.version}) cannot be rendered again: ${reason}\nRun the update with --adopt to plan it as an adoption of the current files.`,
            );
          }
          warnings.push(
            `${app.harness} (${app.part} part at ${app.target}): planned as an adoption, since the applied version cannot be rendered again.`,
          );
        }
        const declared = Object.keys(loaded.manifest.params ?? {});
        const kept = Object.fromEntries(
          Object.entries(app.params).filter(([k]) => declared.includes(k)),
        );
        for (const gone of Object.keys(app.params).filter((k) => !declared.includes(k))) {
          warnings.push(
            `${app.harness} ${loaded.manifest.version} no longer has the parameter "${gone}"; its answer is dropped.`,
          );
        }
        const answers = {
          ...kept,
          ...(loaded.manifest.id === request.harness ? (request.params ?? {}) : {}),
        };
        const built = render(repo, loaded, app.part, target, answers, adapters);
        const overridden = new Set(
          (app.dropped ?? []).filter((d) => d.reason === 'overridden').map((d) => d.claim),
        );
        built.claims = built.claims.filter((c) => !overridden.has(claimId(c)));
        pending.push({
          action: 'update',
          loaded,
          part: app.part,
          target,
          built,
          previous: app,
          ...(base === undefined ? {} : { base }),
          overridden: new Map(),
          defaults: new Map(),
        });
      }
    }
    const subject =
      ids.length === 1
        ? `update ${ids[0]} ${apps[0]?.version} to ${next.get(ids[0] as string)?.manifest.version}`
        : `update ${ids.join(', ')}`;
    return {
      pending,
      subject,
      slug: `update-${ids.length === 1 ? name(ids[0] as string) : 'harnesses'}`,
      warnings,
    };
  }

  // remove
  const apps = repo.lock.applications.filter((a) => a.harness === request.harness);
  if (apps.length === 0) throw new OperationError(`${request.harness} is not applied here.`);
  const packages = apps.filter((a) => a.part === 'package');
  const rootApp = apps.find((a) => a.part === 'root');
  const users = repo.lock.roots.find((r) => r.harness === request.harness)?.for ?? [];
  let chosen: LockApplication[];
  if (request.target !== undefined || packages.length === 1) {
    const wanted =
      request.target === undefined
        ? (packages[0] as LockApplication).target
        : posix.normalize(request.target).replace(/\/+$/, '') || '.';
    const pkg = packages.find((a) => a.target === wanted);
    if (pkg !== undefined) {
      const rest = users.filter((u) => u !== wanted);
      chosen = rest.length === 0 && rootApp !== undefined ? [pkg, rootApp] : [pkg];
      if (rest.length > 0 && rootApp !== undefined) {
        warnings.push(
          `The root part of ${request.harness} stays: ${rest.join(', ')} still use it.`,
        );
      }
    } else if (wanted === '.' && rootApp !== undefined && packages.length === 0) {
      chosen = [rootApp];
    } else {
      throw new OperationError(`${request.harness} is not applied at ${wanted}.`);
    }
  } else if (packages.length > 1) {
    throw new OperationError(
      `${request.harness} is applied at ${packages.map((a) => a.target).join(', ')}; choose one with --target.`,
    );
  } else {
    if (users.length > 0) {
      throw new OperationError(
        `The root part of ${request.harness} is still used by ${users.join(', ')}.`,
      );
    }
    chosen = rootApp === undefined ? [] : [rootApp];
  }
  const cache = new Map<string, Promise<LoadedHarness>>();
  const pending: Pending[] = [];
  for (const app of chosen) {
    const key = `${app.source.library}\u0000${app.source.commit}\u0000${app.source.path}`;
    if (!cache.has(key)) cache.set(key, provider.load(app.source));
    let loaded: LoadedHarness;
    let base: Built;
    const target = targetAt(repo, app.target);
    try {
      loaded = await (cache.get(key) as Promise<LoadedHarness>);
      base = render(repo, loaded, app.part, target, app.params, adapters);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new OperationError(
        `The applied version of ${app.harness} (${app.version}) cannot be rendered again: ${reason}`,
      );
    }
    pending.push({
      action: 'remove',
      loaded,
      part: app.part,
      target,
      built: base,
      base,
      previous: app,
      overridden: new Map(),
      defaults: new Map(),
    });
  }
  return {
    pending,
    subject: `remove ${request.harness}`,
    slug: `remove-${name(request.harness)}`,
    warnings,
  };
}

/** Plans an operation over the tree at `options.dir`. Throws {@link OperationError} on refusals. */
export async function planOperation(
  request: OperationRequest,
  options: PlanOptions,
): Promise<OperationPlan> {
  const repo = await openRepo(options);
  const { pending, subject, slug, warnings } = await pendingSteps(request, repo, options);
  const disk = diskReader(options.dir);
  const overlay = new Overlay(disk);
  const lock = { value: repo.lock };

  if (request.op !== 'remove') {
    const replaced = new Set(
      pending.filter((p) => p.previous !== undefined).map((p) => p.previous as LockApplication),
    );
    const held = lock.value.applications.filter((app) => !replaced.has(app)).flatMap(lockHolds);
    await settleClaims(pending, held, lock, overlay.read);
  }

  const used = new Set<string>();
  const steps: ApplicationStep[] = [];
  const scripts: PlannedScript[] = [];
  let next = lock.value;
  const scriptWhen = request.op;
  for (const step of pending) {
    const plan = await planStep(
      step,
      overlay,
      options,
      used,
      request.op === 'update' && request.adopt === true,
    );
    await overlay.apply(plan.preview);
    const id = step.loaded.manifest.id;
    const stepWarnings = [...step.built.warnings];
    const shown: ApplicationStep = {
      action: step.action,
      harness: id,
      part: step.part,
      target: step.target.path,
      plan,
      warnings: stepWarnings,
    };
    if (step.previous !== undefined) shown.from = step.previous.version;
    if (step.action !== 'remove') shown.to = step.loaded.manifest.version;
    steps.push(shown);

    if (step.action === 'remove') {
      next = deleteApplication(next, step.previous as LockApplication);
      if (step.part === 'package') next = removeRootUser(next, id, step.target.path).lock;
      continue;
    }
    // The lock's `exec` lists the executable claims the application holds, so `status` can tell
    // when one was edited by hand. What the person is asked for is computed below, from the writes.
    const skipped = new Set((plan.record?.dropped ?? []).map((d) => d.claim));
    const held = claimItems(
      id,
      step.built.claims.filter((c) => !skipped.has(claimId(c))),
    );
    if (plan.ok) {
      next = putApplication(next, recordOf(step, plan, held));
      // A package application of a harness with a root part is one more user of that part.
      const hasRoot = step.loaded.manifest.scope !== 'package';
      if (step.part === 'package' && hasRoot && step.action === 'apply')
        next = addRootUser(next, id, step.target.path);
    }
  }

  const seen = new Set<string>();
  const commands: CommandInput[] = [];
  for (const step of pending) {
    const id = step.loaded.manifest.id;
    if (seen.has(id)) continue;
    seen.add(id);
    const found = scriptsFor(step.loaded, scriptWhen, pending);
    scripts.push(...found.scripts);
    commands.push(...found.commands);
  }

  for (const key of options.resolutions?.keys() ?? []) {
    if (!used.has(key)) warnings.push(`--resolve ${key} matched no claim of this operation.`);
  }

  const ok = steps.every((s) => s.plan.ok);
  const after = serializeLock(next);
  if (ok && after !== repo.lockText) {
    await overlay.apply([
      { path: LOCK_FILE, after: { content: encodeText(after), executable: false } },
    ]);
  }
  const changes = overlay.changes();
  const writes = ok ? changes : [];
  // What runs is read from what would really be written (a merge, a resolution the person typed,
  // an adapter's output alike), not from what the harness says it writes: E5's items.
  const forbidden = forbiddenWrites(changes);
  if (forbidden.length > 0) {
    throw new OperationError(
      ['This would write what the engine never writes:', ...forbidden.map((f) => `  ${f}`)].join(
        '\n',
      ),
    );
  }
  const consentInput: CollectInput = {
    changes: writes,
    commands,
    settings: await untouchedSettings(repo, overlay, changes),
  };
  let execItems: ExecItem[];
  try {
    execItems = collectItems({ ...consentInput, changes });
  } catch (error) {
    if (error instanceof ItemsError) throw new OperationError(error.message);
    throw error;
  }
  const items = execItems.map(
    (item): ExecutableItem => ({
      id: item.id,
      kind: item.kind,
      harness:
        item.source.type === 'command'
          ? (scripts.find((s) => s.id === item.id)?.harness ?? '')
          : harnessesOf(pending, item),
      content: item.content,
      hash: item.hash,
      ...(item.why === undefined ? {} : { why: item.why }),
      needsConsent: true,
    }),
  );
  const tag = <T extends object>(harness: string, list: T[]) =>
    list.map((entry) => ({ ...entry, harness }));
  const plan: OperationPlan = {
    op: request.op,
    subject,
    slug,
    steps,
    ok,
    writes,
    preview: changes,
    outcomes: steps.flatMap((s) => tag(s.harness, s.plan.outcomes)),
    decisions: steps.flatMap((s) => tag(s.harness, s.plan.decisions)),
    conflicts: steps.flatMap((s) => tag(s.harness, s.plan.conflicts)),
    stops: steps.flatMap((s) =>
      s.plan.stop === undefined
        ? []
        : [{ harness: s.harness, part: s.part, target: s.target, stop: s.plan.stop }],
    ),
    warnings: [...warnings, ...steps.flatMap((s) => s.warnings)],
    items,
    scripts,
    consentInput,
    lock: { before: repo.lockText, after: ok ? after : (repo.lockText ?? '') },
    planHash: consentPlanHash({
      items: execItems,
      changes: writes,
      context: { op: request.op, subject },
    }),
  };
  return plan;
}

/** The claims of an applied application, rendered again from its pin; for `status`. */
export async function renderApplied(
  app: LockApplication,
  options: Pick<PlanOptions, 'dir' | 'provider' | 'adapters' | 'pm'>,
): Promise<Claim[]> {
  const repo = await openRepo(options);
  const loaded = await options.provider.load(app.source);
  return render(
    repo,
    loaded,
    app.part,
    targetAt(repo, app.target),
    app.params,
    options.adapters ?? DEFAULT_ADAPTERS,
  ).claims;
}
