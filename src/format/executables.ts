/**
 * What counts as executable (docs/plan.md, section 6.2), by path and content. Validate uses it to
 * refuse undeclared executables; consent uses it to decide which items need an accepted hash.
 */

export type ExecutableFileKind =
  /** A GitHub Actions workflow: runs on every push. */
  | 'ci-workflow'
  /** A git hook or a hook manager's configuration: runs on commit. */
  | 'git-hook'
  /** A Makefile, justfile or build.rs: runs on build. */
  | 'build-script'
  /** Starts with `#!`. */
  | 'shebang'
  /** Has an executable bit in the harness, or the manifest declares it executable. */
  | 'executable-bit';

const GIT_HOOK_DIRS = ['.githooks/', '.husky/'];
const GIT_HOOK_FILES = new Set([
  'lefthook.yml',
  'lefthook.yaml',
  '.lefthook.yml',
  '.lefthook.yaml',
  '.pre-commit-config.yaml',
  '.pre-commit-config.yml',
]);
const BUILD_SCRIPTS = new Set(['makefile', 'gnumakefile', 'justfile', '.justfile', 'build.rs']);

/** npm runs these on its own, at install, pack or publish. */
export const LIFECYCLE_SCRIPTS: readonly string[] = [
  'preinstall',
  'install',
  'postinstall',
  'prepare',
  'preprepare',
  'postprepare',
  'prepublish',
  'prepublishOnly',
  'prepack',
  'postpack',
  'publish',
  'postpublish',
  'dependencies',
];

/**
 * Paths are classified without regard to case: on macOS and Windows `.Claude/Settings.json` is the
 * file Claude Code reads as `.claude/settings.json`, so a check comparing exact bytes could be
 * walked around by changing one letter. Reading a path more strictly on a case-sensitive system
 * costs nothing.
 */
export function foldPath(path: string): string {
  return path.toLowerCase();
}

/**
 * Why a path names, on some file system, another file than it seems to, or `undefined`. Windows
 * drops a trailing dot or space (`.git.` is `.git`), reads `name:stream` as a stream of `name`, and
 * answers to 8.3 short names (`GIT~1` is `.git`); the checks by name would not see those.
 */
export function fileSystemAliasReason(path: string): string | undefined {
  for (const segment of path.split('/')) {
    if ([...segment].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f)) {
      return 'has a control character in it';
    }
    if (segment.includes(':')) return 'has a ":" in it (an alternate stream on Windows)';
    if (segment.includes('\\')) return 'has a backslash in it';
    if (/[. ]$/.test(segment) && segment !== '.' && segment !== '..') {
      return `has "${segment}", which Windows reads without its trailing dot or space`;
    }
    if (/~\d/.test(segment)) return `has "${segment}", which may be a Windows short name`;
  }
  return undefined;
}

/** Claude Code's project settings files, where hooks and permissions live. */
export function isToolSettingsFile(path: string): boolean {
  const p = foldPath(path);
  return (
    p === '.claude/settings.json' ||
    p === '.claude/settings.local.json' ||
    p.endsWith('/.claude/settings.json') ||
    p.endsWith('/.claude/settings.local.json')
  );
}

/** Settings keys that widen what runs: a pointer at or under one of these is an executable item. */
export const EXECUTABLE_SETTINGS_POINTERS: readonly string[] = ['/hooks', '/permissions/allow'];

/**
 * Settings keys the engine never writes in v1 (docs/plan.md, section 5): the keys of past CVEs, and
 * MCP servers and plugins, which v1 leaves out.
 */
export const FORBIDDEN_SETTINGS_POINTERS: readonly string[] = [
  '/env',
  '/apiKeyHelper',
  '/permissions/defaultMode',
  '/enableAllProjectMcpServers',
  '/enabledMcpjsonServers',
  '/enabledPlugins',
  '/extraKnownMarketplaces',
];

/**
 * Settings keys that make Claude Code run a command of the repository's choosing, or reach outside
 * it, beyond those section 5 names: refused for the same reason `apiKeyHelper` is.
 */
export const COMMAND_SETTINGS_POINTERS: readonly string[] = [
  '/awsAuthRefresh',
  '/awsCredentialExport',
  '/otelHeadersHelper',
  '/statusLine',
  '/permissions/additionalDirectories',
  // Read from the settings schema of Claude Code 2.1.327 (2026-12-22): each is a command or an
  // argv Claude Code runs on its own.
  '/gcpAuthRefresh',
  '/fileSuggestion',
  '/subagentStatusLine',
  '/proxyAuthHelper',
  '/processWrapper',
  '/policyHelper',
];

/** Every settings key the engine refuses to write: validate, the adapters and consent share it. */
export const REFUSED_SETTINGS_POINTERS: readonly string[] = [
  ...FORBIDDEN_SETTINGS_POINTERS,
  ...COMMAND_SETTINGS_POINTERS,
];

/** Files the engine never writes in v1. */
export function isForbiddenPath(path: string): boolean {
  const p = foldPath(path);
  return p === '.mcp.json' || p.endsWith('/.mcp.json');
}

function baseName(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash === -1 ? path : path.slice(slash + 1);
}

export function isWorkflowPath(path: string): boolean {
  return /^\.github\/workflows\/[^/]+\.ya?ml$/i.test(path);
}

/** Whether a written file runs, and why. `undefined` means it is text. */
export function executableFileKind(
  path: string,
  content: Uint8Array | undefined,
  executableBit: boolean,
): ExecutableFileKind | undefined {
  if (isWorkflowPath(path)) return 'ci-workflow';
  const p = foldPath(path);
  const name = baseName(p);
  if (GIT_HOOK_DIRS.some((dir) => p.startsWith(dir) || p.includes(`/${dir}`))) {
    return 'git-hook';
  }
  if (GIT_HOOK_FILES.has(name)) return 'git-hook';
  if (BUILD_SCRIPTS.has(name)) return 'build-script';
  if (content !== undefined && content[0] === 0x23 && content[1] === 0x21) return 'shebang';
  if (executableBit) return 'executable-bit';
  return undefined;
}

/** Whether `pointer` is `ancestor` or lies under it. */
export function pointerWithin(pointer: string, ancestor: string): boolean {
  return ancestor === '' || pointer === ancestor || pointer.startsWith(`${ancestor}/`);
}
