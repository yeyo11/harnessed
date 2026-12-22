/**
 * What a render knows: the part, the answers and the built-ins (docs/plan.md, section 1.3). Built
 * once per part and target, then handed to the template filler and the `when` evaluator, so both
 * read the same values.
 */

import type { PackageManager, Part } from '../format/types.js';

export type ParamValue = string | boolean | number;

/** The `package.*` built-ins come from the target the part is applied to. */
export interface RenderTarget {
  name: string;
  /** Repository-relative, `.` for the root. */
  path: string;
  /** The path from the target back to the root. */
  rootRel: string;
}

export interface RenderEnv {
  part: Part;
  /** Where the part's paths start in the repository: `.` for the root part, the target for a package. */
  base: string;
  /** Resolved answers: every declared parameter has a value. */
  params: Readonly<Record<string, ParamValue>>;
  /** The built-ins that have a value here; a `package.*` name is absent in the root part. */
  builtins: Readonly<Record<string, string>>;
  /** `undefined` when the repository does not say; `{ "pm": … }` is then false. */
  pm: PackageManager | undefined;
  /** The tool facts that hold at the target (`DETECTED_FACTS`). */
  detected: ReadonlySet<string>;
}

/** How each manager runs a package script and a locally installed binary. */
export const PM_COMMANDS: Readonly<Record<PackageManager, { run: string; exec: string }>> = {
  pnpm: { run: 'pnpm', exec: 'pnpm exec' },
  npm: { run: 'npm run', exec: 'npm exec --' },
  yarn: { run: 'yarn', exec: 'yarn exec' },
  bun: { run: 'bun run', exec: 'bunx' },
};

export interface EnvInput {
  part: Part;
  params: Readonly<Record<string, ParamValue>>;
  projectName: string;
  pm?: PackageManager | undefined;
  /** Required for the package part to have its `package.*` built-ins. */
  target?: RenderTarget | undefined;
  detected?: ReadonlySet<string> | undefined;
}

export function createEnv(input: EnvInput): RenderEnv {
  const builtins: Record<string, string> = { 'project.name': input.projectName };
  if (input.part === 'package' && input.target !== undefined) {
    builtins['package.name'] = input.target.name;
    builtins['package.path'] = input.target.path;
    builtins['package.rootRel'] = input.target.rootRel;
  }
  if (input.pm !== undefined) {
    builtins.pm = input.pm;
    builtins['pm.run'] = PM_COMMANDS[input.pm].run;
    builtins['pm.exec'] = PM_COMMANDS[input.pm].exec;
  }
  return {
    part: input.part,
    base: input.part === 'package' && input.target !== undefined ? input.target.path : '.',
    params: input.params,
    builtins,
    pm: input.pm,
    detected: input.detected ?? new Set(),
  };
}

export function valueToText(value: ParamValue): string {
  return String(value);
}
