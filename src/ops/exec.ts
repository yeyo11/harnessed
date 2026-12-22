/**
 * The command runner the CLI uses until the execution task (E5) provides its own: an argv (never a
 * shell), stdin closed, a timeout that kills, output captured, and an environment reduced to what
 * a toolchain needs to find itself. Credentials in variables (tokens, keys) are not passed.
 */

import { spawn } from 'node:child_process';
import type { Exec, ExecResult } from './types.js';

const PASSED = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'TMPDIR',
  'TEMP',
  'TMP',
  'SYSTEMROOT',
  'PNPM_HOME',
  'COREPACK_HOME',
  'CARGO_HOME',
  'RUSTUP_HOME',
  'GOPATH',
  'GOROOT',
  'GOMODCACHE',
  'GOCACHE',
];

const LIMIT = 1024 * 1024;

export function childEnv(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = { CI: '1' };
  for (const name of PASSED) {
    const value = source[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

export const spawnExec: Exec = (request) =>
  new Promise<ExecResult>((resolve) => {
    const [program, ...args] = request.argv;
    if (program === undefined) {
      resolve({ code: null, signal: null, stdout: '', stderr: 'empty command', timedOut: false });
      return;
    }
    const child = spawn(program, args, {
      cwd: request.cwd,
      env: childEnv(),
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, request.timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      if (stdout.length < LIMIT) stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < LIMIT) stderr += chunk.toString('utf8');
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ code: null, signal: null, stdout, stderr: `${stderr}${error.message}`, timedOut });
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr, timedOut });
    });
  });
