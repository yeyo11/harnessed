/**
 * Running git without running the repository's code (docs/plan.md, section 4.1). Every call nulls
 * the hooks path and turns off the file-system monitor, both of which name programs; diffs add
 * `--no-textconv --no-ext-diff` (see {@link diffArgs}). Variables a calling hook may have set
 * (`GIT_DIR`, `GIT_INDEX_FILE`, …) are dropped, so git works on the directory it is given.
 */

import { spawn } from 'node:child_process';

export class GitError extends Error {
  override readonly name = 'GitError';
  constructor(
    message: string,
    readonly code: number | null,
    readonly stderr: string,
  ) {
    super(message);
  }
}

export interface GitResult {
  code: number;
  stdout: Buffer;
  stderr: string;
}

export interface GitOptions {
  cwd: string;
  input?: Uint8Array | string;
  /** Exit codes that are not errors (for example 1 from `git diff --no-index`). */
  okCodes?: readonly number[];
  /** Kills git after this long; for calls that wait on a network or a person's credential helper. */
  timeoutMs?: number;
  /** Variables added to git's environment (it still drops the repository-chosen `GIT_*` ones). */
  env?: Readonly<Record<string, string>>;
}

/** Configuration given on every call: nothing in it may start a program the repository chose. */
export const SAFE_CONFIG: readonly string[] = [
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.pager=cat',
  '-c',
  'color.ui=false',
];

/** Flags for every command that prints a diff: no conversion and no external diff program. */
export const DIFF_SAFETY: readonly string[] = ['--no-textconv', '--no-ext-diff', '--no-color'];

const KEPT_GIT_VARIABLES = new Set([
  'GIT_AUTHOR_NAME',
  'GIT_AUTHOR_EMAIL',
  'GIT_AUTHOR_DATE',
  'GIT_COMMITTER_NAME',
  'GIT_COMMITTER_EMAIL',
  'GIT_COMMITTER_DATE',
  'GIT_CONFIG_NOSYSTEM',
  'GIT_CONFIG_GLOBAL',
]);

function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (name.startsWith('GIT_') && !KEPT_GIT_VARIABLES.has(name)) continue;
    env[name] = value;
  }
  env.GIT_TERMINAL_PROMPT = '0';
  env.LC_ALL = 'C';
  return env;
}

export function git(args: readonly string[], options: GitOptions): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', [...SAFE_CONFIG, ...args], {
      cwd: options.cwd,
      env: { ...gitEnv(), ...options.env },
      stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      shell: false,
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout?.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => err.push(chunk));
    let timedOut = false;
    const timer =
      options.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            child.kill('SIGKILL');
          }, options.timeoutMs);
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(new GitError(`could not run git: ${error.message}`, null, ''));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new GitError(`git ${args[0] ?? ''} timed out`, null, ''));
        return;
      }
      const stderr = Buffer.concat(err).toString('utf8');
      const result = { code: code ?? -1, stdout: Buffer.concat(out), stderr };
      if (code === 0 || (code !== null && options.okCodes?.includes(code))) resolve(result);
      else {
        const detail = stderr.trim().split('\n').slice(-3).join(' ') || `exit code ${code}`;
        reject(new GitError(`git ${args[0] ?? ''} failed: ${detail}`, code, stderr));
      }
    });
    if (child.stdin !== null) {
      // git may exit before reading all of it; its exit code tells what happened.
      child.stdin.on('error', () => undefined);
      child.stdin.end(options.input);
    }
  });
}

/** Runs git and returns its standard output as trimmed text. */
export async function gitText(args: readonly string[], options: GitOptions): Promise<string> {
  return (await git(args, options)).stdout.toString('utf8').trim();
}
