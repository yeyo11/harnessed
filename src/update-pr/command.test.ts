import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Io, main } from '../cli/main.js';
import { git } from '../git/git.js';
import { openLibrary } from '../library/index.js';
import { acme, emptyLibrary, release, writeIndex } from '../library/test-support/library.js';
import { runOperation } from '../ops/execute.js';
import {
  APP,
  cleanup,
  commitAll,
  GUIDE_V2,
  isolateGit,
  newRepo,
  temp,
} from '../ops/test-support/fixtures.js';
import type { Fetch } from './host.js';

beforeAll(isolateGit);
afterAll(cleanup);

type Captured = Io & { stdout: string; stderr: string };

function io(cwd: string, home: string, extra: Partial<Io> = {}): Captured {
  const captured: Captured = {
    cwd,
    paths: { configFile: join(home, 'config', 'libraries.json'), cacheDir: join(home, 'cache') },
    stdout: '',
    stderr: '',
    out: (text: string) => {
      captured.stdout += text;
    },
    err: (text: string) => {
      captured.stderr += text;
    },
    ...extra,
  };
  return captured;
}

/** An app with acme/demo 1.0.0 applied and pushed, and a library whose 1.1.0 is on offer. */
async function setup(): Promise<{ app: string; home: string }> {
  const lib = await emptyLibrary();
  await release(lib, acme('1.0.0'), '2026-01-01T00:00:00Z');
  await release(lib, acme('1.1.0', GUIDE_V2), '2026-02-01T00:00:00Z');
  await writeIndex(lib);
  const home = await temp();
  expect(await main(['library', 'add', lib], io(lib, home))).toBe(0);

  const origin = await temp();
  await git(['init', '--quiet', '--bare'], { cwd: origin });
  const app = await newRepo(APP);
  await git(['remote', 'add', 'origin', origin], { cwd: app });
  await runOperation(
    { op: 'apply', harness: 'acme/demo', version: '1.0.0' },
    {
      cwd: app,
      provider: openLibrary(
        { url: lib, namespace: 'acme' },
        { cacheDir: join(home, 'cache'), mode: 'cached' },
      ),
      here: true,
      confirm: async (plan) => ({
        accepted: new Map(plan.items.map((item) => [item.id, item.hash])),
        planHash: plan.planHash,
      }),
    },
  );
  await commitAll(app, 'apply');
  await git(['push', '--quiet', 'origin', 'main'], { cwd: app });
  return { app, home };
}

const ACTIONS = {
  GITHUB_ACTIONS: 'true',
  GITHUB_REPOSITORY: 'acme/app',
  GITHUB_API_URL: 'https://api.github.test',
  GITHUB_REF: 'refs/heads/main',
  GITHUB_TOKEN: 'the-repository-token',
};

describe('harnessed update --pr', () => {
  it('shows the pull requests it would open on a dry run', async () => {
    const { app, home } = await setup();
    const at = io(app, home);
    expect(await main(['update', '--pr', '--dry-run'], at)).toBe(0);
    expect(at.stdout).toContain('acme/demo 1.0.0 → 1.1.0: planned');
    expect(at.stdout).toContain('Title: chore(harness): update acme/demo 1.0.0 to 1.1.0');
    expect(at.stdout).toContain('+line 2 from 1.1.0');
  });

  it('opens a pull request on GitHub with the repository token from the environment', async () => {
    const { app, home } = await setup();
    const sent: { method: string; url: string; auth: string | undefined }[] = [];
    const fetch: Fetch = async (url, init) => {
      sent.push({ method: init.method, url, auth: init.headers.Authorization });
      if (init.method === 'GET') return { status: 200, ok: true, text: async () => '[]' };
      const body = JSON.parse(init.body ?? '{}') as { title: string; body: string; head: string };
      const pull = {
        number: 1,
        node_id: 'PR_1',
        html_url: 'https://github.test/acme/app/pull/1',
        state: 'open',
        draft: false,
        title: body.title,
        body: body.body,
        head: { ref: body.head, repo: { full_name: 'acme/app' } },
      };
      return { status: 201, ok: true, text: async () => JSON.stringify(pull) };
    };
    const at = io(app, home, { env: ACTIONS, fetch });
    expect(await main(['update', '--pr'], at)).toBe(0);
    expect(at.stdout).toContain('opened #1 https://github.test/acme/app/pull/1');
    expect(sent.map((s) => s.method)).toEqual(['GET', 'POST', 'GET']);
    expect(sent.every((s) => s.auth === 'Bearer the-repository-token')).toBe(true);
    expect(sent[1]?.url).toBe('https://api.github.test/repos/acme/app/pulls');
  });

  it('needs a token, and refuses what the bot does not do', async () => {
    const { app, home } = await setup();
    const noToken = io(app, home, { env: { ...ACTIONS, GITHUB_TOKEN: '' } });
    expect(await main(['update', '--pr'], noToken)).toBe(2);
    expect(noToken.stderr).toContain('Set HARNESSED_TOKEN (or GITHUB_TOKEN)');

    for (const args of [
      ['--library', app],
      ['--accept', `file:x=sha256:${'a'.repeat(64)}`],
      ['--to', '1.1.0'],
      ['acme/demo@1.1.0'],
      ['--base', '--evil'],
    ]) {
      const at = io(app, home, { env: ACTIONS });
      expect(await main(['update', '--pr', ...args], at), args.join(' ')).toBe(2);
    }
  });
});
