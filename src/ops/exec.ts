/**
 * The command runner the CLI gives the operations: E5's `nodeExec` behind the operations' `Exec`
 * seam. An argv (never a shell), stdin closed, a timeout that stops the whole process group (a
 * `create-*` CLI's children included), output captured, and an allowlisted environment without
 * credentials.
 */

import { scrubEnv } from '../exec/env.js';
import { nodeExec } from '../exec/exec.js';
import type { Exec, ExecResult } from './types.js';

/** Every command knows it runs unattended: no prompts, no interactive progress. */
const ADDED = { CI: '1' };

/** The environment a command gets: E5's allowlist of `source`, plus `CI=1`. */
export function childEnv(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return scrubEnv(source, ADDED);
}

export const spawnExec: Exec = async (request) => {
  const result = await nodeExec({
    argv: request.argv,
    cwd: request.cwd,
    env: ADDED,
    timeoutMs: request.timeoutMs,
  });
  const out: ExecResult = {
    code: result.exitCode,
    signal: result.signal,
    stdout: result.stdout,
    stderr: result.error === undefined ? result.stderr : `${result.stderr}${result.error}`,
    timedOut: result.timedOut,
  };
  return out;
};
