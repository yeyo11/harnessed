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

/** Claude Code's project settings files, where hooks and permissions live. */
export function isToolSettingsFile(path: string): boolean {
  return (
    path === '.claude/settings.json' ||
    path === '.claude/settings.local.json' ||
    path.endsWith('/.claude/settings.json') ||
    path.endsWith('/.claude/settings.local.json')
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

/** Files the engine never writes in v1. */
export function isForbiddenPath(path: string): boolean {
  return path === '.mcp.json' || path.endsWith('/.mcp.json');
}

function baseName(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash === -1 ? path : path.slice(slash + 1);
}

export function isWorkflowPath(path: string): boolean {
  return /^\.github\/workflows\/[^/]+\.ya?ml$/.test(path);
}

/** Whether a written file runs, and why. `undefined` means it is text. */
export function executableFileKind(
  path: string,
  content: Uint8Array | undefined,
  executableBit: boolean,
): ExecutableFileKind | undefined {
  if (isWorkflowPath(path)) return 'ci-workflow';
  const name = baseName(path);
  if (GIT_HOOK_DIRS.some((dir) => path.startsWith(dir) || path.includes(`/${dir}`))) {
    return 'git-hook';
  }
  if (GIT_HOOK_FILES.has(name)) return 'git-hook';
  if (BUILD_SCRIPTS.has(name.toLowerCase())) return 'build-script';
  if (content !== undefined && content[0] === 0x23 && content[1] === 0x21) return 'shebang';
  if (executableBit) return 'executable-bit';
  return undefined;
}

/** Whether `pointer` is `ancestor` or lies under it. */
export function pointerWithin(pointer: string, ancestor: string): boolean {
  return ancestor === '' || pointer === ancestor || pointer.startsWith(`${ancestor}/`);
}
