/**
 * Refreshing a dependency lockfile after a harness changed the dependencies (docs/plan.md, section
 * 6.3), without running dependency code: each manager's lockfile-only mode, with lifecycle scripts
 * and install-time hooks off. Where a manager has no such mode (Yarn 1), the refresh is an install
 * with scripts disabled, and that install is an executable item the person must accept.
 */

import { type CommandItem, commandItem } from '../consent/items.js';

export type LockfileManager = 'pnpm' | 'npm' | 'yarn' | 'bun' | 'cargo' | 'go';

export interface RefreshInput {
  manager: LockfileManager;
  /** Absolute: the directory holding the manifest whose lockfile is refreshed. */
  cwd: string;
  /** The same directory, repository-relative (`.` for the root): it names the consent item. */
  target: string;
  /** Cargo: whether `Cargo.lock` exists (an existing one is updated minimally, not rebuilt). */
  lockfileExists?: boolean;
  /** Yarn: the version from `packageManager`; unknown counts as Yarn 1, the stricter case. */
  version?: string;
}

export interface RefreshStep {
  manager: LockfileManager;
  argv: readonly string[];
  cwd: string;
  env: Readonly<Record<string, string>>;
  /** Plain English, for the plan. */
  summary: string;
  /** Set when the refresh is an install the person must accept (Yarn 1); `undefined` otherwise. */
  item?: CommandItem;
}

function major(version: string | undefined): number | undefined {
  const match = version === undefined ? null : /^v?(\d+)\./.exec(version);
  return match?.[1] === undefined ? undefined : Number(match[1]);
}

export function refreshStep(input: RefreshInput): RefreshStep {
  const { manager, cwd } = input;
  const step = (
    argv: string[],
    summary: string,
    env: Record<string, string> = {},
  ): RefreshStep => ({ manager, argv, cwd, env, summary });
  switch (manager) {
    case 'pnpm':
      return step(
        [
          'pnpm',
          'install',
          '--lockfile-only',
          '--ignore-scripts',
          // `.pnpmfile.cjs` is code pnpm runs while it resolves.
          '--ignore-pnpmfile',
          '--no-frozen-lockfile',
        ],
        'Refresh pnpm-lock.yaml without installing or running anything.',
      );
    case 'npm':
      return step(
        ['npm', 'install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund'],
        'Refresh package-lock.json without installing or running anything.',
      );
    case 'bun':
      return step(
        ['bun', 'install', '--lockfile-only', '--ignore-scripts'],
        'Refresh bun.lock without installing or running anything.',
      );
    case 'yarn': {
      const yarnMajor = major(input.version);
      if (yarnMajor !== undefined && yarnMajor >= 2) {
        return step(
          ['yarn', 'install', '--mode=update-lockfile'],
          'Refresh yarn.lock without linking or building packages.',
          { YARN_ENABLE_SCRIPTS: '0', YARN_ENABLE_IMMUTABLE_INSTALLS: '0' },
        );
      }
      // Yarn 1 cannot write its lockfile without installing; scripts stay off, and the person
      // accepts the install because it downloads and unpacks every dependency.
      const argv = ['yarn', 'install', '--ignore-scripts', '--non-interactive', '--no-progress'];
      return {
        ...step(argv, 'Install with Yarn 1 to refresh yarn.lock, with lifecycle scripts disabled.'),
        item: commandItem({
          kind: 'install',
          id: `install:${input.target}`,
          argv,
          why: 'Yarn 1 has no lockfile-only mode: refreshing yarn.lock installs the dependencies, with lifecycle scripts disabled.',
        }),
      };
    }
    case 'cargo':
      // `generate-lockfile` rebuilds an existing lock with the latest version of every crate;
      // `update --workspace` adds what is new and leaves the team's pins alone.
      return input.lockfileExists === true
        ? step(
            ['cargo', 'update', '--workspace'],
            'Add the new crates to Cargo.lock, keeping every other pinned version.',
            { CARGO_TERM_COLOR: 'never' },
          )
        : step(['cargo', 'generate-lockfile'], 'Create Cargo.lock without building anything.', {
            CARGO_TERM_COLOR: 'never',
          });
    case 'go':
      return step(
        ['go', 'mod', 'tidy'],
        'Refresh go.mod and go.sum without building anything.',
        // A `toolchain` line must not make go download and run another toolchain.
        { GOTOOLCHAIN: 'local' },
      );
  }
}
