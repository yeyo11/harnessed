/**
 * What declining each item would leave out (`--json`), and a `new` that goes on with `resume`
 * after its `create` ran.
 */

import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { gitText } from '../git/git.js';
import { runOperation } from './execute.js';
import { gitLibrary } from './library.js';
import { createProject } from './starter.js';
import {
  APP,
  cleanup,
  fakeCreate,
  type HarnessSpec,
  isolateGit,
  json,
  linted,
  newLibrary,
  newRepo,
  read,
  temp,
} from './test-support/fixtures.js';

beforeAll(isolateGit);
afterAll(cleanup);

const SCRIPT = '.claude/hooks/harnessed/public/hooked/root/check.sh';
const STOP = 'settings-hook:.claude/settings.json#/hooks/Stop';
const LINT = 'package-script:package.json#/scripts/lint';

/** A root harness with a text file, a package script, and a hook with its script. */
const hooked: HarnessSpec = {
  id: 'public/hooked',
  version: '1.0.0',
  manifest: {
    files: {
      root: [
        { path: 'docs/guide.md', mode: 'owned' },
        { path: 'package.json', mode: 'keys', keys: ['/scripts/lint'] },
      ],
    },
    intent: {
      root: {
        instructions: ['intent/instructions/root.md'],
        hooks: [{ event: 'before-stop', script: 'intent/hooks/check.sh', blocking: true }],
      },
    },
  },
  permissions: {
    hooks: [{ event: 'before-stop', script: 'intent/hooks/check.sh', why: 'Typecheck' }],
    packageScripts: ['lint'],
  },
  files: {
    'files/root/docs/guide.md': 'Read me.\n',
    'files/root/package.json': json({ scripts: { lint: 'biome check .' } }),
    'intent/instructions/root.md': 'Run the checks before you finish.\n',
    'intent/hooks/check.sh': 'pnpm typecheck\n',
  },
};

describe('decline effects', () => {
  it('say, per item, which items and files declining it leaves out', async () => {
    const library = await newLibrary([hooked]);
    const repo = await newRepo(APP);
    const result = await runOperation(
      { op: 'apply', harness: 'public/hooked' },
      { cwd: repo, provider: gitLibrary(library), dryRun: true, explainDeclines: true },
    );
    const effects = new Map((result.declineEffects ?? []).map((e) => [e.id, e]));
    expect([...effects.keys()].sort()).toEqual([`file:${SCRIPT}`, LINT, STOP].sort());

    // The hook takes its script with it; the settings file is then not written at all.
    expect(effects.get(STOP)).toEqual({
      id: STOP,
      possible: true,
      items: [`file:${SCRIPT}`, STOP].sort(),
      files: [
        { path: SCRIPT, effect: 'not-written' },
        { path: '.claude/settings.json', effect: 'not-written' },
      ],
    });
    // The script takes the hook entry that runs it.
    expect(effects.get(`file:${SCRIPT}`)?.items).toEqual([`file:${SCRIPT}`, STOP].sort());
    // The package script is the only thing the harness writes in package.json.
    expect(effects.get(LINT)).toEqual({
      id: LINT,
      possible: true,
      items: [LINT],
      files: [{ path: 'package.json', effect: 'not-written' }],
    });
  });

  it('are computed against what is already declined, and only when asked', async () => {
    const library = await newLibrary([hooked]);
    const repo = await newRepo(APP);
    const plain = await runOperation(
      { op: 'apply', harness: 'public/hooked' },
      { cwd: repo, provider: gitLibrary(library), dryRun: true },
    );
    expect(plain.declineEffects).toBeUndefined();
    const result = await runOperation(
      { op: 'apply', harness: 'public/hooked' },
      {
        cwd: repo,
        provider: gitLibrary(library),
        dryRun: true,
        explainDeclines: true,
        declined: new Set([STOP]),
      },
    );
    expect(result.plan.declined.map((d) => d.id).sort()).toEqual([`file:${SCRIPT}`, STOP].sort());
    expect(result.declineEffects?.map((e) => e.id)).toEqual([LINT]);
  });
});

describe('new with resume', () => {
  const starter = linted();
  const fakeExec = fakeCreate();

  it('stops before create on a dry run, without making the directory', async () => {
    const library = await newLibrary([starter]);
    const dir = join(await temp(), 'app');
    const result = await createProject({
      dir,
      harness: 'public/starter',
      provider: gitLibrary(library),
      exec: async () => {
        throw new Error('create must not run');
      },
      dryRun: true,
    });
    expect(result).toMatchObject({ created: false, reason: 'dry-run' });
    expect(result.starter).toEqual({
      version: '1.0.0',
      argv: ['pnpm', 'dlx', 'create-thing@1.2.3', 'app'],
      network: true,
      expects: ['package.json'],
    });
    expect(existsSync(dir)).toBe(false);
  });

  it('runs create, stops for the apply, then goes on without running create again', async () => {
    const library = await newLibrary([starter]);
    const dir = join(await temp(), 'my-app');
    const first = await createProject({
      dir,
      harness: 'public/starter',
      provider: gitLibrary(library),
      exec: fakeExec,
      confirmCreate: async (item) => ({ accepted: new Map([[item.id, item.hash]]) }),
      confirm: async () => false,
      explainDeclines: true,
    });
    expect(first.created).toBe(true);
    expect(first.apply?.reason).toBe('declined');
    expect(first.apply?.declineEffects?.map((e) => e.id)).toEqual([LINT]);
    const item = first.apply?.plan.items.find((i) => i.id === LINT);
    expect(item).toBeDefined();
    expect(existsSync(join(dir, '.git'))).toBe(false);

    const resumed = await createProject({
      dir,
      harness: 'public/starter',
      version: '1.0.0',
      provider: gitLibrary(library),
      exec: async () => {
        throw new Error('create must not run again');
      },
      resume: true,
      confirm: async (plan) => ({
        planHash: plan.planHash,
        accepted: new Map(plan.items.map((i) => [i.id, i.hash])),
      }),
    });
    expect(resumed).toMatchObject({ created: true, resumed: true });
    expect(resumed.create).toBeUndefined();
    // The same plan as the first run's: the same item and hash.
    expect(resumed.apply?.plan.items.map((i) => [i.id, i.hash])).toEqual([[LINT, item?.hash]]);
    expect(await read(dir, 'package.json')).toContain('biome check .');
    expect(await gitText(['log', '--format=%s'], { cwd: dir })).toBe(
      'chore: create my-app from public/starter 1.0.0',
    );
  });

  it('refuses a resume without a version, or where create did not run', async () => {
    const library = await newLibrary([starter]);
    const dir = join(await temp(), 'empty');
    const options = { dir, harness: 'public/starter', provider: gitLibrary(library) };
    await expect(createProject({ ...options, exec: fakeExec, resume: true })).rejects.toThrow(
      '--resume needs the version create ran from: public/starter@<version>.',
    );
    await expect(
      createProject({ ...options, version: '1.0.0', exec: fakeExec, resume: true }),
    ).rejects.toThrow('does not exist; --resume goes on after a create that ran');
    await mkdir(dir);
    await expect(
      createProject({ ...options, version: '1.0.0', exec: fakeExec, resume: true }),
    ).rejects.toThrow('does not hold package.json, which create makes');
  });
});
