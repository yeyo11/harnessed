/**
 * Commands a harness runs: the starter's `create` and custom scripts. They are argvs (no shell), and
 * anything they download is pinned to an exact version (docs/plan.md, sections 4.5 and 6.3).
 */

const SHELLS = new Set([
  'sh',
  'ash',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'mksh',
  'yash',
  'fish',
  'csh',
  'tcsh',
  'nu',
  'xonsh',
  'elvish',
  'busybox',
  'cmd',
  'powershell',
  'pwsh',
]);

/** Programs that run the program named in their arguments, which is then the one to judge. */
const WRAPPERS = new Set(['env', 'nohup', 'nice', 'time', 'timeout', 'xargs', 'sudo', 'doas']);

const EXACT_VERSION =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

function programName(argv0: string): string {
  const slash = Math.max(argv0.lastIndexOf('/'), argv0.lastIndexOf('\\'));
  return (slash === -1 ? argv0 : argv0.slice(slash + 1)).toLowerCase();
}

/** `bash.exe` and `BASH` are bash too: Windows ignores case and adds an extension. */
function bareProgram(argv0: string): string {
  return programName(argv0).replace(/\.(exe|com|cmd|bat)$/, '');
}

/**
 * Whether the command runs a shell, directly or through a wrapper (`env sh -c …`, `nice bash`):
 * the engine runs an argv so that what the person accepted is what runs, word for word.
 */
export function isShell(argv: readonly string[]): boolean {
  const first = argv[0];
  if (first === undefined) return false;
  const program = bareProgram(first);
  if (SHELLS.has(program)) return true;
  if (!WRAPPERS.has(program)) return false;
  // Which word a wrapper runs depends on its flags (`timeout 10 sh`, `nice -n 5 sh`), so any word
  // after it that names a shell counts; refusing a harmless wrapped command is the safe mistake.
  return argv.slice(1).some((word) => SHELLS.has(bareProgram(word.split('=').pop() ?? '')));
}

/**
 * Package runners that download and run a package, and the subcommands that do it. `undefined`
 * means the program itself downloads (npx, bunx).
 */
const RUNNERS: Readonly<Record<string, readonly string[] | undefined>> = {
  npx: undefined,
  bunx: undefined,
  npm: ['create', 'init', 'exec', 'x'],
  pnpm: ['create', 'dlx'],
  yarn: ['create', 'dlx'],
  bun: ['create', 'x'],
};

/** Flags of the runners above that take a separate value. */
const FLAGS_WITH_VALUE = new Set(['-p', '--package', '-c', '--call', '--registry', '--cache']);

/**
 * The package spec a runner downloads, or `undefined` when the command downloads nothing a runner
 * names (a local tool, `cargo new`, `go mod init`). `null` means a runner with no package found.
 */
export function downloadedSpec(argv: readonly string[]): string | null | undefined {
  const first = argv[0];
  if (first === undefined) return undefined;
  const program = programName(first);
  if (!Object.hasOwn(RUNNERS, program)) return undefined;
  const subcommands = RUNNERS[program];
  let i = 1;
  let sub: string | undefined;
  if (subcommands !== undefined) {
    while (i < argv.length && argv[i]?.startsWith('-')) i++;
    sub = argv[i];
    if (sub === undefined || !subcommands.includes(sub)) return undefined;
    i++;
  }
  for (; i < argv.length; i++) {
    const arg = argv[i] ?? '';
    if (arg === '--') continue;
    if (arg.startsWith('--package=')) return arg.slice('--package='.length);
    if (arg === '-p' || arg === '--package') return argv[i + 1] ?? null;
    if (FLAGS_WITH_VALUE.has(arg)) {
      i++;
      continue;
    }
    if (arg.startsWith('-')) continue;
    return arg;
  }
  // `npm init` with no initializer only writes a package.json.
  return program === 'npm' && sub === 'init' ? undefined : null;
}

/** The version of `name@version` or `@scope/name@version`, if any. */
export function specVersion(spec: string): string | undefined {
  const at = spec.indexOf('@', spec.startsWith('@') ? 1 : 0);
  return at === -1 ? undefined : spec.slice(at + 1);
}

/** Why a command is not pinned, or `undefined` when it is (or downloads nothing). */
export function unpinnedReason(argv: readonly string[], network: boolean): string | undefined {
  const spec = downloadedSpec(argv);
  if (spec === null) return 'runs a package runner without naming the package';
  if (spec === undefined) {
    // A tool this check does not know may still fetch code, and then nothing proves it is pinned.
    return network
      ? `uses the network through "${argv[0] ?? ''}", whose pinning cannot be checked`
      : undefined;
  }
  const version = specVersion(spec);
  if (version === undefined) return `downloads "${spec}" with no version`;
  if (!EXACT_VERSION.test(version)) {
    return `downloads "${spec}", whose version "${version}" is a tag or a range, not an exact version`;
  }
  return undefined;
}
