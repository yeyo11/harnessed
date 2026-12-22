import { describe, expect, it } from 'vitest';
import { sha256 } from '../lock/hash.js';
import type { ClaimRecords } from '../lock/types.js';
import { type Claim, extendsLayout } from './claims.js';
import { type ApplicationPlan, planApply, planRemove, planUpdate } from './plan.js';
import type { Resolution } from './run.js';
import { answers, extendsClaim, key, owned, Repo, section, seed } from './test-support/repo.js';

type Answers = Record<string, Resolution>;

async function apply(repo: Repo, claims: Claim[], given: Answers = {}) {
  const plan = await planApply({ read: repo.read, claims, resolutions: answers(given) });
  if (plan.ok) repo.write(plan);
  return plan;
}

async function update(
  repo: Repo,
  base: Claim[],
  claims: Claim[],
  previous: ClaimRecords,
  given: Answers = {},
) {
  const plan = await planUpdate({
    read: repo.read,
    base,
    claims,
    previous,
    resolutions: answers(given),
  });
  if (plan.ok) repo.write(plan);
  return plan;
}

async function remove(repo: Repo, base: Claim[], previous: ClaimRecords, removeSeeds = false) {
  const plan = await planRemove({ read: repo.read, base, previous, removeSeeds });
  if (plan.ok) repo.write(plan);
  return plan;
}

function record(plan: ApplicationPlan): ClaimRecords {
  if (plan.record === undefined) throw new Error('expected a record');
  return plan.record;
}

const kinds = (plan: ApplicationPlan) => plan.outcomes.map((o) => o.kind);

// ---------------------------------------------------------------------------------------------

describe('owned', () => {
  const v1 = owned('hooks/format.sh', '#!/bin/sh\none\ntwo\nthree\n', true);
  const v2 = owned('hooks/format.sh', '#!/bin/sh\none\ntwo\nthree, new\n', true);

  describe('apply', () => {
    it('writes an absent file with its executable bit and records its base', async () => {
      const repo = new Repo();
      const plan = await apply(repo, [v1]);
      expect(kinds(plan)).toEqual(['created']);
      expect(repo.files.get('hooks/format.sh')?.executable).toBe(true);
      expect(record(plan).files).toEqual([
        {
          path: 'hooks/format.sh',
          mode: 'owned',
          base: sha256('#!/bin/sh\none\ntwo\nthree\n'),
          executable: true,
        },
      ]);
    });

    it('leaves a file that already has the content', async () => {
      const repo = new Repo({ 'hooks/format.sh': '#!/bin/sh\none\ntwo\nthree\n' });
      const plan = await apply(repo, [v1]);
      expect(kinds(plan)).toEqual(['unchanged']);
      expect(plan.writes.map((w) => [w.path, w.after?.executable])).toEqual([
        ['hooks/format.sh', true],
      ]);
    });

    it('keeps a different existing file by default and drops the claim', async () => {
      const repo = new Repo({ 'hooks/format.sh': 'mine\n' });
      const plan = await apply(repo, [v1]);
      expect(plan.decisions).toMatchObject([
        { claim: 'hooks/format.sh', chosen: 'ours', defaulted: true },
      ]);
      expect(kinds(plan)).toEqual(['skipped']);
      expect(repo.text('hooks/format.sh')).toBe('mine\n');
      expect(record(plan)).toMatchObject({
        files: [],
        dropped: [{ claim: 'hooks/format.sh', reason: 'skipped' }],
      });
    });

    it('replaces it when asked', async () => {
      const repo = new Repo({ 'hooks/format.sh': 'mine\n' });
      const plan = await apply(repo, [v1], { 'hooks/format.sh': 'replace' });
      expect(kinds(plan)).toEqual(['replaced']);
      expect(repo.text('hooks/format.sh')).toBe('#!/bin/sh\none\ntwo\nthree\n');
    });

    it('adopts it: the file stays, the harness version is the base, the next update merges', async () => {
      const repo = new Repo({ 'hooks/format.sh': '#!/bin/sh\nzero\none\ntwo\nthree\n' });
      const applied = await apply(repo, [v1], { 'hooks/format.sh': 'adopt' });
      expect(kinds(applied)).toEqual(['adopted']);
      expect(applied.writes).toEqual([]);
      const updated = await update(repo, [v1], [v2], record(applied));
      expect(kinds(updated)).toEqual(['merged']);
      expect(repo.text('hooks/format.sh')).toBe('#!/bin/sh\nzero\none\ntwo\nthree, new\n');
    });
  });

  describe('update', () => {
    it('replaces a file the team did not edit', async () => {
      const repo = new Repo();
      const applied = await apply(repo, [v1]);
      const plan = await update(repo, [v1], [v2], record(applied));
      expect(kinds(plan)).toEqual(['updated']);
      expect(repo.text('hooks/format.sh')).toBe('#!/bin/sh\none\ntwo\nthree, new\n');
      expect(record(plan).files[0]?.base).toBe(sha256('#!/bin/sh\none\ntwo\nthree, new\n'));
    });

    it('merges the team edits with the new version three ways', async () => {
      const repo = new Repo();
      const applied = await apply(repo, [v1]);
      repo.put('hooks/format.sh', '#!/bin/sh\none (ours)\ntwo\nthree\n', true);
      const plan = await update(repo, [v1], [v2], record(applied));
      expect(kinds(plan)).toEqual(['merged']);
      expect(repo.text('hooks/format.sh')).toBe('#!/bin/sh\none (ours)\ntwo\nthree, new\n');
    });

    it('keeps the team edits when the harness did not change the file', async () => {
      const repo = new Repo();
      const applied = await apply(repo, [v1]);
      repo.put('hooks/format.sh', 'mine\n', true);
      const plan = await update(repo, [v1], [v1], record(applied));
      expect(kinds(plan)).toEqual(['kept']);
      expect(repo.text('hooks/format.sh')).toBe('mine\n');
    });

    it('stops on a conflict: nothing to write and no record, the conflict shows the markers', async () => {
      const repo = new Repo();
      const applied = await apply(repo, [v1]);
      repo.put('hooks/format.sh', '#!/bin/sh\none\ntwo\nthree, ours\n', true);
      const before = repo.snapshot();
      const plan = await update(repo, [v1], [v2], record(applied));
      expect(plan.ok).toBe(false);
      expect(plan.writes).toEqual([]);
      expect(plan.record).toBeUndefined();
      expect(plan.conflicts).toMatchObject([{ claim: 'hooks/format.sh', kind: 'content' }]);
      expect(plan.conflicts[0]?.merged).toContain(
        '<<<<<<< yours\nthree, ours\n=======\nthree, new\n>>>>>>> harness',
      );
      expect(repo.snapshot()).toEqual(before);
    });

    it.each([
      ['ours', '#!/bin/sh\none\ntwo\nthree, ours\n'],
      ['theirs', '#!/bin/sh\none\ntwo\nthree, new\n'],
    ] as const)('settles a conflict with %s on the second run', async (answer, expected) => {
      const repo = new Repo();
      const applied = await apply(repo, [v1]);
      repo.put('hooks/format.sh', '#!/bin/sh\none\ntwo\nthree, ours\n', true);
      const plan = await update(repo, [v1], [v2], record(applied), { 'hooks/format.sh': answer });
      expect(plan.ok).toBe(true);
      expect(kinds(plan)).toEqual(['resolved']);
      expect(repo.text('hooks/format.sh')).toBe(expected);
      expect(record(plan).files[0]?.base).toBe(sha256(v2.content));
    });

    it('settles a conflict with a merged file', async () => {
      const repo = new Repo();
      const applied = await apply(repo, [v1]);
      repo.put('hooks/format.sh', '#!/bin/sh\none\ntwo\nthree, ours\n', true);
      await update(repo, [v1], [v2], record(applied), {
        'hooks/format.sh': { content: 'merged\n' },
      });
      expect(repo.text('hooks/format.sh')).toBe('merged\n');
    });

    it('leaves a file the team deleted deleted, and says so', async () => {
      const repo = new Repo();
      const applied = await apply(repo, [v1]);
      repo.delete('hooks/format.sh');
      const plan = await update(repo, [v1], [v2], record(applied));
      expect(plan.outcomes).toMatchObject([{ kind: 'kept', attention: true }]);
      expect(repo.files.has('hooks/format.sh')).toBe(false);
      // Still claimed, so the next update keeps it deleted instead of writing it as new.
      const again = await update(repo, [v2], [v2], record(plan));
      expect(repo.files.has('hooks/format.sh')).toBe(false);
      expect(again.ok).toBe(true);
    });
  });

  describe('remove', () => {
    it('deletes an unchanged file', async () => {
      const repo = new Repo();
      const applied = await apply(repo, [v1]);
      const plan = await remove(repo, [v1], record(applied));
      expect(kinds(plan)).toEqual(['deleted']);
      expect(repo.files.size).toBe(0);
    });

    it('keeps an edited file and reports it', async () => {
      const repo = new Repo();
      const applied = await apply(repo, [v1]);
      repo.put('hooks/format.sh', 'mine\n');
      const plan = await remove(repo, [v1], record(applied));
      expect(plan.outcomes).toMatchObject([{ kind: 'kept', attention: true }]);
      expect(repo.text('hooks/format.sh')).toBe('mine\n');
    });

    it('does nothing for a file already gone', async () => {
      const repo = new Repo();
      const applied = await apply(repo, [v1]);
      repo.delete('hooks/format.sh');
      const plan = await remove(repo, [v1], record(applied));
      expect(kinds(plan)).toEqual(['unchanged']);
      expect(plan.writes).toEqual([]);
    });
  });
});

// ---------------------------------------------------------------------------------------------

describe('section', () => {
  const v1 = section('AGENTS.md', 'Use pnpm.\nRun the tests.\n');
  const v2 = section('AGENTS.md', 'Use pnpm.\nRun the tests with vitest.\n');
  const BEGIN = '<!-- harnessed:begin public/demo#rules -->';
  const END = '<!-- harnessed:end public/demo#rules -->';

  describe('apply', () => {
    it('creates the file with the block', async () => {
      const repo = new Repo();
      const plan = await apply(repo, [v1]);
      expect(repo.text('AGENTS.md')).toBe(`${BEGIN}\nUse pnpm.\nRun the tests.\n${END}\n`);
      expect(record(plan).sections).toEqual([
        {
          file: 'AGENTS.md',
          id: 'public/demo#rules',
          base: sha256('Use pnpm.\nRun the tests.\n'),
          created: true,
        },
      ]);
    });

    it('appends the block after a blank line and leaves the rest of the file alone', async () => {
      const repo = new Repo({ 'AGENTS.md': '# Team notes\nKeep it short.' });
      await apply(repo, [v1]);
      expect(repo.text('AGENTS.md')).toBe(
        `# Team notes\nKeep it short.\n\n${BEGIN}\nUse pnpm.\nRun the tests.\n${END}\n`,
      );
    });

    it('uses the file comment syntax and line ends', async () => {
      const repo = new Repo({ '.gitignore': 'node_modules\r\n' });
      await apply(repo, [section('.gitignore', 'dist\n')]);
      expect(repo.text('.gitignore')).toBe(
        'node_modules\r\n\r\n# harnessed:begin public/demo#rules\r\ndist\r\n# harnessed:end public/demo#rules\r\n',
      );
    });

    it('leaves a block that is already there, and asks about one with other content', async () => {
      const repo = new Repo({ 'AGENTS.md': `${BEGIN}\nUse pnpm.\nRun the tests.\n${END}\n` });
      expect(kinds(await apply(repo, [v1]))).toEqual(['unchanged']);
      const other = await apply(repo, [v2]);
      expect(other.decisions).toMatchObject([
        { claim: 'AGENTS.md#public/demo#rules', chosen: 'ours' },
      ]);
      expect(kinds(other)).toEqual(['skipped']);
      await apply(repo, [v2], { 'AGENTS.md#public/demo#rules': 'replace' });
      expect(repo.text('AGENTS.md')).toContain('with vitest');
    });
  });

  describe('update', () => {
    it('replaces an unedited block, never touching the team text around it', async () => {
      const repo = new Repo({ 'AGENTS.md': '# Notes\n' });
      const applied = await apply(repo, [v1]);
      repo.put(
        'AGENTS.md',
        `# Notes, edited\n${repo.text('AGENTS.md')?.slice('# Notes\n'.length)}More notes.\n`,
      );
      const plan = await update(repo, [v1], [v2], record(applied));
      expect(kinds(plan)).toEqual(['updated']);
      expect(repo.text('AGENTS.md')).toBe(
        `# Notes, edited\n\n${BEGIN}\nUse pnpm.\nRun the tests with vitest.\n${END}\nMore notes.\n`,
      );
    });

    it('merges team edits inside the block', async () => {
      const repo = new Repo();
      const applied = await apply(repo, [v1]);
      repo.put('AGENTS.md', `${BEGIN}\nMine: keep PRs small.\nUse pnpm.\nRun the tests.\n${END}\n`);
      const plan = await update(repo, [v1], [v2], record(applied));
      expect(kinds(plan)).toEqual(['merged']);
      expect(repo.text('AGENTS.md')).toBe(
        `${BEGIN}\nMine: keep PRs small.\nUse pnpm.\nRun the tests with vitest.\n${END}\n`,
      );
    });

    it('reports a conflict inside the block and writes nothing', async () => {
      const repo = new Repo();
      const applied = await apply(repo, [v1]);
      repo.put('AGENTS.md', `${BEGIN}\nUse pnpm.\nRun the tests twice.\n${END}\n`);
      const plan = await update(repo, [v1], [v2], record(applied));
      expect(plan).toMatchObject({ ok: false, writes: [], conflicts: [{ kind: 'content' }] });
    });

    it('keeps a block the team removed (both markers gone) removed', async () => {
      const repo = new Repo({ 'AGENTS.md': '# Notes\n' });
      const applied = await apply(repo, [v1]);
      repo.put('AGENTS.md', '# Notes\n');
      const plan = await update(repo, [v1], [v2], record(applied));
      expect(plan.outcomes).toMatchObject([{ kind: 'kept', attention: true }]);
      expect(repo.text('AGENTS.md')).toBe('# Notes\n');
    });

    it.each([
      ['one marker gone', `${BEGIN}\nUse pnpm.\n`],
      ['a marker duplicated', `${BEGIN}\nx\n${END}\n${BEGIN}\ny\n${END}\n`],
      ['markers out of order', `${END}\nx\n${BEGIN}\n`],
    ])('stops when markers are broken: %s', async (_, text) => {
      const repo = new Repo();
      const applied = await apply(repo, [v1]);
      repo.put('AGENTS.md', text);
      const plan = await update(repo, [v1], [v2], record(applied));
      expect(plan).toMatchObject({ ok: false, writes: [], conflicts: [{ kind: 'markers' }] });
      const settled = await update(repo, [v1], [v2], record(applied), {
        'AGENTS.md#public/demo#rules': 'ours',
      });
      expect(settled.ok).toBe(true);
      expect(repo.text('AGENTS.md')).toBe(text);
    });
  });

  describe('remove', () => {
    it('removes an unchanged block and gives the file back as it was', async () => {
      const original = '# Team notes\nKeep it short.\n';
      const repo = new Repo({ 'AGENTS.md': original });
      const applied = await apply(repo, [v1]);
      const plan = await remove(repo, [v1], record(applied));
      expect(kinds(plan)).toEqual(['deleted']);
      expect(repo.text('AGENTS.md')).toBe(original);
    });

    it('deletes a file it created and emptied', async () => {
      const repo = new Repo();
      const applied = await apply(repo, [v1]);
      await remove(repo, [v1], record(applied));
      expect(repo.files.has('AGENTS.md')).toBe(false);
    });

    it('keeps an edited block with its markers and reports it', async () => {
      const repo = new Repo();
      const applied = await apply(repo, [v1]);
      repo.put('AGENTS.md', `${BEGIN}\nUse pnpm, always.\n${END}\n`);
      const plan = await remove(repo, [v1], record(applied));
      expect(plan.outcomes).toMatchObject([{ kind: 'kept', attention: true }]);
      expect(repo.text('AGENTS.md')).toContain(BEGIN);
    });
  });
});

// ---------------------------------------------------------------------------------------------

describe('extends', () => {
  const base1 = '{ "compilerOptions": { "strict": true } }\n';
  const base2 = '{ "compilerOptions": { "strict": true, "noUncheckedIndexedAccess": true } }\n';
  const stub = '{\n  "extends": ["./.harnessed/public/demo/tsconfig.json"]\n}\n';
  const BASE = '.harnessed/public/demo/tsconfig.json';

  it('places the base under .harnessed and links to it relatively', () => {
    expect(
      extendsLayout({ target: 'apps/web', harness: 'public/demo', path: 'config/tsconfig.json' }),
    ).toEqual({
      path: 'apps/web/config/tsconfig.json',
      basePath: 'apps/web/.harnessed/public/demo/config/tsconfig.json',
      link: '../.harnessed/public/demo/config/tsconfig.json',
    });
    expect(extendsLayout({ target: '.', harness: 'public/demo', path: 'tsconfig.json' }).link).toBe(
      `./${BASE}`,
    );
  });

  describe('apply', () => {
    it('writes the base and seeds the stub when the team has no config', async () => {
      const repo = new Repo();
      const plan = await apply(repo, [extendsClaim(base1, stub)]);
      expect(repo.text(BASE)).toBe(base1);
      expect(repo.text('tsconfig.json')).toBe(stub);
      expect(record(plan)).toMatchObject({
        files: [{ path: BASE, mode: 'extends', stub: 'tsconfig.json', link: `./${BASE}` }],
        seeds: [{ path: 'tsconfig.json', written: sha256(stub) }],
      });
    });

    it('adds the base to the extends of the team config, keeping theirs', async () => {
      const repo = new Repo({
        'tsconfig.json':
          '{\n  // ours\n  "extends": "@tsconfig/node22",\n  "include": ["src"]\n}\n',
      });
      const plan = await apply(repo, [extendsClaim(base1, stub)]);
      expect(plan.decisions).toMatchObject([
        { claim: 'tsconfig.json#/extends', chosen: 'theirs', defaulted: true },
      ]);
      expect(repo.text('tsconfig.json')).toBe(
        `{\n  // ours\n  "extends": [\n    "@tsconfig/node22",\n    "./${BASE}"\n  ],\n  "include": ["src"]\n}\n`,
      );
    });

    it('leaves the team config alone when asked', async () => {
      const repo = new Repo({ 'tsconfig.json': '{ "include": ["src"] }\n' });
      const plan = await apply(repo, [extendsClaim(base1, stub)], {
        'tsconfig.json#/extends': 'ours',
      });
      expect(repo.text('tsconfig.json')).toBe('{ "include": ["src"] }\n');
      expect(record(plan).files[0]?.link).toBeUndefined();
      expect(plan.outcomes.at(-1)).toMatchObject({ kind: 'skipped', attention: true });
    });
  });

  describe('update', () => {
    it('updates the base like owned and never touches the config', async () => {
      const repo = new Repo();
      const applied = await apply(repo, [extendsClaim(base1, stub)]);
      repo.put(
        'tsconfig.json',
        '{ "extends": ["./.harnessed/public/demo/tsconfig.json"], "mine": 1 }\n',
      );
      const plan = await update(
        repo,
        [extendsClaim(base1, stub)],
        [extendsClaim(base2, stub)],
        record(applied),
      );
      expect(kinds(plan)).toEqual(['updated']);
      expect(repo.text(BASE)).toBe(base2);
      expect(repo.text('tsconfig.json')).toContain('"mine": 1');
      expect(record(plan)).toMatchObject({
        files: [{ link: `./${BASE}` }],
        seeds: [{ path: 'tsconfig.json' }],
      });
    });
  });

  describe('remove', () => {
    it('deletes the base and takes its entry out of a config it linked', async () => {
      const original = '{\n  "extends": "@tsconfig/node22"\n}\n';
      const repo = new Repo({ 'tsconfig.json': original });
      const applied = await apply(repo, [extendsClaim(base1, stub)]);
      await remove(repo, [extendsClaim(base1, stub)], record(applied));
      expect(repo.files.has(BASE)).toBe(false);
      expect(repo.text('tsconfig.json')).toBe(
        '{\n  "extends": [\n    "@tsconfig/node22"\n  ]\n}\n',
      );
    });

    it('keeps a seeded config, without the entry, and deletes it with --seeds when unchanged', async () => {
      const repo = new Repo();
      const applied = await apply(repo, [extendsClaim(base1, stub)]);
      await remove(repo, [extendsClaim(base1, stub)], record(applied));
      expect(JSON.parse(repo.text('tsconfig.json') ?? '')).toEqual({});
      const again = new Repo();
      const reapplied = await apply(again, [extendsClaim(base1, stub)]);
      await remove(again, [extendsClaim(base1, stub)], record(reapplied), true);
      expect(again.files.size).toBe(0);
    });

    it('keeps an edited base', async () => {
      const repo = new Repo();
      const applied = await apply(repo, [extendsClaim(base1, stub)]);
      repo.put(BASE, 'edited\n');
      const plan = await remove(repo, [extendsClaim(base1, stub)], record(applied));
      expect(plan.outcomes[0]).toMatchObject({ kind: 'kept', attention: true });
      expect(repo.text(BASE)).toBe('edited\n');
    });
  });
});

// ---------------------------------------------------------------------------------------------

describe('seed', () => {
  const s1 = seed('src/main.ts', 'console.log(1);\n');
  const s1b = seed('src/main.ts', 'console.log(2);\n');

  it('apply writes an absent file and keeps an existing one', async () => {
    const repo = new Repo();
    const plan = await apply(repo, [s1]);
    expect(record(plan).seeds).toEqual([
      { path: 'src/main.ts', written: sha256('console.log(1);\n') },
    ]);
    const kept = new Repo({ 'src/main.ts': 'mine\n' });
    const other = await apply(kept, [s1]);
    expect(other.outcomes).toMatchObject([{ kind: 'kept', attention: true }]);
    expect(kept.text('src/main.ts')).toBe('mine\n');
    expect(record(other).seeds).toEqual([]);
  });

  it('update never touches a seed, edited, unchanged or deleted', async () => {
    const repo = new Repo();
    const applied = await apply(repo, [s1]);
    const plan = await update(repo, [s1], [s1b], record(applied));
    expect(plan.writes).toEqual([]);
    expect(repo.text('src/main.ts')).toBe('console.log(1);\n');
    expect(record(plan).seeds).toEqual(record(applied).seeds);
    repo.delete('src/main.ts');
    expect((await update(repo, [s1], [s1b], record(applied))).writes).toEqual([]);
  });

  it('update seeds a path the new version adds, if absent', async () => {
    const repo = new Repo();
    const applied = await apply(repo, [s1]);
    const added = seed('src/App.test.ts', 'test\n');
    await update(repo, [s1], [s1, added], record(applied));
    expect(repo.text('src/App.test.ts')).toBe('test\n');
  });

  it('remove keeps seeds; --seeds deletes the unchanged ones only', async () => {
    const repo = new Repo();
    const other = seed('src/other.ts', 'other\n');
    const applied = await apply(repo, [s1, other]);
    expect((await remove(repo, [s1, other], record(applied))).writes).toEqual([]);
    repo.put('src/other.ts', 'edited\n');
    const plan = await remove(repo, [s1, other], record(applied), true);
    expect(repo.snapshot()).toEqual({ 'src/other.ts': 'edited\n' });
    expect(plan.outcomes.map((o) => [o.path, o.kind])).toEqual([
      ['src/main.ts', 'deleted'],
      ['src/other.ts', 'kept'],
    ]);
  });
});

// ---------------------------------------------------------------------------------------------

describe('keys', () => {
  const PKG = '{\n  "name": "demo",\n  "scripts": {\n    "build": "tsc"\n  }\n}\n';

  describe('apply', () => {
    it('sets an absent key and keeps the file format', async () => {
      const repo = new Repo({ 'package.json': PKG });
      const plan = await apply(repo, [key('package.json', '/scripts/lint', 'biome check')]);
      expect(repo.text('package.json')).toBe(
        '{\n  "name": "demo",\n  "scripts": {\n    "build": "tsc",\n    "lint": "biome check"\n  }\n}\n',
      );
      expect(record(plan).keys).toEqual([
        {
          file: 'package.json',
          pointer: '/scripts/lint',
          base: expect.any(String),
          created: '/scripts/lint',
        },
      ]);
    });

    it('leaves a key that has the value already', async () => {
      const repo = new Repo({ 'package.json': PKG });
      const plan = await apply(repo, [key('package.json', '/scripts/build', 'tsc')]);
      expect(kinds(plan)).toEqual(['unchanged']);
      expect(plan.writes).toEqual([]);
    });

    it('keeps a different value by default, or replaces it, or adopts it', async () => {
      const claim = key('package.json', '/scripts/build', 'tsup');
      const repo = new Repo({ 'package.json': PKG });
      const skipped = await apply(repo, [claim]);
      expect(skipped.decisions).toMatchObject([
        { claim: 'package.json#/scripts/build', chosen: 'ours' },
      ]);
      expect(repo.text('package.json')).toBe(PKG);
      expect(record(skipped).dropped).toEqual([
        { claim: 'package.json#/scripts/build', reason: 'skipped' },
      ]);
      const adopted = await apply(repo, [claim], { 'package.json#/scripts/build': 'adopt' });
      expect(record(adopted).keys).toHaveLength(1);
      expect(repo.text('package.json')).toBe(PKG);
      await apply(repo, [claim], { 'package.json#/scripts/build': 'replace' });
      expect(repo.text('package.json')).toContain('"build": "tsup"');
    });

    it('adds array entries by value next to the team entries', async () => {
      const repo = new Repo({
        '.claude/settings.json': '{\n  "permissions": {\n    "deny": ["Bash(curl:*)"]\n  }\n}\n',
      });
      await apply(repo, [
        key('.claude/settings.json', '/permissions/deny', ['Bash(rm -rf:*)', 'Bash(curl:*)']),
      ]);
      expect(repo.text('.claude/settings.json')).toBe(
        '{\n  "permissions": {\n    "deny": ["Bash(curl:*)", "Bash(rm -rf:*)"]\n  }\n}\n',
      );
    });

    it('creates the file when absent', async () => {
      const repo = new Repo();
      const plan = await apply(repo, [
        key('.claude/settings.json', '/hooks/Stop', [{ hooks: [] }]),
      ]);
      expect(JSON.parse(repo.text('.claude/settings.json') ?? '')).toEqual({
        hooks: { Stop: [{ hooks: [] }] },
      });
      expect(record(plan).keys[0]?.created).toBe('');
    });

    it('works on YAML and TOML files', async () => {
      const repo = new Repo({
        'release.yaml': '# release\nbranches:\n  - main\n',
        'Cargo.toml': '[package]\nname = "demo"\n',
      });
      await apply(repo, [
        key('release.yaml', '/branches', ['next']),
        key('Cargo.toml', '/workspace/lints/rust/unsafe_code', 'forbid'),
      ]);
      expect(repo.text('release.yaml')).toBe('# release\nbranches:\n  - main\n  - next\n');
      expect(repo.text('Cargo.toml')).toContain('[workspace.lints.rust]\nunsafe_code = "forbid"');
    });

    it('reports a parent that is not an object as a conflict', async () => {
      const repo = new Repo({ 'package.json': '{ "scripts": "none" }\n' });
      const plan = await apply(repo, [key('package.json', '/scripts/lint', 'x')]);
      expect(plan).toMatchObject({ ok: false, conflicts: [{ kind: 'structure' }] });
    });

    it('reports a file it cannot read as a conflict only ours settles', async () => {
      const repo = new Repo({ 'package.json': '{ "scripts": ' });
      const plan = await apply(repo, [key('package.json', '/scripts/lint', 'x')]);
      expect(plan).toMatchObject({
        ok: false,
        conflicts: [{ kind: 'unreadable', options: ['ours'] }],
      });
    });
  });

  describe('update', () => {
    const lint1 = key('package.json', '/scripts/lint', 'biome check');
    const lint2 = key('package.json', '/scripts/lint', 'biome check --error-on-warnings');

    it('sets the new value where the team kept the base', async () => {
      const repo = new Repo({ 'package.json': PKG });
      const applied = await apply(repo, [lint1]);
      const plan = await update(repo, [lint1], [lint2], record(applied));
      expect(kinds(plan)).toEqual(['updated']);
      expect(repo.text('package.json')).toContain('"lint": "biome check --error-on-warnings"');
    });

    it('does nothing where the team already has the new value', async () => {
      const repo = new Repo({ 'package.json': PKG });
      const applied = await apply(repo, [lint1]);
      repo.put(
        'package.json',
        repo.text('package.json')?.replace('biome check', 'biome check --error-on-warnings') ?? '',
      );
      const plan = await update(repo, [lint1], [lint2], record(applied));
      expect(kinds(plan)).toEqual(['unchanged']);
    });

    it('keeps the team value when the harness did not change it', async () => {
      const repo = new Repo({ 'package.json': PKG });
      const applied = await apply(repo, [lint1]);
      repo.put('package.json', repo.text('package.json')?.replace('biome check', 'eslint .') ?? '');
      const plan = await update(repo, [lint1], [lint1], record(applied));
      expect(kinds(plan)).toEqual(['kept']);
      expect(repo.text('package.json')).toContain('"lint": "eslint ."');
    });

    it('reports a conflict when both changed the value, with the three values', async () => {
      const repo = new Repo({ 'package.json': PKG });
      const applied = await apply(repo, [lint1]);
      repo.put('package.json', repo.text('package.json')?.replace('biome check', 'eslint .') ?? '');
      const plan = await update(repo, [lint1], [lint2], record(applied));
      expect(plan).toMatchObject({
        ok: false,
        writes: [],
        conflicts: [
          {
            kind: 'value',
            values: {
              base: 'biome check',
              current: 'eslint .',
              next: 'biome check --error-on-warnings',
            },
          },
        ],
      });
      const settled = await update(repo, [lint1], [lint2], record(applied), {
        'package.json#/scripts/lint': { content: '"biome check && eslint ."' },
      });
      expect(settled.ok).toBe(true);
      expect(repo.text('package.json')).toContain('"lint": "biome check && eslint ."');
    });

    it('treats a key the team deleted as their value', async () => {
      const repo = new Repo({ 'package.json': PKG });
      const applied = await apply(repo, [lint1]);
      repo.put('package.json', PKG);
      expect(kinds(await update(repo, [lint1], [lint1], record(applied)))).toEqual(['kept']);
      expect((await update(repo, [lint1], [lint2], record(applied))).conflicts).toMatchObject([
        { kind: 'value', values: { current: undefined } },
      ]);
    });

    it('updates array entries by value and never touches the team entries', async () => {
      const deny1 = key('s.json', '/deny', ['a', 'b']);
      const deny2 = key('s.json', '/deny', ['a', 'c']);
      const repo = new Repo({ 's.json': '{\n  "deny": [\n    "mine"\n  ]\n}\n' });
      const applied = await apply(repo, [deny1]);
      repo.put(
        's.json',
        '{\n  "deny": [\n    "mine",\n    "a",\n    "b",\n    "mine too"\n  ]\n}\n',
      );
      await update(repo, [deny1], [deny2], record(applied));
      expect(JSON.parse(repo.text('s.json') ?? '')).toEqual({
        deny: ['mine', 'a', 'mine too', 'c'],
      });
    });
  });

  describe('remove', () => {
    it('removes a key still at its base, and the containers it created', async () => {
      const repo = new Repo({ 'package.json': '{\n  "name": "demo"\n}\n' });
      const claims = [
        key('package.json', '/scripts/lint', 'biome check'),
        key('package.json', '/scripts/test', 'vitest'),
      ];
      const applied = await apply(repo, claims);
      expect(record(applied).keys.map((k) => k.created)).toEqual(['/scripts', '/scripts']);
      await remove(repo, claims, record(applied));
      expect(repo.text('package.json')).toBe('{\n  "name": "demo"\n}\n');
    });

    it('deletes the file it created once it is empty', async () => {
      const repo = new Repo();
      const claims = [
        key('.claude/settings.json', '/hooks/Stop', [{ x: 1 }]),
        key('.claude/settings.json', '/permissions/deny', ['a']),
      ];
      const applied = await apply(repo, claims);
      await remove(repo, [...claims].reverse(), record(applied));
      expect(repo.files.size).toBe(0);
    });

    it('keeps an edited value and reports it', async () => {
      const repo = new Repo({ 'package.json': PKG });
      const claim = key('package.json', '/scripts/lint', 'biome check');
      const applied = await apply(repo, [claim]);
      repo.put('package.json', repo.text('package.json')?.replace('biome check', 'eslint .') ?? '');
      const plan = await remove(repo, [claim], record(applied));
      expect(plan.outcomes).toMatchObject([{ kind: 'kept', attention: true }]);
      expect(repo.text('package.json')).toContain('"lint": "eslint ."');
    });

    it('removes owned array entries by value and leaves the team entries, shared ones included', async () => {
      const repo = new Repo({ 's.json': '{\n  "deny": ["mine", "shared"]\n}\n' });
      const claim = key('s.json', '/deny', ['ours', 'shared']);
      const applied = await apply(repo, [claim]);
      expect(record(applied).keys[0]?.shared).toEqual([expect.stringMatching(/^sha256:/)]);
      await remove(repo, [claim], record(applied));
      expect(repo.text('s.json')).toBe('{\n  "deny": ["mine", "shared"]\n}\n');
    });
  });
});

// ---------------------------------------------------------------------------------------------

describe('the plan', () => {
  const v1 = owned('a.txt', 'one\n');
  const v2 = owned('a.txt', 'two\n');

  it('stops when the re-rendered base does not match the lock', async () => {
    const repo = new Repo();
    const applied = await apply(repo, [v1]);
    const plan = await update(repo, [owned('a.txt', 'tampered\n')], [v2], record(applied));
    expect(plan).toMatchObject({
      ok: false,
      writes: [],
      preview: [],
      stop: {
        reason: 'base-mismatch',
        mismatches: [{ claim: 'a.txt', expected: sha256('one\n'), actual: sha256('tampered\n') }],
      },
    });
    expect(plan.record).toBeUndefined();
    expect(repo.text('a.txt')).toBe('one\n');
  });

  it('stops when the re-render has a claim the lock lacks, or lacks one it has', async () => {
    const repo = new Repo();
    const applied = await apply(repo, [v1]);
    const extra = await update(repo, [v1, owned('b.txt', 'b\n')], [v2], record(applied));
    expect(extra.stop?.mismatches).toEqual([{ claim: 'b.txt', actual: sha256('b\n') }]);
    const missing = await remove(repo, [], record(applied));
    expect(missing.stop?.mismatches).toEqual([{ claim: 'a.txt', expected: sha256('one\n') }]);
  });

  it('removes claims the new version no longer has, by the remove rules', async () => {
    const repo = new Repo();
    const gone = owned('gone.txt', 'gone\n');
    const applied = await apply(repo, [v1, gone]);
    const plan = await update(repo, [v1, gone], [v1], record(applied));
    expect(repo.files.has('gone.txt')).toBe(false);
    expect(record(plan).files.map((f) => f.path)).toEqual(['a.txt']);
  });

  it('keeps a claim skipped at apply skipped on every update', async () => {
    const repo = new Repo({ 'a.txt': 'mine\n' });
    const applied = await apply(repo, [v1]);
    const plan = await update(repo, [v1], [v2], record(applied));
    expect(repo.text('a.txt')).toBe('mine\n');
    expect(record(plan).dropped).toEqual([{ claim: 'a.txt', reason: 'skipped' }]);
  });

  it('is atomic: one conflict and nothing of the application is written', async () => {
    const repo = new Repo();
    const other1 = owned('b.txt', 'b\n');
    const other2 = owned('b.txt', 'b2\n');
    const applied = await apply(repo, [v1, other1]);
    repo.put('a.txt', 'mine\n');
    const plan = await update(repo, [v1, other1], [v2, other2], record(applied));
    expect(plan.ok).toBe(false);
    expect(plan.writes).toEqual([]);
    expect(plan.preview.map((change) => change.path)).toEqual(['b.txt']);
    expect(repo.text('b.txt')).toBe('b\n');
  });

  it('composes several claims in one file in order', async () => {
    const repo = new Repo({ 'AGENTS.md': '# Notes\n' });
    const a = section('AGENTS.md', 'A\n', 'public/a#x');
    const b = section('AGENTS.md', 'B\n', 'public/a#y');
    const plan = await apply(repo, [a, b]);
    expect(plan.writes).toHaveLength(1);
    expect(repo.text('AGENTS.md')).toBe(
      '# Notes\n\n<!-- harnessed:begin public/a#x -->\nA\n<!-- harnessed:end public/a#x -->\n\n<!-- harnessed:begin public/a#y -->\nB\n<!-- harnessed:end public/a#y -->\n',
    );
  });

  it('refuses the same claim twice', async () => {
    await expect(planApply({ read: () => undefined, claims: [v1, v2] })).rejects.toThrow(/twice/);
  });

  it('refuses adopt as the answer to a conflict', async () => {
    const repo = new Repo();
    const applied = await apply(repo, [v1]);
    repo.put('a.txt', 'mine\n');
    await expect(update(repo, [v1], [v2], record(applied), { 'a.txt': 'adopt' })).rejects.toThrow(
      /adopt/,
    );
  });
});
