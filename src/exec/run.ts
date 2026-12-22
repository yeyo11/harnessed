/**
 * Running what a plan runs: a harness's scripts, a starter's `create`, a lockfile refresh. A
 * command that is an executable item runs only with its accepted hash, computed again from the
 * argv about to run; a lockfile-only refresh runs no dependency code, so the dependencies it
 * resolves were the items the person accepted.
 */

import { assertConsented, type Consents } from '../consent/consent.js';
import type { CommandItem } from '../consent/items.js';
import { DEFAULT_TIMEOUT_MS, type Exec, type ExecResult, runCommand } from './exec.js';
import type { RefreshStep } from './refresh.js';

export interface RunOptions {
  exec: Exec;
  consents: Consents;
  /** Absolute: the temporary worktree, or the target inside it. */
  cwd: string;
  timeoutMs?: number;
  env?: Readonly<Record<string, string>>;
}

/** Runs a script or `create` item; throws a ConsentError before starting anything not accepted. */
export async function runItem(item: CommandItem, options: RunOptions): Promise<ExecResult> {
  assertConsented([item], options.consents);
  return runCommand(options.exec, {
    argv: item.source.argv,
    cwd: options.cwd,
    env: options.env ?? {},
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  });
}

/** Runs a lockfile refresh; one that is an install (Yarn 1) needs its item accepted first. */
export async function runRefresh(
  step: RefreshStep,
  options: Omit<RunOptions, 'cwd' | 'env'>,
): Promise<ExecResult> {
  if (step.item !== undefined) assertConsented([step.item], options.consents);
  return runCommand(options.exec, {
    argv: step.argv,
    cwd: step.cwd,
    env: step.env,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  });
}
