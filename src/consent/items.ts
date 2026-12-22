/**
 * Executable items (docs/plan.md, sections 6.2 and 6.3): every part of a plan that runs code, each
 * with an id and the sha256 of its exact content. Items are read from what the plan really writes
 * (each file's content before and after), not from what a harness says it writes, so a merge, a
 * resolution the person typed, or an adapter's output is covered the same way; and only what
 * changes is an item, so an update asks again for changed and new items only.
 */

import { posix } from 'node:path';
import {
  executableFileKind,
  FORBIDDEN_SETTINGS_POINTERS,
  isForbiddenPath,
  isToolSettingsFile,
  LIFECYCLE_SCRIPTS,
} from '../format/executables.js';
import { canonicalJson, hashValue, type Sha256, sha256, valuesEqual } from '../lock/hash.js';
import { isRecord, parseStructured, pathPointer } from '../modes/editors/structured.js';
import { decodeText } from '../modes/editors/text.js';
import type { FileChange, FileState } from '../modes/run.js';
import { pointerSegments } from '../validate/modes.js';

export type ExecItemKind =
  /** A script a tool's hook runs (`.claude/hooks/…`). */
  | 'hook-script'
  /** A command a tool's settings make it run on its own: `hooks`, `statusLine`, helpers. */
  | 'settings-hook'
  /** A GitHub Actions workflow, or a local action it uses. */
  | 'ci-workflow'
  | 'git-hook'
  /** A Makefile, justfile, `build.rs`, or Cargo's `package.build`. */
  | 'build-script'
  | 'shebang'
  | 'executable-bit'
  | 'package-script'
  /** A package script npm runs on its own at install, pack or publish. */
  | 'lifecycle-script'
  /** A `permissions.allow` rule: a command the agent may run without asking. */
  | 'allow-rule'
  /** A dependency added or changed, or a setting that changes what installs or builds. */
  | 'dependency'
  /** A harness's custom script (`scripts` in the manifest). */
  | 'script'
  /** A starter's `create` command. */
  | 'create'
  /** An install the engine runs because the manager cannot refresh only its lockfile. */
  | 'install';

export interface FileSource {
  type: 'file';
  path: string;
  bytes: Uint8Array;
  executable: boolean;
}

export interface ValueSource {
  type: 'value';
  /** The repository file the value is written into. */
  path: string;
  /** JSON Pointer of the value; for an entry, of the array that holds it. */
  pointer: string;
  value: unknown;
  /** The value is one entry of the array at `pointer`, owned by value. */
  entry: boolean;
}

export interface CommandSource {
  type: 'command';
  argv: readonly string[];
}

interface ItemCommon {
  id: string;
  kind: ExecItemKind;
  /** One line of plain English: what it is and when it runs. */
  summary: string;
  /** The exact content, as text to show the person. */
  content: string;
  /** sha256 of the content: the file's bytes, the value's canonical JSON, the argv's JSON. */
  hash: Sha256;
  /** From the harness's `permissions.json`, when it says. */
  why?: string;
  /**
   * Items that only work together (a hook and the script it calls): refusing one refuses them
   * all, so a hook never runs a script that was not written, nor a script stays with no hook.
   */
  links: string[];
}

export interface FileItem extends ItemCommon {
  source: FileSource;
}
export interface ValueItem extends ItemCommon {
  source: ValueSource;
}
export interface CommandItem extends ItemCommon {
  source: CommandSource;
}
export type ExecItem = FileItem | ValueItem | CommandItem;

/** The hash of an item's content, computed again from its source; never taken on trust. */
export function hashSource(source: FileSource | ValueSource | CommandSource): Sha256 {
  switch (source.type) {
    case 'file':
      return sha256(source.bytes);
    case 'value':
      return hashValue(source.value);
    case 'command':
      return sha256(canonicalJson(source.argv));
  }
}

const SAFE_WORD = /^[A-Za-z0-9_@%+=:,./-]+$/;

/** POSIX shell quoting, for showing an argv or a flag the person can paste; never to run one. */
export function quoteArg(arg: string): string {
  return SAFE_WORD.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`;
}

export function showArgv(argv: readonly string[]): string {
  return argv.map(quoteArg).join(' ');
}

function showValue(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}

function showBytes(bytes: Uint8Array): string {
  return decodeText(bytes) ?? `(binary file, ${bytes.length} bytes)`;
}

// ---------------------------------------------------------------------------------------------
// Whole files

function isHookScriptPath(path: string): boolean {
  return path.startsWith('.claude/hooks/') || path.includes('/.claude/hooks/');
}

/** A local action a workflow uses (`uses: ./.github/actions/…`) runs in CI like the workflow. */
function isLocalActionPath(path: string): boolean {
  return path.startsWith('.github/actions/');
}

function fileKind(path: string, state: FileState): ExecItemKind | undefined {
  if (isHookScriptPath(path)) return 'hook-script';
  if (isLocalActionPath(path)) return 'ci-workflow';
  return executableFileKind(path, state.content, state.executable);
}

const FILE_SUMMARIES: Readonly<Record<string, string>> = {
  'hook-script': 'a script an agent tool runs on its own, from a hook',
  'ci-workflow': 'runs in CI on every push',
  'git-hook': 'a git hook, runs on commit',
  'build-script': 'runs when the project builds',
  shebang: 'a script (it starts with #!)',
  'executable-bit': 'an executable file',
  'package-script': 'a package.json whose scripts cannot be read, so the whole file is shown',
  'settings-hook': 'tool settings that cannot be read, so the whole file is shown',
  dependency: 'a manifest whose dependencies cannot be read, so the whole file is shown',
};

function fileItem(path: string, after: FileState, kind: ExecItemKind): FileItem {
  const source: FileSource = {
    type: 'file',
    path,
    bytes: after.content,
    executable: after.executable,
  };
  return {
    id: `file:${path}`,
    kind,
    summary: `${path}: ${FILE_SUMMARIES[kind] ?? 'runs code'}.`,
    content: showBytes(after.content),
    hash: hashSource(source),
    links: [],
    source,
  };
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

// ---------------------------------------------------------------------------------------------
// Values inside structured files

/** How to read one place of a structured file: each member, the whole value, or each entry. */
interface Watch {
  pointer: string;
  each: 'member' | 'whole' | 'entry';
  kind: ExecItemKind;
}

const NPM_DEPENDENCY_GROUPS = [
  '/dependencies',
  '/devDependencies',
  '/optionalDependencies',
  // npm 7 and later install peer dependencies.
  '/peerDependencies',
  // These replace what a dependency resolves to.
  '/overrides',
  '/resolutions',
  '/pnpm/overrides',
];

/** Settings read whole: which package manager runs, who may run install scripts, patches. */
const WHOLE_DEPENDENCY_SETTINGS: readonly string[] = [
  '/packageManager',
  '/trustedDependencies',
  '/pnpm/onlyBuiltDependencies',
  '/pnpm/patchedDependencies',
];

const PACKAGE_JSON: readonly Watch[] = [
  { pointer: '/scripts', each: 'member', kind: 'package-script' },
  ...NPM_DEPENDENCY_GROUPS.map(
    (pointer): Watch => ({ pointer, each: 'member', kind: 'dependency' }),
  ),
  ...WHOLE_DEPENDENCY_SETTINGS.map(
    (pointer): Watch => ({ pointer, each: 'whole', kind: 'dependency' }),
  ),
];

const TOOL_SETTINGS: readonly Watch[] = [
  { pointer: '/hooks', each: 'member', kind: 'settings-hook' },
  { pointer: '/permissions/allow', each: 'entry', kind: 'allow-rule' },
  // Claude Code runs these commands on its own too.
  { pointer: '/statusLine', each: 'whole', kind: 'settings-hook' },
  { pointer: '/otelHeadersHelper', each: 'whole', kind: 'settings-hook' },
  { pointer: '/awsAuthRefresh', each: 'whole', kind: 'settings-hook' },
  { pointer: '/awsCredentialExport', each: 'whole', kind: 'settings-hook' },
];

const CARGO_DEPENDENCY_TABLES = ['dependencies', 'dev-dependencies', 'build-dependencies'];

function cargoWatches(documents: readonly unknown[]): Watch[] {
  const watches: Watch[] = [
    ...CARGO_DEPENDENCY_TABLES.map(
      (t): Watch => ({ pointer: `/${t}`, each: 'member', kind: 'dependency' }),
    ),
    { pointer: '/workspace/dependencies', each: 'member', kind: 'dependency' },
    { pointer: '/replace', each: 'member', kind: 'dependency' },
    { pointer: '/package/build', each: 'whole', kind: 'build-script' },
  ];
  // `[target.<cfg>.dependencies]` and `[patch.<registry>]` have names of the file's choosing.
  const names = (key: string): Set<string> => {
    const out = new Set<string>();
    for (const document of documents) {
      const table = isRecord(document) ? document[key] : undefined;
      if (isRecord(table)) for (const name of Object.keys(table)) out.add(name);
    }
    return out;
  };
  for (const cfg of names('target')) {
    for (const t of CARGO_DEPENDENCY_TABLES) {
      watches.push({
        pointer: pathPointer(['target', cfg, t]),
        each: 'member',
        kind: 'dependency',
      });
    }
  }
  for (const registry of names('patch')) {
    watches.push({ pointer: pathPointer(['patch', registry]), each: 'member', kind: 'dependency' });
  }
  return watches;
}

function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

type StructuredKind = 'package-json' | 'settings' | 'cargo' | 'go-mod';

function structuredKind(path: string): StructuredKind | undefined {
  const name = baseName(path);
  if (name === 'package.json') return 'package-json';
  if (isToolSettingsFile(path)) return 'settings';
  if (name === 'Cargo.toml') return 'cargo';
  if (name === 'go.mod') return 'go-mod';
  return undefined;
}

const UNREADABLE_KIND: Readonly<Record<StructuredKind, ExecItemKind>> = {
  'package-json': 'package-script',
  settings: 'settings-hook',
  cargo: 'dependency',
  'go-mod': 'dependency',
};

function at(document: unknown, pointer: string): unknown {
  let current = document;
  for (const segment of pointerSegments(pointer)) {
    if (!isRecord(current) || !Object.hasOwn(current, segment)) return undefined;
    current = current[segment];
  }
  return current;
}

function readDocument(path: string, state: FileState | undefined): unknown {
  if (state === undefined) return {};
  const text = decodeText(state.content);
  if (text === undefined) return undefined;
  try {
    return parseStructured(path, text);
  } catch {
    return undefined;
  }
}

/** A short name for a value at a pointer: the last key, or the pointer. */
function lastKey(pointer: string): string {
  const segments = pointerSegments(pointer);
  return segments[segments.length - 1] ?? pointer;
}

function valueSummary(kind: ExecItemKind, path: string, pointer: string, value: unknown): string {
  const name = lastKey(pointer);
  switch (kind) {
    case 'package-script':
      return `The package script "${name}" in ${path}.`;
    case 'lifecycle-script':
      return `The package script "${name}" in ${path}, which the package manager runs on its own at install, pack or publish.`;
    case 'settings-hook':
      return `${path} ${pointer}: a command the agent tool runs on its own.`;
    case 'allow-rule':
      return `${path} allows the agent to run ${showValue(value)} without asking.`;
    case 'build-script':
      return `${path} ${pointer}: a build script that runs when the project builds.`;
    default: {
      const group = pointerSegments(pointer).slice(0, -1).join('.');
      const spec = typeof value === 'string' ? `@${value}` : '';
      return group === '' || WHOLE_DEPENDENCY_SETTINGS.includes(pointer)
        ? `${path} ${pointer}: changes which tools run, or what is installed, built or patched.`
        : `The dependency ${name}${spec} in ${path} (${group}).`;
    }
  }
}

function valueItem(
  kind: ExecItemKind,
  path: string,
  pointer: string,
  value: unknown,
  entry: boolean,
): ValueItem {
  const source: ValueSource = { type: 'value', path, pointer, value, entry };
  const label = entry ? (typeof value === 'string' ? value : canonicalJson(value)) : pointer;
  return {
    id: `${kind}:${path}#${label}`,
    kind,
    summary: valueSummary(kind, path, pointer, value),
    content: showValue(value),
    hash: hashSource(source),
    links: [],
    source,
  };
}

function watchedItems(
  path: string,
  before: unknown,
  after: unknown,
  watches: readonly Watch[],
): ValueItem[] {
  const out: ValueItem[] = [];
  for (const watch of watches) {
    const now = at(after, watch.pointer);
    const was = at(before, watch.pointer);
    if (now === undefined) continue;
    if (watch.each === 'whole') {
      if (!valuesEqual(now, was)) out.push(valueItem(watch.kind, path, watch.pointer, now, false));
    } else if (watch.each === 'member') {
      if (!isRecord(now)) {
        // Not an object: whatever it is, it is shown whole.
        if (!valuesEqual(now, was))
          out.push(valueItem(watch.kind, path, watch.pointer, now, false));
        continue;
      }
      for (const [name, value] of Object.entries(now)) {
        const old = isRecord(was) ? was[name] : undefined;
        if (valuesEqual(value, old)) continue;
        const pointer = `${watch.pointer}${pathPointer([name])}`;
        const kind =
          watch.kind === 'package-script' && LIFECYCLE_SCRIPTS.includes(name)
            ? 'lifecycle-script'
            : watch.kind;
        out.push(valueItem(kind, path, pointer, value, false));
      }
    } else {
      const entries = Array.isArray(now) ? now : [now];
      const previous = Array.isArray(was) ? was : was === undefined ? [] : [was];
      const seen = new Set<string>();
      for (const value of entries) {
        const key = canonicalJson(value);
        if (seen.has(key) || previous.some((old) => valuesEqual(old, value))) continue;
        seen.add(key);
        out.push(valueItem(watch.kind, path, watch.pointer, value, true));
      }
    }
  }
  return out;
}

// go.mod is not JSON, YAML or TOML: its directives are read line by line.

/** `require`, `replace` and `tool` lines, and `toolchain`, keyed by what they name. */
export function goModDirectives(text: string): Map<string, string> {
  const out = new Map<string, string>();
  let block: string | undefined;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\/\/.*$/, '').trim();
    if (line === '') continue;
    if (block !== undefined) {
      if (line === ')') {
        block = undefined;
        continue;
      }
      addGoDirective(out, block, line);
      continue;
    }
    const open = /^(require|replace|tool|exclude)\s*\($/.exec(line);
    if (open?.[1] !== undefined) {
      block = open[1];
      continue;
    }
    const single = /^(require|replace|tool|exclude|toolchain)\s+(.+)$/.exec(line);
    if (single?.[1] !== undefined && single[2] !== undefined) {
      addGoDirective(out, single[1], single[2]);
    }
  }
  return out;
}

function addGoDirective(out: Map<string, string>, directive: string, rest: string): void {
  const words = rest.split(/\s+/);
  const name = words[0] ?? '';
  if (directive === 'toolchain') {
    out.set('/toolchain', name);
  } else if (directive === 'replace') {
    const arrow = rest.indexOf('=>');
    const from = rest.slice(0, arrow === -1 ? rest.length : arrow).trim();
    out.set(`/replace${pathPointer([from])}`, arrow === -1 ? '' : rest.slice(arrow + 2).trim());
  } else {
    out.set(`/${directive}${pathPointer([name])}`, words.slice(1).join(' '));
  }
}

function goModItems(path: string, before: FileState | undefined, after: FileState): ValueItem[] {
  const now = goModDirectives(decodeText(after.content) ?? '');
  const was = before === undefined ? new Map() : goModDirectives(decodeText(before.content) ?? '');
  const out: ValueItem[] = [];
  for (const [pointer, value] of now) {
    if (was.get(pointer) !== value) out.push(valueItem('dependency', path, pointer, value, false));
  }
  return out;
}

function structuredItems(
  kind: StructuredKind,
  path: string,
  before: FileState | undefined,
  after: FileState,
): ExecItem[] {
  if (kind === 'go-mod') {
    if (decodeText(after.content) === undefined) {
      return [fileItem(path, after, UNREADABLE_KIND[kind])];
    }
    return goModItems(path, before, after);
  }
  const now = readDocument(path, after);
  // A file the engine cannot read is shown whole: nothing in it goes unseen.
  if (now === undefined) return [fileItem(path, after, UNREADABLE_KIND[kind])];
  // An unreadable "before" counts as empty, so everything in the new file is asked for.
  const was = readDocument(path, before) ?? {};
  const watches =
    kind === 'package-json'
      ? PACKAGE_JSON
      : kind === 'settings'
        ? TOOL_SETTINGS
        : cargoWatches([now, was]);
  return watchedItems(path, was, now, watches);
}

// ---------------------------------------------------------------------------------------------
// Collecting

/** The executable items one written file holds that it did not hold before. */
export function changeItems(change: FileChange): ExecItem[] {
  const { path, before, after } = change;
  if (after === undefined) return [];
  const out: ExecItem[] = [];
  const kind = fileKind(path, after);
  if (
    kind !== undefined &&
    (before === undefined ||
      !bytesEqual(before.content, after.content) ||
      before.executable !== after.executable)
  ) {
    out.push(fileItem(path, after, kind));
  }
  const structured = structuredKind(path);
  if (structured !== undefined) out.push(...structuredItems(structured, path, before, after));
  return out;
}

export interface CommandInput {
  kind: 'script' | 'create' | 'install';
  /** `script:<id>` for a harness script, `create`, `install:<target>`. */
  id: string;
  /** The rendered argv, exactly as it will run. */
  argv: readonly string[];
  why?: string | undefined;
}

const COMMAND_SUMMARIES: Readonly<Record<CommandInput['kind'], string>> = {
  script: 'A script the harness runs',
  create: 'The starter command that creates the project',
  install: 'An install the engine runs',
};

export function commandItem(input: CommandInput): CommandItem {
  const source: CommandSource = { type: 'command', argv: [...input.argv] };
  const shown = showArgv(input.argv);
  const item: CommandItem = {
    id: input.id,
    kind: input.kind,
    summary: `${COMMAND_SUMMARIES[input.kind]}: ${shown}`,
    content: shown,
    hash: hashSource(source),
    links: [],
    source,
  };
  if (input.why !== undefined) item.why = input.why;
  return item;
}

/** The directory a tool settings file configures: `apps/web/.claude/settings.json` → `apps/web`. */
function settingsRoot(path: string): string {
  return posix.dirname(posix.dirname(path));
}

/**
 * Links each tool hook to the scripts its command names, by their path from the settings' root
 * or from the repository's (a package hook lifted to the root names the package's script).
 */
function linkHooks(items: ExecItem[]): void {
  const files = items.filter((item): item is FileItem => item.source.type === 'file');
  for (const hook of items) {
    if (hook.kind !== 'settings-hook' || hook.source.type !== 'value') continue;
    const text = canonicalJson(hook.source.value);
    const root = settingsRoot(hook.source.path);
    for (const file of files) {
      const path = file.source.path;
      const relative = root === '.' ? path : posix.relative(root, path);
      const named = text.includes(path) || (!relative.startsWith('../') && text.includes(relative));
      if (!named) continue;
      if (!hook.links.includes(file.id)) hook.links.push(file.id);
      if (!file.links.includes(hook.id)) file.links.push(hook.id);
    }
  }
}

export interface CollectInput {
  /**
   * What the plan writes: E3's `writes` (or `preview`), every file before and after. Several
   * applications may change one file in turn; their changes are read as one, from the first
   * `before` to the last `after`, so the items are what is really left on disk.
   */
  changes: readonly FileChange[];
  /** Commands the operation runs: scripts, `create`, an install. */
  commands?: readonly CommandInput[];
  /** The harness's `why` for an item, from its `permissions.json`. */
  explain?: (item: ExecItem) => string | undefined;
}

/** One change per path: the state before the first change and after the last. */
export function foldChanges(changes: readonly FileChange[]): FileChange[] {
  const folded = new Map<string, FileChange>();
  for (const change of changes) {
    const earlier = folded.get(change.path);
    const next: FileChange = { path: change.path };
    const before = earlier === undefined ? change.before : earlier.before;
    if (before !== undefined) next.before = before;
    if (change.after !== undefined) next.after = change.after;
    folded.set(change.path, next);
  }
  return [...folded.values()];
}

export class ItemsError extends Error {
  override readonly name = 'ItemsError';
}

/** Every executable item of a plan, sorted by id, with hooks linked to their scripts. */
export function collectItems(input: CollectInput): ExecItem[] {
  const byId = new Map<string, ExecItem>();
  const add = (item: ExecItem): void => {
    const existing = byId.get(item.id);
    if (existing !== undefined && existing.hash !== item.hash) {
      throw new ItemsError(`The plan has two different items named "${item.id}".`);
    }
    byId.set(item.id, item);
  };
  for (const change of foldChanges(input.changes))
    for (const item of changeItems(change)) add(item);
  for (const command of input.commands ?? []) add(commandItem(command));
  const items = [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  linkHooks(items);
  for (const item of items) {
    item.links.sort();
    const why = input.explain?.(item);
    if (why !== undefined && item.why === undefined) item.why = why;
  }
  return items;
}

/** What a plan writes that the engine never writes in v1 (docs/plan.md, section 5). */
export function forbiddenWrites(changes: readonly FileChange[]): string[] {
  const out: string[] = [];
  for (const { path, before, after } of changes) {
    if (after === undefined) continue;
    if (isForbiddenPath(path)) {
      out.push(`${path}: MCP servers are left out of v1, so the engine never writes this file.`);
      continue;
    }
    if (!isToolSettingsFile(path)) continue;
    const now = readDocument(path, after);
    if (now === undefined) continue;
    const was = readDocument(path, before) ?? {};
    for (const pointer of FORBIDDEN_SETTINGS_POINTERS) {
      const value = at(now, pointer);
      if (value !== undefined && !valuesEqual(value, at(was, pointer))) {
        out.push(`${path} ${pointer}: a settings key the engine never writes in v1.`);
      }
    }
  }
  return out;
}
