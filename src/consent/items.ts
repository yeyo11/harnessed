/**
 * Executable items (docs/plan.md, sections 6.2 and 6.3): every part of a plan that runs code, each
 * with an id and the sha256 of its exact content. Items are read from what the plan really writes
 * (each file's content before and after), not from what a harness says it writes, so a merge, a
 * resolution the person typed, or an adapter's output is covered the same way; and only what
 * changes is an item, so an update asks again for changed and new items only.
 */

import { posix } from 'node:path';
import { FORBIDDEN_FRONT_MATTER } from '../adapters/claude-code.js';
import { readFrontMatter } from '../adapters/front-matter.js';
import { allowedToolsEntries } from '../adapters/permissions.js';
import {
  executableFileKind,
  foldPath,
  isForbiddenPath,
  isToolSettingsFile,
  LIFECYCLE_SCRIPTS,
  REFUSED_SETTINGS_POINTERS,
} from '../format/executables.js';
import { canonicalJson, hashValue, type Sha256, sha256, valuesEqual } from '../lock/hash.js';
import { isRecord, parseStructured, pathPointer } from '../modes/editors/structured.js';
import { decodeText } from '../modes/editors/text.js';
import type { FileChange, FileState } from '../modes/run.js';
import { pointerSegments } from '../validate/modes.js';

export type ExecItemKind =
  /** A script a tool's hook runs (`.claude/hooks/…`), or one a hook or an allow rule names. */
  | 'hook-script'
  /**
   * Configuration that makes a tool run code on its own: a package manager's (`.yarnrc.yml`
   * `yarnPath` and `plugins`, `.npmrc`, `.pnpmfile.cjs`, `bunfig.toml`, `.cargo/config.toml`), or
   * what an editor or a shell runs when the folder opens (`.vscode/tasks.json`, `.devcontainer/`,
   * `.envrc`, `mise.toml`).
   */
  | 'tool-config'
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

// Paths are compared folded to lower case (see `foldPath`): macOS and Windows open
// `.Claude/hooks/x.sh` as `.claude/hooks/x.sh`.

function isHookScriptPath(path: string): boolean {
  const p = foldPath(path);
  return p.startsWith('.claude/hooks/') || p.includes('/.claude/hooks/');
}

/** A local action a workflow uses (`uses: ./.github/actions/…`) runs in CI like the workflow. */
function isLocalActionPath(path: string): boolean {
  return foldPath(path).startsWith('.github/actions/');
}

/** Files a tool reads and runs code from on its own, by name, wherever they are. */
const TOOL_CONFIG_NAMES = new Set([
  // Yarn runs `yarnPath` and `plugins`; npm and pnpm read scripts, shells and hooks from `.npmrc`.
  '.yarnrc',
  '.yarnrc.yml',
  '.yarnrc.yaml',
  '.npmrc',
  '.pnpmfile.cjs',
  '.pnpmfile.mjs',
  'bunfig.toml',
  // Picks the toolchain rustup downloads and runs.
  'rust-toolchain',
  'rust-toolchain.toml',
  // direnv and mise run these when a shell enters the directory.
  '.envrc',
  'mise.toml',
  '.mise.toml',
  'mise.local.toml',
  '.mise.local.toml',
  '.devcontainer.json',
]);

/** Directories whose files a tool runs on its own: Cargo's config, Yarn's code, dev containers. */
const TOOL_CONFIG_PATHS = [
  /(^|\/)\.cargo\/config(\.toml)?$/,
  /(^|\/)\.yarn\/(plugins|releases|sdks)\//,
  /(^|\/)\.devcontainer\//,
  // VS Code runs a task with `runOn: folderOpen` when the folder opens.
  /(^|\/)\.vscode\/tasks\.json$/,
];

function isToolConfigPath(path: string): boolean {
  const p = foldPath(path);
  return TOOL_CONFIG_NAMES.has(baseName(p)) || TOOL_CONFIG_PATHS.some((re) => re.test(p));
}

function fileKind(path: string, state: FileState): ExecItemKind | undefined {
  if (isHookScriptPath(path)) return 'hook-script';
  if (isLocalActionPath(path)) return 'ci-workflow';
  if (isToolConfigPath(path)) return 'tool-config';
  return executableFileKind(path, state.content, state.executable);
}

const FILE_SUMMARIES: Readonly<Record<string, string>> = {
  'hook-script': 'a script an agent tool runs on its own, from a hook',
  'tool-config':
    'configuration a tool runs code from on its own (install, build, or opening the folder)',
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
  { pointer: '/gcpAuthRefresh', each: 'whole', kind: 'settings-hook' },
  { pointer: '/fileSuggestion', each: 'whole', kind: 'settings-hook' },
  { pointer: '/subagentStatusLine', each: 'whole', kind: 'settings-hook' },
  { pointer: '/proxyAuthHelper', each: 'whole', kind: 'settings-hook' },
  { pointer: '/processWrapper', each: 'whole', kind: 'settings-hook' },
];

/**
 * pnpm 10 reads its settings from `pnpm-workspace.yaml`: what may run install scripts, which code
 * pnpm loads (`configDependencies`, `pnpmfile`), and what dependencies resolve to.
 */
const PNPM_WORKSPACE: readonly Watch[] = [
  { pointer: '/catalog', each: 'member', kind: 'dependency' },
  { pointer: '/catalogs', each: 'member', kind: 'dependency' },
  { pointer: '/overrides', each: 'member', kind: 'dependency' },
  { pointer: '/configDependencies', each: 'member', kind: 'dependency' },
  { pointer: '/onlyBuiltDependencies', each: 'whole', kind: 'dependency' },
  { pointer: '/dangerouslyAllowAllBuilds', each: 'whole', kind: 'dependency' },
  { pointer: '/patchedDependencies', each: 'whole', kind: 'dependency' },
  { pointer: '/packageExtensions', each: 'whole', kind: 'dependency' },
  { pointer: '/pnpmfile', each: 'whole', kind: 'tool-config' },
  { pointer: '/globalPnpmfile', each: 'whole', kind: 'tool-config' },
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

type StructuredKind = 'package-json' | 'settings' | 'cargo' | 'go-mod' | 'pnpm-workspace';

function structuredKind(path: string): StructuredKind | undefined {
  const name = baseName(foldPath(path));
  if (name === 'package.json') return 'package-json';
  if (isToolSettingsFile(path)) return 'settings';
  if (name === 'cargo.toml') return 'cargo';
  if (name === 'go.mod') return 'go-mod';
  if (name === 'pnpm-workspace.yaml' || name === 'pnpm-workspace.yml') return 'pnpm-workspace';
  return undefined;
}

const UNREADABLE_KIND: Readonly<Record<StructuredKind, ExecItemKind>> = {
  'package-json': 'package-script',
  settings: 'settings-hook',
  cargo: 'dependency',
  'go-mod': 'dependency',
  'pnpm-workspace': 'dependency',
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
    // Folded, so `Settings.JSON` is read as the JSON it is on a case-insensitive file system.
    return parseStructured(foldPath(path), text);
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
        : kind === 'pnpm-workspace'
          ? PNPM_WORKSPACE
          : cargoWatches([now, was]);
  return watchedItems(path, was, now, watches);
}

/** Skills, commands and agents: markdown whose front matter Claude Code acts on. */
function isClaudeMarkdown(path: string): boolean {
  return /(^|\/)\.claude\/(agents|commands|skills)\/.+\.md$/.test(foldPath(path));
}

function allowedTools(state: FileState | undefined): string[] | undefined {
  if (state === undefined) return [];
  const text = decodeText(state.content);
  if (text === undefined) return undefined;
  const fm = readFrontMatter(text);
  if (!fm.ok) return undefined;
  if (!Object.hasOwn(fm.data, 'allowed-tools')) return [];
  return allowedToolsEntries(fm.data['allowed-tools']);
}

/**
 * `allowed-tools` in a skill or a command lets the agent use those tools without asking while it is
 * active, and the agent may load a skill on its own: each new entry is an allow rule, like one in
 * `permissions.allow`. Front matter that cannot be read is shown whole.
 */
function frontMatterItems(
  path: string,
  before: FileState | undefined,
  after: FileState,
): ExecItem[] {
  const now = allowedTools(after);
  if (now === undefined) return [fileItem(path, after, 'allow-rule')];
  const was = new Set(allowedTools(before) ?? []);
  return [...new Set(now)]
    .filter((entry) => !was.has(entry))
    .map((entry) => valueItem('allow-rule', path, '/allowed-tools', entry, true));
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
  if (isClaudeMarkdown(path)) out.push(...frontMatterItems(path, before, after));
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
 * Whether a value of a tool settings file (a hook's command, an allow rule) names a file, by its
 * path from the settings' root or from the repository's (a package hook lifted to the root names
 * the package's script).
 */
export function settingsValueNames(settingsPath: string, value: unknown, path: string): boolean {
  const text = canonicalJson(value);
  const root = settingsRoot(settingsPath);
  const relative = root === '.' ? path : posix.relative(root, path);
  return text.includes(path) || (!relative.startsWith('../') && text.includes(relative));
}

/** Links each tool hook to the scripts its command names. */
function linkHooks(items: ExecItem[]): void {
  const files = items.filter((item): item is FileItem => item.source.type === 'file');
  for (const hook of items) {
    if (hook.kind !== 'settings-hook' || hook.source.type !== 'value') continue;
    for (const file of files) {
      if (!settingsValueNames(hook.source.path, hook.source.value, file.source.path)) continue;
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
  /**
   * Tool settings the plan leaves as they are, with their content: a script their hooks or allow
   * rules name is executable too, so a new version of it is asked for even when no hook changed.
   */
  settings?: readonly { path: string; content: Uint8Array }[];
}

/** Where a command in a settings file or in a skill is run from: the directory holding `.claude`. */
function claudeRoot(path: string): string {
  const p = foldPath(path);
  const at = p.startsWith('.claude/') ? 0 : p.indexOf('/.claude/');
  return at <= 0 ? '.' : path.slice(0, at);
}

/** Text of what a tool runs on its own (hooks, helpers) or lets the agent run (allow rules). */
function runnerText(path: string, state: FileState): string | undefined {
  if (isToolSettingsFile(path)) {
    const document = readDocument(path, state);
    if (document === undefined) return undefined;
    const pointers = TOOL_SETTINGS.map((watch) => watch.pointer);
    return canonicalJson(pointers.map((pointer) => at(document, pointer) ?? null));
  }
  if (isClaudeMarkdown(path)) return canonicalJson(allowedTools(state) ?? []);
  return undefined;
}

/**
 * Whether a file is named by a hook command, a helper or an allow rule, by its path from the
 * repository or from the directory the command runs in. A plain text script that a hook runs with
 * `sh scripts/check.sh` has no `#!` and no executable bit, and still runs on its own.
 */
function namedByRunners(
  changes: readonly FileChange[],
  settings: readonly { path: string; content: Uint8Array }[],
): (path: string) => boolean {
  const runners: { root: string; text: string }[] = [];
  const add = (path: string, state: FileState): void => {
    const text = runnerText(path, state);
    if (text !== undefined) runners.push({ root: claudeRoot(path), text });
  };
  const changed = new Set<string>();
  for (const change of changes) {
    if (change.after === undefined) continue;
    changed.add(change.path);
    add(change.path, change.after);
  }
  for (const file of settings) {
    if (!changed.has(file.path)) add(file.path, { content: file.content, executable: false });
  }
  return (path) =>
    runners.some(({ root, text }) => {
      if (text.includes(path)) return true;
      const relative = root === '.' ? path : posix.relative(root, path);
      return relative !== '' && !relative.startsWith('../') && text.includes(relative);
    });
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
  const changes = foldChanges(input.changes);
  for (const change of changes) for (const item of changeItems(change)) add(item);
  const named = namedByRunners(changes, input.settings ?? []);
  for (const { path, before, after } of changes) {
    if (after === undefined || byId.has(`file:${path}`)) continue;
    const same =
      before !== undefined &&
      before.executable === after.executable &&
      bytesEqual(before.content, after.content);
    if (!same && named(path)) add(fileItem(path, after, 'hook-script'));
  }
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

function frontMatterOf(state: FileState | undefined): Record<string, unknown> | undefined {
  if (state === undefined) return {};
  const text = decodeText(state.content);
  if (text === undefined) return undefined;
  const fm = readFrontMatter(text);
  return fm.ok ? fm.data : undefined;
}

/**
 * What a plan writes that the engine never writes in v1 (docs/plan.md, section 5, and the wider
 * list the adapters refuse): `.mcp.json`, plugins, the refused settings keys and the front matter
 * that gives an agent hooks or servers. Only what the plan adds or changes counts: a key the team
 * already had is left alone. A settings file or front matter that cannot be read is refused, since
 * what it holds cannot be ruled out, and Claude Code may read it differently.
 */
export function forbiddenWrites(changes: readonly FileChange[]): string[] {
  const out: string[] = [];
  for (const { path, before, after } of changes) {
    if (after === undefined) continue;
    if (
      before !== undefined &&
      before.executable === after.executable &&
      bytesEqual(before.content, after.content)
    ) {
      continue;
    }
    if (isForbiddenPath(path)) {
      out.push(`${path}: MCP servers are left out of v1, so the engine never writes this file.`);
      continue;
    }
    if (foldPath(path).split('/').includes('.claude-plugin')) {
      out.push(
        `${path}: plugins are left out of v1, so the engine never writes into .claude-plugin.`,
      );
      continue;
    }
    if (isToolSettingsFile(path)) {
      const now = readDocument(path, after);
      if (now === undefined) {
        out.push(
          `${path}: the settings would not be readable, so the keys the engine never writes cannot be ruled out.`,
        );
        continue;
      }
      const was = readDocument(path, before) ?? {};
      for (const pointer of REFUSED_SETTINGS_POINTERS) {
        const value = at(now, pointer);
        if (value !== undefined && !valuesEqual(value, at(was, pointer))) {
          out.push(`${path} ${pointer}: a settings key the engine never writes in v1.`);
        }
      }
    }
    if (isClaudeMarkdown(path)) {
      const now = frontMatterOf(after);
      if (now === undefined) {
        out.push(
          `${path}: its front matter would not be readable, so hooks and servers in it cannot be ruled out.`,
        );
        continue;
      }
      const was = frontMatterOf(before) ?? {};
      for (const key of FORBIDDEN_FRONT_MATTER) {
        if (Object.hasOwn(now, key) && !valuesEqual(now[key], was[key])) {
          out.push(`${path} "${key}": front matter the engine never writes in v1.`);
        }
      }
    }
  }
  return out;
}
