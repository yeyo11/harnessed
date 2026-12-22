import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { ConsentError } from '../consent/consent.js';
import { EnvError, scrubEnv } from './env.js';
import {
  checkCommand,
  describeResult,
  type Exec,
  type ExecCommand,
  ExecError,
  MAX_OUTPUT_BYTES,
  nodeExec,
  runCommand,
  succeeded,
} from './exec.js';
import { refreshStep } from './refresh.js';
import { runRefresh } from './run.js';

const node = process.execPath;
const scratch = mkdtempSync(join(tmpdir(), 'harnessed-exec-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function command(argv: string[], extra: Partial<ExecCommand> = {}): ExecCommand {
  return { argv, cwd: scratch, env: {}, timeoutMs: 20_000, ...extra };
}

describe('scrubEnv', () => {
  const source = {
    PATH: '/usr/bin',
    HOME: '/home/a',
    LANG: 'en_GB.UTF-8',
    LC_ALL: 'C',
    TMPDIR: '/tmp',
    GITHUB_TOKEN: 'ghp_x',
    GH_TOKEN: 'x',
    NPM_TOKEN: 'x',
    npm_config__authToken: 'x',
    ANTHROPIC_API_KEY: 'sk-ant',
    AWS_SECRET_ACCESS_KEY: 'x',
    AWS_ACCESS_KEY_ID: 'x',
    SSH_AUTH_SOCK: '/run/agent',
    GIT_ASKPASS: '/bin/askpass',
    NODE_OPTIONS: '--require ./evil.js',
    CLAUDE_CODE_OAUTH_TOKEN: 'x',
    HTTPS_PROXY: 'http://proxy.internal:3128',
    http_proxy: 'http://user:secret@proxy.internal:3128',
    NO_PROXY: 'localhost',
    UNSET: undefined,
  };

  it('keeps what tools need and drops every credential', () => {
    expect(scrubEnv(source, {}, 'linux')).toEqual({
      PATH: '/usr/bin',
      HOME: '/home/a',
      LANG: 'en_GB.UTF-8',
      LC_ALL: 'C',
      TMPDIR: '/tmp',
      HTTPS_PROXY: 'http://proxy.internal:3128',
      NO_PROXY: 'localhost',
      NO_COLOR: '1',
    });
  });

  it('adds what the engine sets, and refuses a bad name or a NUL', () => {
    expect(scrubEnv({}, { GOTOOLCHAIN: 'local' }, 'linux')).toEqual({
      NO_COLOR: '1',
      GOTOOLCHAIN: 'local',
    });
    expect(() => scrubEnv({}, { 'A=B': 'x' }, 'linux')).toThrow(EnvError);
    expect(() => scrubEnv({}, { A: 'x\0y' }, 'linux')).toThrow(EnvError);
  });

  it('matches names without case on Windows only', () => {
    expect(scrubEnv({ Path: 'C:\\bin', SystemRoot: 'C:\\Windows' }, {}, 'win32')).toEqual({
      Path: 'C:\\bin',
      SystemRoot: 'C:\\Windows',
      NO_COLOR: '1',
    });
    expect(scrubEnv({ Path: '/bin' }, {}, 'linux')).toEqual({ NO_COLOR: '1' });
  });

  it('drops a proxy it cannot read when it may hold a user', () => {
    expect(scrubEnv({ HTTPS_PROXY: 'user@[bad' }, {}, 'linux')).toEqual({ NO_COLOR: '1' });
  });
});

describe('checkCommand', () => {
  it('refuses what is not a plain argv in an absolute directory with a sane timeout', () => {
    for (const argv of [
      [],
      [''],
      ['sh', '-c', 'echo'],
      ['/bin/bash', 'x'],
      ['cmd.exe', '/c'],
      ['pwsh'],
    ]) {
      expect(() => checkCommand(command(argv))).toThrow(ExecError);
    }
    expect(() => checkCommand(command(['node', 'a\0b']))).toThrow(/NUL/);
    expect(() => checkCommand(command(['node'], { cwd: 'relative' }))).toThrow(/absolute/);
    for (const timeoutMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 2 * 60 * 60 * 1000]) {
      expect(() => checkCommand(command(['node'], { timeoutMs }))).toThrow(/timeout/);
    }
  });

  it('applies to an injected exec too: a refused command never reaches it', async () => {
    const exec = vi.fn<Exec>();
    await expect(runCommand(exec, command(['bash', '-c', 'id']))).rejects.toThrow(ExecError);
    expect(exec).not.toHaveBeenCalled();
  });
});

describe('nodeExec', () => {
  it('passes arguments as they are, with no shell to expand them', async () => {
    const tricky = '$(touch pwned); `id` && echo $HOME > x | y';
    const result = await nodeExec(command([node, '-e', 'console.log(process.argv[1])', tricky]));
    expect(result.stdout).toBe(`${tricky}\n`);
    expect(succeeded(result)).toBe(true);
    expect(existsSync(join(scratch, 'pwned'))).toBe(false);
  });

  it('runs with a scrubbed environment plus the command’s own variables', async () => {
    vi.stubEnv('GITHUB_TOKEN', 'ghp_secret');
    vi.stubEnv('NODE_OPTIONS', '--no-warnings');
    try {
      const result = await nodeExec(
        command(
          [
            node,
            '-e',
            'console.log(JSON.stringify([process.env.GITHUB_TOKEN ?? null, process.env.NODE_OPTIONS ?? null, process.env.GOTOOLCHAIN, process.env.NO_COLOR]))',
          ],
          { env: { GOTOOLCHAIN: 'local' } },
        ),
      );
      expect(JSON.parse(result.stdout)).toEqual([null, null, 'local', '1']);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('runs in the given directory and gives a CLI that reads stdin end-of-file at once', async () => {
    const result = await nodeExec(
      command([
        node,
        '-e',
        "process.stdin.resume(); process.stdin.on('end', () => console.log(process.cwd()))",
      ]),
    );
    expect(result.stdout.trim()).toBe(scratch);
  });

  it('reports the exit code and stderr of a failure', async () => {
    const result = await nodeExec(command([node, '-e', "console.error('boom'); process.exit(3)"]));
    expect(result).toMatchObject({ exitCode: 3, timedOut: false, stderr: 'boom\n' });
    expect(succeeded(result)).toBe(false);
    expect(describeResult(['create-x'], result)).toBe('create-x failed with exit code 3.');
  });

  it('says plainly when the program does not exist', async () => {
    const result = await nodeExec(command(['harnessed-no-such-program-x']));
    expect(result.error).toBe('harnessed-no-such-program-x was not found on the PATH.');
    expect(succeeded(result)).toBe(false);
  });

  it('stops a command at its timeout, with the children it started', async () => {
    const marker = join(scratch, 'grandchild-survived');
    const grandchild = `setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'x'), 1500)`;
    const parent = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], { stdio: 'ignore' }); setInterval(() => {}, 1000)`;
    const started = Date.now();
    const result = await nodeExec(command([node, '-e', parent], { timeoutMs: 300 }));
    expect(result.timedOut).toBe(true);
    expect(result.exitCode).toBeNull();
    expect(Date.now() - started).toBeLessThan(5000);
    expect(describeResult(['x'], result)).toBe('x did not finish in time and was stopped.');
    await new Promise((resolve) => setTimeout(resolve, 2000));
    expect(existsSync(marker)).toBe(false);
  });

  it('keeps at most a megabyte of output per stream', async () => {
    const result = await nodeExec(
      command([node, '-e', "process.stdout.write('x'.repeat(3 * 1024 * 1024))"]),
    );
    expect(result.truncated).toBe(true);
    expect(result.stdout.length).toBe(MAX_OUTPUT_BYTES);
    expect(result.exitCode).toBe(0);
  });
});

describe('lockfile refresh', () => {
  const cwd = '/repo/apps/web';
  const step = (manager: Parameters<typeof refreshStep>[0]['manager'], extra = {}) =>
    refreshStep({ manager, cwd, target: 'apps/web', ...extra });

  it('uses each manager’s lockfile-only mode with scripts and install hooks off', () => {
    expect(step('pnpm').argv).toEqual([
      'pnpm',
      'install',
      '--lockfile-only',
      '--ignore-scripts',
      '--ignore-pnpmfile',
      '--no-frozen-lockfile',
    ]);
    expect(step('npm').argv).toEqual([
      'npm',
      'install',
      '--package-lock-only',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
    ]);
    expect(step('bun').argv).toEqual(['bun', 'install', '--lockfile-only', '--ignore-scripts']);
    expect(step('yarn', { version: '4.9.2' })).toMatchObject({
      argv: ['yarn', 'install', '--mode=update-lockfile'],
      env: { YARN_ENABLE_SCRIPTS: '0', YARN_ENABLE_IMMUTABLE_INSTALLS: '0' },
    });
    expect(step('cargo').argv).toEqual(['cargo', 'generate-lockfile']);
    expect(step('cargo', { lockfileExists: true }).argv).toEqual([
      'cargo',
      'update',
      '--workspace',
    ]);
    expect(step('go')).toMatchObject({
      argv: ['go', 'mod', 'tidy'],
      env: { GOTOOLCHAIN: 'local' },
    });
    for (const manager of ['pnpm', 'npm', 'bun', 'cargo', 'go'] as const) {
      expect(step(manager).item).toBeUndefined();
      expect(step(manager).cwd).toBe(cwd);
    }
  });

  it('makes a Yarn 1 install, or an unknown Yarn, an item the person must accept', async () => {
    for (const version of ['1.22.22', undefined]) {
      const yarn = step('yarn', version === undefined ? {} : { version });
      expect(yarn.argv).toContain('--ignore-scripts');
      expect(yarn.item).toMatchObject({ id: 'install:apps/web', kind: 'install' });
    }
    const yarn = step('yarn');
    const exec = vi.fn<Exec>(async () => ({
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: '',
      stderr: '',
      truncated: false,
    }));
    await expect(runRefresh(yarn, { exec, consents: new Map() })).rejects.toThrow(ConsentError);
    expect(exec).not.toHaveBeenCalled();
    const item = yarn.item;
    if (item === undefined) throw new Error('no item');
    await runRefresh(yarn, { exec, consents: new Map([[item.id, item.hash]]) });
    expect(exec).toHaveBeenCalledOnce();
    // A lockfile-only refresh needs no item: the dependencies were the items.
    await runRefresh(step('pnpm'), { exec, consents: new Map() });
    expect(exec.mock.calls[1]?.[0]).toMatchObject({ cwd, env: {} });
  });
});
