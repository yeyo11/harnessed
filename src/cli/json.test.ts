/**
 * `--json` (schema/output.schema.json): every document the CLI prints validates against the
 * schema, carries what a program needs to answer each item on its own, and the two calls of `new`
 * keep per-item consent without an accept-all.
 */

import { existsSync, readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { gitText } from '../git/git.js';
import { canonicalJson, sha256 } from '../lock/hash.js';
import {
  APP,
  cleanup,
  commitAll,
  demo,
  fakeCreate,
  GUIDE_V2,
  isolateGit,
  linted,
  newLibrary,
  newRepo,
  publish,
  read,
  temp,
} from '../ops/test-support/fixtures.js';
import type { Exec } from '../ops/types.js';
import type { OutputDocument } from './json.js';
import { type Io, main } from './main.js';

beforeAll(isolateGit);
afterAll(cleanup);

const schema: unknown = JSON.parse(
  readFileSync(new URL('../../schema/output.schema.json', import.meta.url), 'utf8'),
);
const validate = new Ajv2020({
  allErrors: true,
  strict: true,
  strictRequired: false,
  allowUnionTypes: true,
}).compile(schema as object);

const LINT = 'package-script:package.json#/scripts/lint';

function io(cwd: string, exec?: Exec): Io & { stdout: string; stderr: string } {
  const captured: Io & { stdout: string; stderr: string } = {
    cwd,
    paths: {
      configFile: join(tmpdir(), 'harnessed-none', 'libraries.json'),
      cacheDir: join(tmpdir(), 'harnessed-none', 'cache'),
    },
    stdout: '',
    stderr: '',
    out: (text: string) => {
      captured.stdout += text;
    },
    err: (text: string) => {
      captured.stderr += text;
    },
    // A terminal is there, and --json must still never ask.
    ask: async () => {
      throw new Error('--json must not ask');
    },
  };
  if (exec !== undefined) captured.exec = exec;
  return captured;
}

/** Runs the CLI and reads stdout as exactly one document valid against the schema. */
async function run(
  argv: string[],
  cwd: string,
  exec?: Exec,
): Promise<{ code: number; doc: OutputDocument }> {
  const at = io(cwd, exec);
  const code = await main(argv, at);
  const doc = JSON.parse(at.stdout) as OutputDocument;
  if (!validate(doc)) throw new Error(JSON.stringify(validate.errors, null, 2));
  return { code, doc };
}

describe('--json on apply, update and remove', () => {
  it('prints the plan on a dry run: items with their exact content and what declining leaves out', async () => {
    const library = await newLibrary([demo()]);
    const repo = await newRepo(APP);
    const { code, doc } = await run(
      ['apply', 'public/demo', '--library', library, '--dry-run', '--json', '--diff'],
      repo,
    );
    expect(code).toBe(0);
    expect(doc).toMatchObject({ schema: 1, command: 'apply', status: 'planned' });
    const plan = doc.plan;
    expect(plan?.planHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(plan?.items).toHaveLength(1);
    const item = plan?.items[0];
    expect(item).toMatchObject({
      id: LINT,
      kind: 'package-script',
      harness: 'public/demo',
      source: {
        type: 'value',
        file: 'package.json',
        pointer: '/scripts/lint',
        value: 'biome check .',
      },
      declining: {
        possible: true,
        items: [LINT],
        files: [{ path: 'package.json', effect: 'not-written' }],
      },
    });
    // The hash can be checked on the content given.
    const source = item?.source;
    expect(source?.type === 'value' && sha256(canonicalJson(source.value))).toBe(item?.sha256);
    const guide = plan?.writes.find((w) => w.path === 'docs/guide.md');
    expect(guide).toMatchObject({
      change: 'create',
      executable: false,
      claims: [
        { claim: 'docs/guide.md', mode: 'owned', harness: 'public/demo', outcome: 'created' },
      ],
    });
    expect(guide?.diff).toContain('+++ b/docs/guide.md');
    expect(plan?.writes.map((w) => w.path)).toContain('harnessed.lock.json');
    expect(await gitText(['branch', '--format=%(refname:short)'], { cwd: repo })).toBe('main');
  });

  it('says what is missing, then writes with the answers and the plan hash', async () => {
    const library = await newLibrary([demo()]);
    const repo = await newRepo(APP);
    const asked = await run(['apply', 'public/demo', '--library', library, '--json'], repo);
    expect(asked.code).toBe(1);
    expect(asked.doc.status).toBe('needs-answers');
    const item = asked.doc.plan?.items[0];
    expect(asked.doc.needs).toEqual({
      answers: [{ id: LINT, sha256: item?.sha256 }],
      confirmation: true,
    });
    expect(item?.declining?.possible).toBe(true);

    const written = await run(
      [
        'apply',
        'public/demo',
        '--library',
        library,
        '--json',
        '--accept',
        `${LINT}=${item?.sha256}`,
        '--plan-hash',
        asked.doc.plan?.planHash ?? '',
      ],
      repo,
    );
    expect(written.code).toBe(0);
    expect(written.doc.status).toBe('written');
    expect(written.doc.result).toMatchObject({ written: true, here: false, leftOut: [] });
    expect(written.doc.result?.branch).toMatch(/^harnessed\/apply-demo-[0-9a-f]{7}$/);
    expect(written.doc.result?.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(written.doc.result?.files).toEqual(
      expect.arrayContaining(['AGENTS.md', 'docs/guide.md', 'package.json', 'harnessed.lock.json']),
    );
    // Nothing reached the checkout: the result is a branch.
    expect(await read(repo, 'docs/guide.md')).toBeUndefined();
  });

  it('leaves out what --decline names and reports it in the result', async () => {
    const library = await newLibrary([demo()]);
    const repo = await newRepo(APP);
    const { code, doc } = await run(
      [
        'apply',
        'public/demo',
        '--library',
        library,
        '--json',
        '--decline',
        LINT,
        '--yes',
        '--here',
      ],
      repo,
    );
    expect(code).toBe(0);
    expect(doc.plan?.items).toEqual([]);
    expect(doc.plan?.declined).toMatchObject([{ id: LINT, reason: 'declined' }]);
    expect(doc.result).toMatchObject({ written: true, here: true, leftOut: [LINT] });
    expect(doc.result?.branch).toBeUndefined();
    expect(await read(repo, 'docs/guide.md')).toBeDefined();
  });

  it('refuses a plan that differs from --plan-hash, as a JSON error', async () => {
    const library = await newLibrary([demo()]);
    const repo = await newRepo(APP);
    const { doc: planned } = await run(
      ['apply', 'public/demo', '--library', library, '--dry-run', '--json'],
      repo,
    );
    const item = planned.plan?.items[0];
    const { code, doc } = await run(
      [
        'apply',
        'public/demo',
        '--library',
        library,
        '--json',
        '--accept',
        `${LINT}=${item?.sha256}`,
        '--plan-hash',
        `sha256:${'0'.repeat(64)}`,
      ],
      repo,
    );
    expect(code).toBe(1);
    expect(doc).toEqual({
      schema: 1,
      command: 'apply',
      status: 'error',
      error: {
        code: 'plan-changed',
        message: 'The plan changed since it was shown; review it again.',
      },
    });
  });

  it('reports a conflict as blocked, with what can answer it', async () => {
    const library = await newLibrary([demo()]);
    const repo = await newRepo(APP);
    const first = await run(['apply', 'public/demo', '--library', library, '--json'], repo);
    const sha = first.doc.plan?.items[0]?.sha256 ?? '';
    await run(
      [
        'apply',
        'public/demo',
        '--library',
        library,
        '--json',
        '--here',
        '--yes',
        '--accept',
        `${LINT}=${sha}`,
      ],
      repo,
    );
    await writeFile(
      join(repo, 'docs/guide.md'),
      'line 1\nline 2 is ours\nline 3\nline 4\nline 5\n',
    );
    await commitAll(repo, 'applied and edited');
    await publish(library, [demo('1.1.0', GUIDE_V2)]);

    const { code, doc } = await run(
      ['update', 'public/demo', '--library', library, '--json', '--yes'],
      repo,
    );
    expect(code).toBe(1);
    expect(doc.status).toBe('blocked');
    expect(doc.plan?.ok).toBe(false);
    expect(doc.plan?.conflicts).toMatchObject([
      { claim: 'docs/guide.md', kind: 'content', options: ['ours', 'theirs', 'content'] },
    ]);
    expect(doc.plan?.conflicts[0]?.merged).toContain('<<<<<<<');
  });

  it('prints usage errors and refusals as JSON documents', async () => {
    const dir = await temp();
    const usage = await run(['apply', 'Not A Harness', '--json'], dir);
    expect(usage.code).toBe(2);
    expect(usage.doc).toMatchObject({ status: 'error', error: { code: 'usage' } });
    expect(usage.doc.error?.message).toContain('is not a harness');

    const status = await run(['status', '--json'], dir);
    expect(status.code).toBe(2);
    expect(status.doc).toMatchObject({ command: 'status', error: { code: 'usage' } });

    const library = await newLibrary([demo()]);
    const repo = await newRepo(APP);
    const refused = await run(['remove', 'public/demo', '--library', library, '--json'], repo);
    expect(refused.code).toBe(1);
    expect(refused.doc.error).toEqual({
      code: 'refused',
      message: 'public/demo is not applied here.',
    });
  });
});

describe('--json on new: create first, the rest of the plan after it', () => {
  it('plans create, runs it, stops with status 3 for the apply, and goes on with --resume', async () => {
    const library = await newLibrary([linted()]);
    const fakeExec = fakeCreate();
    const runs = fakeExec.runs;
    const parent = await temp();
    const dir = join(parent, 'my-app');

    const planned = await run(
      ['new', 'public/starter', 'my-app', '--library', library, '--dry-run', '--json'],
      parent,
      fakeExec,
    );
    expect(planned.code).toBe(0);
    expect(planned.doc.status).toBe('planned');
    expect(planned.doc.plan).toBeUndefined();
    const create = planned.doc.create;
    expect(create).toMatchObject({
      id: 'create',
      version: '1.0.0',
      argv: ['pnpm', 'dlx', 'create-thing@1.2.3', 'my-app'],
      network: true,
      expects: ['package.json'],
      why: 'Makes the project',
      dir,
      ran: false,
      declining: { possible: true, stops: true },
    });
    expect(create?.sha256).toBe(sha256(canonicalJson(create?.argv)));
    expect(planned.doc.next).toMatchObject({
      after: 'create',
      command: [
        'harnessed',
        'new',
        'public/starter@1.0.0',
        dir,
        '--accept',
        `create=${create?.sha256}`,
      ],
    });
    expect(existsSync(dir)).toBe(false);
    expect(runs).toEqual([]);

    const created = await run(
      [
        'new',
        'public/starter@1.0.0',
        'my-app',
        '--library',
        library,
        '--json',
        '--accept',
        `create=${create?.sha256}`,
      ],
      parent,
      fakeExec,
    );
    expect(created.code).toBe(3);
    expect(created.doc.status).toBe('needs-answers');
    expect(created.doc.create).toMatchObject({ ran: true, exitCode: 0, stdout: 'created' });
    const item = created.doc.plan?.items[0];
    expect(item).toMatchObject({ id: LINT, declining: { possible: true, items: [LINT] } });
    expect(created.doc.needs).toEqual({
      answers: [{ id: LINT, sha256: item?.sha256 }],
      confirmation: true,
    });
    expect(created.doc.next).toMatchObject({
      after: 'apply',
      command: ['harnessed', 'new', 'public/starter@1.0.0', dir, '--resume'],
    });
    expect(runs).toHaveLength(1);

    const done = await run(
      [
        'new',
        'public/starter@1.0.0',
        dir,
        '--resume',
        '--library',
        library,
        '--json',
        '--accept',
        `${LINT}=${item?.sha256}`,
        '--plan-hash',
        created.doc.plan?.planHash ?? '',
      ],
      parent,
      fakeExec,
    );
    expect(done.code).toBe(0);
    expect(done.doc.status).toBe('written');
    expect(done.doc.create).toMatchObject({ ran: false, resumed: true });
    expect(done.doc.result?.firstCommit).toMatch(/^[0-9a-f]{40}$/);
    expect(runs).toHaveLength(1);
    expect(await read(dir, 'package.json')).toContain('biome check .');
  });

  it('stops before anything runs when create has no answer, or is declined', async () => {
    const library = await newLibrary([linted()]);
    const fakeExec = fakeCreate();
    const parent = await temp();
    const unanswered = await run(
      ['new', 'public/starter', 'app', '--library', library, '--json'],
      parent,
      fakeExec,
    );
    expect(unanswered.code).toBe(1);
    expect(unanswered.doc.status).toBe('needs-answers');
    expect(unanswered.doc.needs?.answers).toEqual([
      { id: 'create', sha256: unanswered.doc.create?.sha256 },
    ]);
    const declined = await run(
      ['new', 'public/starter', 'app', '--library', library, '--json', '--decline', 'create'],
      parent,
      fakeExec,
    );
    expect(declined.code).toBe(1);
    expect(declined.doc.status).toBe('declined');
    expect(existsSync(join(parent, 'app'))).toBe(false);
  });
});
