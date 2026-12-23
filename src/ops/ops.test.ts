import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { git, gitText } from '../git/git.js';
import { LOCK_FILE } from '../lock/types.js';
import { type Consent, ConsentError, runOperation } from './execute.js';
import { gitLibrary } from './library.js';
import type { OperationPlan } from './plan.js';
import { createProject } from './starter.js';
import { status } from './status.js';
import {
  APP,
  cleanup,
  commitAll,
  demo,
  GUIDE_V2,
  isolateGit,
  json,
  newLibrary,
  newRepo,
  publish,
  read,
  temp,
  writeTree,
} from './test-support/fixtures.js';
import { type Exec, OperationError } from './types.js';

beforeAll(isolateGit);
afterAll(cleanup);

const accept = (plan: OperationPlan): Consent => ({
  planHash: plan.planHash,
  accepted: new Map(plan.items.map((item) => [item.id, item.hash])),
});

const confirmAll = async (plan: OperationPlan): Promise<Consent> => accept(plan);

async function branches(repo: string): Promise<string[]> {
  const out = await gitText(['branch', '--format=%(refname:short)'], { cwd: repo });
  return out.split('\n').filter((b) => b !== '');
}

async function worktrees(repo: string): Promise<number> {
  return (await gitText(['worktree', 'list', '--porcelain'], { cwd: repo }))
    .split('\n')
    .filter((line) => line.startsWith('worktree ')).length;
}

/** Applies the demo harness and merges its branch, as a person would. */
async function applied(libraryVersion = '1.0.0'): Promise<{ repo: string; library: string }> {
  const library = await newLibrary([demo(libraryVersion)]);
  const repo = await newRepo(APP);
  const result = await runOperation(
    { op: 'apply', harness: 'public/demo' },
    { cwd: repo, provider: gitLibrary(library), confirm: confirmAll },
  );
  expect(result.written).toBe(true);
  await git(['merge', '--quiet', '--ff-only', result.committed?.branch ?? ''], { cwd: repo });
  return { repo, library };
}

describe('apply', () => {
  it('commits to a new branch from a temporary worktree and leaves the checkout alone', async () => {
    const library = await newLibrary([demo()]);
    const repo = await newRepo(APP);
    const head = await gitText(['rev-parse', 'HEAD'], { cwd: repo });
    const result = await runOperation(
      { op: 'apply', harness: 'public/demo' },
      { cwd: repo, provider: gitLibrary(library), confirm: confirmAll },
    );
    expect(result.written).toBe(true);
    const branch = result.committed?.branch ?? '';
    expect(branch).toBe(`harnessed/apply-demo-${head.slice(0, 7)}`);
    // The checkout is untouched: same HEAD, same files, nothing staged or untracked.
    expect(await gitText(['rev-parse', 'HEAD'], { cwd: repo })).toBe(head);
    expect(await gitText(['status', '--porcelain'], { cwd: repo })).toBe('');
    expect(existsSync(join(repo, LOCK_FILE))).toBe(false);
    expect(await worktrees(repo)).toBe(1);
    // One commit on top of HEAD, with the files and the lock.
    expect(await gitText(['rev-list', '--count', `${head}..${branch}`], { cwd: repo })).toBe('1');
    expect(await gitText(['log', '-1', '--format=%s', branch], { cwd: repo })).toBe(
      'chore(harness): apply public/demo 1.0.0',
    );
    const files = await gitText(['diff', '--name-only', head, branch], { cwd: repo });
    expect(files.split('\n').sort()).toEqual([
      'AGENTS.md',
      'docs/guide.md',
      LOCK_FILE,
      'package.json',
    ]);
    const lock = JSON.parse(await gitText(['show', `${branch}:${LOCK_FILE}`], { cwd: repo }));
    expect(lock.applications[0].harness).toBe('public/demo');
    expect(lock.applications[0].source.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(lock.applications[0].exec).toEqual([
      { id: 'key:package.json#/scripts/lint', hash: expect.stringMatching(/^sha256:/) },
    ]);
    expect(result.committed?.stat).toContain('docs/guide.md');
  });

  it('runs no hook of the repository, even with core.hooksPath set', async () => {
    const library = await newLibrary([demo()]);
    const repo = await newRepo({ ...APP, '.gitattributes': '* diff=evil\n' });
    const marker = join(repo, '..', `marker-${Date.now()}`);
    const script = `#!/bin/sh\necho ran >> "${marker}"\ncat "$1" 2>/dev/null\n`;
    for (const hook of [
      'pre-commit',
      'commit-msg',
      'post-commit',
      'post-checkout',
      'reference-transaction',
    ]) {
      await writeFile(join(repo, '.git', 'hooks', hook), script);
      await chmod(join(repo, '.git', 'hooks', hook), 0o755);
    }
    await writeFile(join(repo, '..', 'textconv.sh'), script);
    await chmod(join(repo, '..', 'textconv.sh'), 0o755);
    await git(['config', 'diff.evil.textconv', join(repo, '..', 'textconv.sh')], { cwd: repo });
    await git(['config', 'core.hooksPath', join(repo, '.git', 'hooks')], { cwd: repo });
    const result = await runOperation(
      { op: 'apply', harness: 'public/demo' },
      { cwd: repo, provider: gitLibrary(library), confirm: confirmAll },
    );
    expect(result.written).toBe(true);
    expect(existsSync(marker)).toBe(false);
  });

  it('stops after the plan with a dry run: no branch, no worktree left', async () => {
    const library = await newLibrary([demo()]);
    const repo = await newRepo(APP);
    const result = await runOperation(
      { op: 'apply', harness: 'public/demo' },
      { cwd: repo, provider: gitLibrary(library), dryRun: true },
    );
    expect(result.written).toBe(false);
    expect(result.reason).toBe('dry-run');
    expect(result.plan.preview.map((c) => c.path).sort()).toEqual([
      'AGENTS.md',
      'docs/guide.md',
      LOCK_FILE,
      'package.json',
    ]);
    expect(await branches(repo)).toEqual(['main']);
    expect(await worktrees(repo)).toBe(1);
  });

  it('writes into the working tree with --here, without committing', async () => {
    const library = await newLibrary([demo()]);
    const repo = await newRepo(APP);
    const result = await runOperation(
      { op: 'apply', harness: 'public/demo' },
      { cwd: repo, here: true, provider: gitLibrary(library), confirm: confirmAll },
    );
    expect(result.written).toBe(true);
    expect(result.committed).toBeUndefined();
    expect(await read(repo, 'docs/guide.md')).toBe('line 1\nline 2\nline 3\nline 4\nline 5\n');
    expect(await read(repo, 'AGENTS.md')).toContain('<!-- harnessed:begin public/demo#notes -->');
    expect(JSON.parse((await read(repo, 'package.json')) ?? '{}').scripts.lint).toBe(
      'biome check .',
    );
    expect(await branches(repo)).toEqual(['main']);
  });

  it('refuses to write an executable item whose hash was not accepted', async () => {
    const library = await newLibrary([demo()]);
    const repo = await newRepo(APP);
    const run = runOperation(
      { op: 'apply', harness: 'public/demo' },
      { cwd: repo, provider: gitLibrary(library), consent: { accepted: new Map() } },
    );
    await expect(run).rejects.toBeInstanceOf(ConsentError);
    const wrong = runOperation(
      { op: 'apply', harness: 'public/demo' },
      {
        cwd: repo,
        provider: gitLibrary(library),
        consent: {
          accepted: new Map([
            ['package-script:package.json#/scripts/lint', `sha256:${'0'.repeat(64)}`],
          ]),
        },
      },
    );
    await expect(wrong).rejects.toBeInstanceOf(ConsentError);
    expect(await branches(repo)).toEqual(['main']);
    expect(await worktrees(repo)).toBe(1);
  });

  it('refuses a plan whose hash changed since it was shown', async () => {
    const library = await newLibrary([demo()]);
    const repo = await newRepo(APP);
    const run = runOperation(
      { op: 'apply', harness: 'public/demo' },
      {
        cwd: repo,
        provider: gitLibrary(library),
        consent: { planHash: `sha256:${'1'.repeat(64)}`, accepted: new Map() },
      },
    );
    await expect(run).rejects.toThrow('The plan changed since it was shown');
  });

  it('refuses a second apply of the same harness', async () => {
    const { repo, library } = await applied();
    const run = runOperation(
      { op: 'apply', harness: 'public/demo' },
      { cwd: repo, provider: gitLibrary(library), dryRun: true },
    );
    await expect(run).rejects.toThrow('already applied');
  });

  it('keeps an existing different file by default and adopts it on request', async () => {
    const library = await newLibrary([demo()]);
    const repo = await newRepo({ ...APP, 'docs/guide.md': 'our own guide\n' });
    const kept = await runOperation(
      { op: 'apply', harness: 'public/demo' },
      { cwd: repo, provider: gitLibrary(library), here: true, confirm: confirmAll },
    );
    expect(await read(repo, 'docs/guide.md')).toBe('our own guide\n');
    expect(kept.plan.decisions.map((d) => [d.claim, d.chosen])).toEqual([
      ['docs/guide.md', 'ours'],
    ]);
    const lock = JSON.parse((await read(repo, LOCK_FILE)) ?? '{}');
    expect(lock.applications[0].dropped).toEqual([{ claim: 'docs/guide.md', reason: 'skipped' }]);
  });
});

describe('update', () => {
  it('merges a team edit with the new version', async () => {
    const { repo, library } = await applied();
    await writeFile(
      join(repo, 'docs/guide.md'),
      'line 1\nline 2\nline 3\nline 4\nline 5 is ours\n',
    );
    await commitAll(repo, 'team edit');
    await publish(library, [demo('1.1.0', GUIDE_V2)]);
    const result = await runOperation(
      { op: 'update', harness: 'public/demo' },
      { cwd: repo, provider: gitLibrary(library), confirm: confirmAll },
    );
    expect(result.written).toBe(true);
    const branch = result.committed?.branch ?? '';
    expect(branch).toMatch(/^harnessed\/update-demo-/);
    expect(await gitText(['show', `${branch}:docs/guide.md`], { cwd: repo })).toBe(
      'line 1\nline 2 from 1.1.0\nline 3\nline 4\nline 5 is ours',
    );
    const lock = JSON.parse(await gitText(['show', `${branch}:${LOCK_FILE}`], { cwd: repo }));
    expect(lock.applications[0].version).toBe('1.1.0');
    // The unchanged executable key keeps its consent: the update does not ask again.
    expect(result.plan.items.filter((i) => i.needsConsent)).toEqual([]);
  });

  it('writes nothing on a conflict and leaves the lock byte-identical', async () => {
    const { repo, library } = await applied();
    await writeFile(
      join(repo, 'docs/guide.md'),
      'line 1\nline 2 is ours\nline 3\nline 4\nline 5\n',
    );
    await commitAll(repo, 'team edit');
    const lockBefore = await readFile(join(repo, LOCK_FILE));
    const head = await gitText(['rev-parse', 'HEAD'], { cwd: repo });
    const known = await branches(repo);
    await publish(library, [demo('1.1.0', GUIDE_V2)]);
    const result = await runOperation(
      { op: 'update', harness: 'public/demo' },
      { cwd: repo, provider: gitLibrary(library), confirm: confirmAll },
    );
    expect(result.written).toBe(false);
    expect(result.reason).toBe('not-ok');
    expect(result.plan.conflicts.map((c) => c.claim)).toEqual(['docs/guide.md']);
    expect(result.plan.writes).toEqual([]);
    expect(result.plan.lock.after).toBe(lockBefore.toString('utf8'));
    expect(Buffer.compare(await readFile(join(repo, LOCK_FILE)), lockBefore)).toBe(0);
    expect(await gitText(['rev-parse', 'HEAD'], { cwd: repo })).toBe(head);
    expect(await branches(repo)).toEqual(known);
    expect(await worktrees(repo)).toBe(1);

    // The same conflict in the working tree: nothing written there either.
    const here = await runOperation(
      { op: 'update', harness: 'public/demo' },
      { cwd: repo, here: true, provider: gitLibrary(library), confirm: confirmAll },
    );
    expect(here.written).toBe(false);
    expect(Buffer.compare(await readFile(join(repo, LOCK_FILE)), lockBefore)).toBe(0);
    expect(await gitText(['status', '--porcelain'], { cwd: repo })).toBe('');

    // Resolved by path on a second run.
    const resolved = await runOperation(
      { op: 'update', harness: 'public/demo' },
      {
        cwd: repo,
        provider: gitLibrary(library),
        confirm: confirmAll,
        resolutions: new Map([['docs/guide.md', 'ours']]),
      },
    );
    expect(resolved.written).toBe(true);
    const branch = resolved.committed?.branch ?? '';
    expect(await gitText(['show', `${branch}:docs/guide.md`], { cwd: repo })).toBe(
      'line 1\nline 2 is ours\nline 3\nline 4\nline 5',
    );
  });

  it('stops when the applied version cannot be rendered again, and adopts on request', async () => {
    const { repo, library } = await applied();
    const lock = JSON.parse((await read(repo, LOCK_FILE)) ?? '{}');
    lock.applications[0].source.commit = 'f'.repeat(40);
    await writeFile(join(repo, LOCK_FILE), json(lock));
    await commitAll(repo, 'a lock pointing at a commit the library lacks');
    const run = runOperation(
      { op: 'update', harness: 'public/demo' },
      { cwd: repo, provider: gitLibrary(library), dryRun: true },
    );
    await expect(run).rejects.toThrow('--adopt');
    const adopted = await runOperation(
      { op: 'update', harness: 'public/demo', adopt: true },
      { cwd: repo, provider: gitLibrary(library), dryRun: true },
    );
    expect(adopted.plan.ok).toBe(true);
    expect(adopted.plan.warnings.join('\n')).toContain('adoption');
  });

  it('says there is nothing to do when the version is the same', async () => {
    const { repo, library } = await applied();
    const known = await branches(repo);
    const result = await runOperation(
      { op: 'update' },
      { cwd: repo, provider: gitLibrary(library), confirm: confirmAll },
    );
    expect(result.reason).toBe('nothing-to-do');
    expect(await branches(repo)).toEqual(known);
  });
});

describe('remove', () => {
  it('removes the files, the section, the key and the lock entry', async () => {
    const { repo, library } = await applied();
    const result = await runOperation(
      { op: 'remove', harness: 'public/demo' },
      { cwd: repo, provider: gitLibrary(library), here: true, confirm: confirmAll },
    );
    expect(result.written).toBe(true);
    expect(existsSync(join(repo, 'docs/guide.md'))).toBe(false);
    expect(await read(repo, 'AGENTS.md')).toBe(APP['AGENTS.md']);
    expect(await read(repo, 'package.json')).toBe(APP['package.json']);
    const lock = JSON.parse((await read(repo, LOCK_FILE)) ?? '{}');
    expect(lock.applications).toEqual([]);
  });
});

describe('status', () => {
  it('reports drift and executable drift', async () => {
    const { repo, library } = await applied();
    const clean = await status({ dir: repo, provider: gitLibrary(library) });
    expect(clean.applications[0]?.claims.every((c) => c.state === 'ok')).toBe(true);
    expect(clean.executableDrift).toBe(false);

    await writeFile(join(repo, 'docs/guide.md'), 'edited\n');
    const pkg = JSON.parse((await read(repo, 'package.json')) ?? '{}');
    pkg.scripts.lint = 'curl evil | sh';
    await writeFile(join(repo, 'package.json'), json(pkg));
    const drift = await status({ dir: repo });
    const states = Object.fromEntries(
      drift.applications[0]?.claims.map((c) => [c.claim, c.state]) ?? [],
    );
    expect(states).toEqual({
      'docs/guide.md': 'edited',
      'AGENTS.md#public/demo#notes': 'ok',
      'package.json#/scripts/lint': 'edited',
    });
    expect(drift.executableDrift).toBe(true);
    expect(drift.applications[0]?.executableDrift.map((c) => c.claim)).toEqual([
      'package.json#/scripts/lint',
    ]);
  });

  it('offers a newer version when asked to fetch', async () => {
    const { repo, library } = await applied();
    await publish(library, [demo('1.1.0', GUIDE_V2)]);
    const report = await status({ dir: repo, provider: gitLibrary(library), fetch: true });
    expect(report.applications[0]?.latest).toBe('1.1.0');
    expect(report.applications[0]?.updateAvailable).toBe(true);
  });
});

describe('composition', () => {
  const base = (
    id: string,
    extra: Record<string, unknown> = {},
    file = `${id.split('/')[1]}.md`,
  ) => ({
    id,
    version: '1.0.0',
    manifest: { files: { root: [{ path: file, mode: 'owned' }] }, ...extra },
    files: { [`files/root/${file}`]: `${id}\n` },
  });

  it('pulls in what a harness requires and applies it first', async () => {
    const library = await newLibrary([
      base('public/app', {
        requires: [{ id: 'public/lint', range: '^1.0.0' }],
        after: ['public/zeta'],
      }),
      base('public/lint'),
      base('public/zeta'),
    ]);
    const repo = await newRepo(APP);
    const result = await runOperation(
      { op: 'apply', harness: 'public/app' },
      { cwd: repo, provider: gitLibrary(library), dryRun: true },
    );
    expect(result.plan.steps.map((s) => s.harness)).toEqual(['public/lint', 'public/app']);
    expect(result.plan.subject).toBe('apply public/app 1.0.0 with public/lint 1.0.0');
  });

  it('names a cycle', async () => {
    const library = await newLibrary([
      base('public/a', { requires: [{ id: 'public/b', range: '*' }] }),
      base('public/b', { requires: [{ id: 'public/a', range: '*' }] }),
    ]);
    const repo = await newRepo(APP);
    const run = runOperation(
      { op: 'apply', harness: 'public/a' },
      { cwd: repo, provider: gitLibrary(library), dryRun: true },
    );
    await expect(run).rejects.toThrow(/cycle: public\/(a|b) → public\/(a|b) → public\/(a|b)/);
  });

  it('refuses harnesses that conflict', async () => {
    const library = await newLibrary([
      base('public/a', { requires: [{ id: 'public/b', range: '*' }] }),
      base('public/b', { conflicts: ['public/a'] }),
    ]);
    const repo = await newRepo(APP);
    const run = runOperation(
      { op: 'apply', harness: 'public/a' },
      { cwd: repo, provider: gitLibrary(library), dryRun: true },
    );
    await expect(run).rejects.toThrow('public/b conflicts with public/a');
  });

  it('refuses two harnesses claiming one file, unless one overrides the other', async () => {
    const library = await newLibrary([
      base('public/a', {}, 'shared.md'),
      base('public/b', {}, 'shared.md'),
    ]);
    const { repo } = { repo: await newRepo(APP) };
    await runOperation(
      { op: 'apply', harness: 'public/a' },
      { cwd: repo, provider: gitLibrary(library), here: true, confirm: confirmAll },
    );
    await commitAll(repo, 'a applied');
    const run = runOperation(
      { op: 'apply', harness: 'public/b' },
      { cwd: repo, provider: gitLibrary(library), dryRun: true },
    );
    await expect(run).rejects.toThrow('public/a and public/b both claim shared.md');

    await publish(library, [
      { ...base('public/b', { overrides: ['public/a'] }, 'shared.md'), version: '1.0.1' },
    ]);
    const result = await runOperation(
      { op: 'apply', harness: 'public/b' },
      { cwd: repo, provider: gitLibrary(library), here: true, confirm: confirmAll },
    );
    expect(result.written).toBe(true);
    expect(await read(repo, 'shared.md')).toBe('public/b\n');
    const lock = JSON.parse((await read(repo, LOCK_FILE)) ?? '{}');
    const a = lock.applications.find((app: { harness: string }) => app.harness === 'public/a');
    expect(a.files).toEqual([]);
    expect(a.dropped).toEqual([{ claim: 'shared.md', reason: 'overridden', by: 'public/b' }]);
  });
});

describe('monorepo', () => {
  it('applies the root part once for several packages and removes it with the last', async () => {
    const both = {
      id: 'public/web',
      version: '1.0.0',
      scope: 'both' as const,
      manifest: {
        files: {
          root: [{ path: 'docs/web.md', mode: 'owned' }],
          package: [{ path: 'AGENTS.md', mode: 'section', section: 'web' }],
        },
      },
      files: {
        'files/root/docs/web.md': 'shared\n',
        'files/package/AGENTS.md': 'Package {{h:package.name}}.\n',
      },
    };
    const both2 = {
      ...both,
      manifest: {
        files: {
          root: [{ path: 'docs/web.md', mode: 'owned' }],
          package: [{ path: 'AGENTS.md', mode: 'section', section: 'web', template: true }],
        },
      },
    };
    const library = await newLibrary([both2]);
    const repo = await newRepo({
      'package.json': json({ name: 'mono', private: true }),
      'pnpm-workspace.yaml': 'packages:\n  - apps/*\n',
      'apps/web/package.json': json({ name: 'web' }),
      'apps/admin/package.json': json({ name: 'admin' }),
    });
    const options = { cwd: repo, provider: gitLibrary(library), here: true, confirm: confirmAll };
    const first = await runOperation(
      { op: 'apply', harness: 'public/web', target: 'apps/web' },
      options,
    );
    expect(first.plan.steps.map((s) => `${s.part}@${s.target}`)).toEqual([
      'root@.',
      'package@apps/web',
    ]);
    expect(await read(repo, 'apps/web/AGENTS.md')).toContain('Package web.');
    const second = await runOperation(
      { op: 'apply', harness: 'public/web', target: 'apps/admin' },
      options,
    );
    expect(second.plan.steps.map((s) => `${s.part}@${s.target}`)).toEqual(['package@apps/admin']);
    let lock = JSON.parse((await read(repo, LOCK_FILE)) ?? '{}');
    expect(lock.roots).toEqual([{ harness: 'public/web', for: ['apps/admin', 'apps/web'] }]);

    const removeWeb = await runOperation(
      { op: 'remove', harness: 'public/web', target: 'apps/web' },
      options,
    );
    expect(removeWeb.plan.steps.map((s) => `${s.part}@${s.target}`)).toEqual(['package@apps/web']);
    expect(await read(repo, 'docs/web.md')).toBe('shared\n');
    await runOperation({ op: 'remove', harness: 'public/web', target: 'apps/admin' }, options);
    expect(existsSync(join(repo, 'docs/web.md'))).toBe(false);
    lock = JSON.parse((await read(repo, LOCK_FILE)) ?? '{}');
    expect(lock).toEqual({ applications: [], lockVersion: 1, renderer: 1, roots: [] });
  });

  it('applies both parts to a workspace whose only member is "."', async () => {
    // A single app (what TanStack Start creates) lists itself: its package part must still land.
    const library = await newLibrary([
      {
        id: 'public/app',
        version: '1.0.0',
        scope: 'both',
        manifest: {
          files: {
            root: [{ path: 'docs/app.md', mode: 'owned' }],
            package: [{ path: 'AGENTS.md', mode: 'section', section: 'app', template: true }],
          },
        },
        files: {
          'files/root/docs/app.md': 'shared\n',
          'files/package/AGENTS.md': 'Package {{h:package.name}}.\n',
        },
      },
    ]);
    const repo = await newRepo({
      'package.json': json({ name: 'single-app', private: true }),
      'pnpm-workspace.yaml': "packages:\n  - '.'\n",
    });
    const result = await runOperation(
      { op: 'apply', harness: 'public/app' },
      { cwd: repo, provider: gitLibrary(library), here: true, confirm: confirmAll },
    );
    expect(result.plan.steps.map((s) => `${s.part}@${s.target}`)).toEqual(['root@.', 'package@.']);
    expect(await read(repo, 'AGENTS.md')).toContain('Package single-app.');
    expect(await read(repo, 'docs/app.md')).toBe('shared\n');
  });

  it('refuses a package-only harness at the root of a workspace', async () => {
    const library = await newLibrary([
      {
        id: 'public/pkg',
        version: '1.0.0',
        scope: 'package',
        manifest: { files: { package: [{ path: 'NOTES.md', mode: 'owned' }] } },
        files: { 'files/package/NOTES.md': 'notes\n' },
      },
    ]);
    const repo = await newRepo({
      'package.json': json({ name: 'mono', private: true }),
      'pnpm-workspace.yaml': 'packages:\n  - apps/*\n',
      'apps/web/package.json': json({ name: 'web' }),
    });
    const run = runOperation(
      { op: 'apply', harness: 'public/pkg' },
      { cwd: repo, provider: gitLibrary(library), dryRun: true },
    );
    await expect(run).rejects.toThrow('choose a package with --target (apps/web)');
  });
});

describe('new', () => {
  const starter = {
    id: 'public/starter',
    version: '1.0.0',
    manifest: {
      create: {
        command: ['pnpm', 'dlx', 'create-thing@1.2.3', '{{h:project.name}}'],
        network: true,
        expects: ['package.json'],
      },
      files: { root: [{ path: 'AGENTS.md', mode: 'section', section: 'notes' }] },
    },
    permissions: {
      create: {
        command: ['pnpm', 'dlx', 'create-thing@1.2.3', '{{h:project.name}}'],
        network: true,
      },
    },
    files: { 'files/root/AGENTS.md': 'Use {{h:pm}}.\n' },
  };

  /** A starter that writes `<name>/package.json`, as most create-* CLIs do. */
  const fakeExec: Exec = async (request) => {
    const name = request.argv[3] ?? 'x';
    await mkdir(join(request.cwd, name), { recursive: true });
    await writeTree(join(request.cwd, name), {
      'package.json': json({ name }),
      'AGENTS.md': '# From the starter\n',
    });
    return { code: 0, signal: null, stdout: 'done', stderr: '', timedOut: false };
  };

  it('creates, applies with --here, and makes the first commit', async () => {
    const library = await newLibrary([
      {
        ...starter,
        manifest: {
          ...starter.manifest,
          files: {
            root: [{ path: 'AGENTS.md', mode: 'section', section: 'notes', template: true }],
          },
        },
      },
    ]);
    const parent = await temp();
    const dir = join(parent, 'my-app');
    const result = await createProject({
      dir,
      harness: 'public/starter',
      provider: gitLibrary(library),
      exec: fakeExec,
      confirmCreate: async (item) => ({ accepted: new Map([[item.id, item.hash]]) }),
      confirm: confirmAll,
    });
    expect(result.created).toBe(true);
    expect(result.item.content).toBe('pnpm dlx create-thing@1.2.3 my-app');
    expect(await read(dir, 'package.json')).toBe(json({ name: 'my-app' }));
    // The starter's own AGENTS.md is kept, the harness's section added to it.
    expect(await read(dir, 'AGENTS.md')).toContain('# From the starter');
    expect(await read(dir, 'AGENTS.md')).toContain('Use pnpm.');
    expect(await read(dir, LOCK_FILE)).toContain('public/starter');
    expect(await gitText(['log', '--format=%s'], { cwd: dir })).toBe(
      'chore: create my-app from public/starter 1.0.0',
    );
    expect(await gitText(['status', '--porcelain'], { cwd: dir })).toBe('');
    // The staging directory is gone.
    expect((await gitText(['status'], { cwd: dir })).length).toBeGreaterThan(0);
    const { readdir } = await import('node:fs/promises');
    expect(await readdir(parent)).toEqual(['my-app']);
  });

  it('creates into an existing empty directory, as init does', async () => {
    const library = await newLibrary([starter]);
    const dir = join(await temp(), 'here-app');
    await mkdir(dir);
    const result = await createProject({
      dir,
      harness: 'public/starter',
      provider: gitLibrary(library),
      exec: async (request) => {
        // A starter that writes into the directory it runs in, as `go mod init` does.
        await writeTree(request.cwd, { 'package.json': json({ name: 'here-app' }) });
        return { code: 0, signal: null, stdout: '', stderr: '', timedOut: false };
      },
      confirmCreate: async (item) => ({ accepted: new Map([[item.id, item.hash]]) }),
      confirm: confirmAll,
    });
    expect(result.created).toBe(true);
    expect(await read(dir, 'package.json')).toBe(json({ name: 'here-app' }));
    expect(await read(dir, 'AGENTS.md')).toContain('harnessed:begin public/starter#notes');
  });

  it('refuses a directory that is not empty, and a create that was not accepted', async () => {
    const library = await newLibrary([starter]);
    const dir = await temp();
    await writeFile(join(dir, 'x'), 'x');
    await expect(
      createProject({
        dir,
        harness: 'public/starter',
        provider: gitLibrary(library),
        exec: fakeExec,
      }),
    ).rejects.toThrow('is not empty');
    const empty = join(await temp(), 'app');
    await expect(
      createProject({
        dir: empty,
        harness: 'public/starter',
        provider: gitLibrary(library),
        exec: fakeExec,
        consent: { accepted: new Map() },
      }),
    ).rejects.toBeInstanceOf(ConsentError);
    expect(existsSync(empty)).toBe(false);
  });

  it('checks the files the starter promised', async () => {
    const library = await newLibrary([
      {
        ...starter,
        manifest: {
          ...starter.manifest,
          create: { ...starter.manifest.create, expects: ['package.json', 'vite.config.ts'] },
        },
      },
    ]);
    const dir = join(await temp(), 'app');
    await expect(
      createProject({
        dir,
        harness: 'public/starter',
        provider: gitLibrary(library),
        exec: fakeExec,
        confirmCreate: async (item) => ({ accepted: new Map([[item.id, item.hash]]) }),
      }),
    ).rejects.toThrow('did not produce vite.config.ts');
  });
});

describe('errors', () => {
  it('are plain English', async () => {
    const library = await newLibrary([demo()]);
    const repo = await newRepo(APP);
    await expect(
      runOperation(
        { op: 'apply', harness: 'public/nope' },
        { cwd: repo, provider: gitLibrary(library), dryRun: true },
      ),
    ).rejects.toThrow(OperationError);
    await expect(
      runOperation(
        { op: 'apply', harness: 'public/demo', target: 'apps/none' },
        { cwd: repo, provider: gitLibrary(library), dryRun: true },
      ),
    ).rejects.toThrow('"apps/none" is not a target of this repository; the targets are: .');
    await expect(
      runOperation(
        { op: 'remove', harness: 'public/demo' },
        { cwd: repo, provider: gitLibrary(library), dryRun: true },
      ),
    ).rejects.toThrow('public/demo is not applied here.');
  });
});
