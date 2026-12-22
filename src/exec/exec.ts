/**
 * Running a command (docs/plan.md, section 6.3): an argv, never a shell; a working directory; a
 * timeout; output captured to show; no stdin, so a CLI that asks a question gets end-of-file
 * instead of waiting forever; and an environment with no credentials. The engine runs commands
 * only through an {@link Exec}, which a host such as Claudio injects to add its own process
 * tracking and limits.
 */

import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { isShell } from '../validate/commands.js';
import { scrubEnv } from './env.js';

export interface ExecCommand {
  argv: readonly string[];
  /** Absolute. */
  cwd: string;
  /**
   * Variables the engine sets for this command, added to a credential-free base. An injected
   * {@link Exec} must build that base itself (Claudio's `childEnv`) and never pass its own
   * environment through.
   */
  env: Readonly<Record<string, string>>;
  timeoutMs: number;
}

export interface ExecResult {
  /** `null` when the process did not exit on its own (a signal, a timeout, or it never started). */
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  /** Output past {@link MAX_OUTPUT_BYTES} per stream was dropped. */
  truncated: boolean;
  /** Why the process could not start (the program is not on the PATH, …). */
  error?: string;
}

export type Exec = (command: ExecCommand) => Promise<ExecResult>;

/** Ten minutes: a `create-*` CLI or a lockfile refresh on a slow network fits. */
export const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
/** No command the engine runs needs more than an hour; a larger value is a mistake. */
export const MAX_TIMEOUT_MS = 60 * 60 * 1000;
/** Per stream. Enough to show what went wrong; more would only fill memory. */
export const MAX_OUTPUT_BYTES = 1024 * 1024;
/** Between asking a timed-out process to stop and killing it. */
const KILL_GRACE_MS = 2000;

export class ExecError extends Error {
  override readonly name = 'ExecError';
}

/** Refuses a command the engine must not run, whatever {@link Exec} runs it. */
export function checkCommand(command: ExecCommand): void {
  const { argv } = command;
  if (argv.length === 0 || argv[0] === '') {
    throw new ExecError('The command is empty; give the program and its arguments as an argv.');
  }
  for (const arg of argv) {
    if (typeof arg !== 'string') throw new ExecError('Every argument of a command must be text.');
    if (arg.includes('\0')) throw new ExecError('An argument of the command contains a NUL.');
  }
  if (isShell(argv)) {
    throw new ExecError(
      `The command runs a shell (${argv[0]}); the engine runs a program and its arguments only.`,
    );
  }
  if (!isAbsolute(command.cwd)) {
    throw new ExecError(`The working directory "${command.cwd}" must be an absolute path.`);
  }
  if (
    !Number.isFinite(command.timeoutMs) ||
    command.timeoutMs <= 0 ||
    command.timeoutMs > MAX_TIMEOUT_MS
  ) {
    throw new ExecError(
      `The timeout must be between 1 ms and ${MAX_TIMEOUT_MS} ms, not ${command.timeoutMs}.`,
    );
  }
}

class Capture {
  private readonly chunks: Buffer[] = [];
  private size = 0;
  truncated = false;

  add(chunk: Buffer): void {
    const room = MAX_OUTPUT_BYTES - this.size;
    if (room <= 0) {
      this.truncated = true;
      return;
    }
    const kept = chunk.length > room ? chunk.subarray(0, room) : chunk;
    if (kept.length < chunk.length) this.truncated = true;
    this.chunks.push(kept);
    this.size += kept.length;
  }

  text(): string {
    return Buffer.concat(this.chunks).toString('utf8');
  }
}

/**
 * The engine's own {@link Exec}: `spawn` without a shell, in a process group of its own so a
 * timeout stops the children a CLI started too, with the environment from {@link scrubEnv}.
 */
export const nodeExec: Exec = (command) => {
  checkCommand(command);
  const [program, ...args] = command.argv as [string, ...string[]];
  const posix = process.platform !== 'win32';
  return new Promise((resolve) => {
    const stdout = new Capture();
    const stderr = new Capture();
    let timedOut = false;
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;

    const child = spawn(program, args, {
      cwd: command.cwd,
      env: scrubEnv(process.env, command.env),
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      detached: posix,
    });

    const signalTree = (signal: NodeJS.Signals): void => {
      if (child.pid === undefined) return;
      try {
        if (posix) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch {
        // Already gone.
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      signalTree('SIGTERM');
      killTimer = setTimeout(() => signalTree('SIGKILL'), KILL_GRACE_MS);
    }, command.timeoutMs);

    const finish = (result: Omit<ExecResult, 'stdout' | 'stderr' | 'truncated' | 'timedOut'>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer !== undefined) clearTimeout(killTimer);
      // A child the command left behind dies with it: nothing the engine started outlives it.
      signalTree('SIGKILL');
      resolve({
        ...result,
        timedOut,
        stdout: stdout.text(),
        stderr: stderr.text(),
        truncated: stdout.truncated || stderr.truncated,
      });
    };

    child.stdout?.on('data', (chunk: Buffer) => stdout.add(chunk));
    child.stderr?.on('data', (chunk: Buffer) => stderr.add(chunk));
    child.on('error', (error: NodeJS.ErrnoException) => {
      const reason =
        error.code === 'ENOENT'
          ? `${program} was not found on the PATH.`
          : `${program} could not be started: ${error.message}`;
      finish({ exitCode: null, signal: null, error: reason });
    });
    child.on('close', (code, signal) => finish({ exitCode: code, signal }));
  });
};

/** Runs a checked command through `exec`, so an injected one gets the same refusals. */
export async function runCommand(exec: Exec, command: ExecCommand): Promise<ExecResult> {
  checkCommand(command);
  return exec(command);
}

/** The result as one plain-English line, for errors and the operation's output. */
export function describeResult(argv: readonly string[], result: ExecResult): string {
  const what = argv.join(' ');
  if (result.error !== undefined) return `${what}: ${result.error}`;
  if (result.timedOut) return `${what} did not finish in time and was stopped.`;
  if (result.exitCode === 0) return `${what} finished.`;
  if (result.exitCode !== null) return `${what} failed with exit code ${result.exitCode}.`;
  return `${what} was stopped by ${result.signal ?? 'a signal'}.`;
}

export function succeeded(result: ExecResult): boolean {
  return result.exitCode === 0 && !result.timedOut && result.error === undefined;
}
