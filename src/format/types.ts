/**
 * The harness format (docs/plan.md, sections 1, 6.1 and 8.1). These types mirror the JSON Schemas in
 * schema/; a value only has one of these types after the schema accepted it.
 */

export type Part = 'root' | 'package';
export type Scope = 'root' | 'package' | 'both';
export type Mode = 'owned' | 'section' | 'extends' | 'seed' | 'keys';
export type PackageManager = 'pnpm' | 'npm' | 'yarn' | 'bun';
export type Ecosystem = 'npm' | 'cargo' | 'go';
export type HookEvent = 'after-edit' | 'before-stop' | 'session-start' | 'before-shell';
export type ScriptWhen = 'apply' | 'update' | 'remove';

/** One value per part; a part the harness's `scope` leaves out has no value. */
export interface PerPart<T> {
  root?: T;
  package?: T;
}

export type Predicate =
  | { param: string; equals: string | boolean | number }
  | { detected: string }
  | { pm: PackageManager }
  | { all: Predicate[] }
  | { any: Predicate[] }
  | { not: Predicate };

export type Detector =
  | { file: string }
  | { dependency: string; ecosystem?: Ecosystem }
  | { workspace: PackageManager | 'cargo' | 'go' }
  | { not: Detector };

export type ParamSpec =
  | {
      type: 'string';
      description: string;
      default: string;
      enum?: string[];
      pattern?: string;
      maxLength?: number;
    }
  | { type: 'boolean'; description: string; default: boolean }
  | { type: 'integer'; description: string; default: number; minimum?: number; maximum?: number };

export interface FileEntry {
  /** Destination relative to the part's root; the source is `files/<part>/<path>`. */
  path: string;
  mode: Mode;
  template?: boolean;
  when?: Predicate;
  /** Only `true`: a declaration may make a file stricter, never less strict. */
  executable?: true;
  /** Mode `section`: the name after `#` in the markers. */
  section?: string;
  /** Mode `keys`: the JSON Pointers the harness owns in the file. */
  keys?: string[];
  /** Mode `extends`: a file of the part's tree seeded at `path` as the team's stub. */
  stub?: string;
}

export interface HookIntent {
  event: HookEvent;
  /** A harness path under `intent/hooks/`. */
  script: string;
  blocking: boolean;
  globs?: string[];
  when?: Predicate;
}

/** Harness paths (`intent/<kind>/…`) of the neutral intent the adapters receive for one part. */
export interface Intent {
  instructions?: string[];
  rules?: string[];
  skills?: string[];
  agents?: string[];
  commands?: string[];
  hooks?: HookIntent[];
  permissions?: { deny?: string[]; allow?: string[] };
}

export interface Checks {
  lint?: string;
  typecheck?: string;
  test?: string;
  build?: string;
  format?: string;
}

/** Name to exact version. */
export type DependencyMap = Record<string, string>;
export interface DependencyGroups {
  prod?: DependencyMap;
  dev?: DependencyMap;
}
export type Dependencies = Partial<Record<Ecosystem, DependencyGroups>>;

export interface ScriptEntry {
  id: string;
  command: string[];
  when: ScriptWhen;
  part?: Part;
  why?: string;
}

export interface CreateEntry {
  command: string[];
  network: boolean;
  expects: string[];
  why?: string;
}

export interface ReleaseEntry {
  tool: 'release-please' | 'changesets' | 'cargo-release' | 'goreleaser';
  keys?: string[];
}

export interface HarnessManifest {
  schema: 1;
  id: string;
  version: string;
  summary: string;
  description?: string;
  stacks: string[];
  engines: { harnessed: string; 'claude-code'?: string };
  detect?: Detector[];
  scope: Scope;
  params?: Record<string, ParamSpec>;
  requires?: { id: string; range: string }[];
  after?: string[];
  conflicts?: string[];
  overrides?: string[];
  files?: PerPart<FileEntry[]>;
  intent?: PerPart<Intent>;
  checks?: PerPart<Checks>;
  dependencies?: PerPart<Dependencies>;
  scripts?: ScriptEntry[];
  create?: CreateEntry;
  release?: ReleaseEntry;
}

export type GithubPermissionLevel = 'read' | 'write' | 'none';

export interface CiDeclaration {
  /** `.github/workflows/<name>.yml`, relative to the root part. */
  file: string;
  permissions: Record<string, GithubPermissionLevel>;
  secrets: string[];
  /** `owner/repo[/path]@<40-char sha>` or `docker://image@sha256:…`. */
  actions: string[];
}

export interface PermissionsManifest {
  hooks?: { event: HookEvent; script: string; why: string }[];
  scripts?: { id: string; command: string[]; when: ScriptWhen; why?: string }[];
  create?: { command: string[]; network: boolean; why?: string };
  /** `name@version` per ecosystem. */
  dependencies?: Partial<Record<Ecosystem, string[]>>;
  ci?: CiDeclaration[];
  packageScripts?: string[];
  /** JSON Pointers into tool settings files. */
  settings?: string[];
  allow?: string[];
  files?: { path: string; why: string }[];
  network?: string[];
}

export interface IndexVersion {
  version: string;
  commit: string;
  tree: string;
  publishedAt: string;
  engines: { harnessed: string } & Record<string, string>;
  adapters: Record<string, string>;
  evalReport?: { path: string; tree: string };
}

export interface IndexHarness {
  id: string;
  path: string;
  summary: string;
  stacks: string[];
  detect: Detector[];
  maintainers: string[];
  versions: IndexVersion[];
}

export interface Revocation {
  id: string;
  versions?: string[];
  commits?: string[];
  reason: string;
  advisory?: string;
}

export interface LibraryIndex {
  schema: 1;
  library: { name: string; namespace: string };
  harnesses: IndexHarness[];
  revoked: Revocation[];
}

/** One file of a harness directory, as read from disk or built in memory. */
export interface SourceFile {
  bytes: Uint8Array;
  /** Any executable bit is set. */
  executable: boolean;
  /** The entry is a symbolic link; its target is never followed. */
  symlink: boolean;
}

/** A harness directory: forward-slash paths relative to it, to their content. */
export type HarnessSource = ReadonlyMap<string, SourceFile>;
