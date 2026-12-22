import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { git, gitText } from '../git/git.js';
import { type LibraryProvider, openLibrary } from '../library/index.js';
import { acme, emptyLibrary, release, writeIndex } from '../library/test-support/library.js';
import { runOperation } from '../ops/execute.js';
import type { HarnessSpec } from '../ops/test-support/fixtures.js';
import {
  APP,
  cleanup,
  commitAll,
  demo,
  GUIDE_V1,
  GUIDE_V2,
  isolateGit,
  json,
  newRepo,
  temp,
  writeTree,
} from '../ops/test-support/fixtures.js';
import { OperationError } from '../ops/types.js';
import { commitOf } from './body.js';
import type { CodeHost, PullInput, PullRequest } from './host.js';
import { updatePullRequests } from './run.js';

beforeAll(isolateGit);
afterAll(cleanup);

const BRANCH = 'harnessed/update/acme/demo';
const OFFERED = new Date('2026-06-15T00:00:00Z');
const WAITING = new Date('2026-06-03T00:00:00Z');

/** A code host in memory: pull requests as a list, and the calls made to it. */
class FakeHost implements CodeHost {
  readonly kind = 'github' as const;
  readonly bodyLimit = 60_000;
  readonly pulls: PullRequest[] = [];
  readonly calls: string[] = [];
  readonly comments: string[] = [];

  async pullsFor(branch: string): Promise<PullRequest[]> {
    return this.pulls
      .filter((p) => p.branch === branch)
      .reverse()
      .map((p) => ({ ...p }));
  }

  async openPulls(prefix: string): Promise<PullRequest[]> {
    return this.pulls
      .filter((p) => p.state === 'open' && p.branch.startsWith(prefix))
      .map((p) => ({ ...p }));
  }

  async create(branch: string, _base: string, input: PullInput): Promise<PullRequest> {
    this.calls.push('create');
    const number = this.pulls.length + 1;
    const pull: PullRequest = {
      number,
      url: `https://example.test/pull/${number}`,
      state: 'open',
      branch,
      ...input,
    };
    this.pulls.push(pull);
    return { ...pull };
  }

  async update(pull: PullRequest, input: PullInput): Promise<PullRequest> {
    this.calls.push('update');
    const found = this.pulls.find((p) => p.number === pull.number) as PullRequest;
    Object.assign(found, input);
    return { ...found };
  }

  async close(pull: PullRequest, comment: string): Promise<void> {
    this.calls.push('close');
    this.comments.push(comment);
    const found = this.pulls.find((p) => p.number === pull.number) as PullRequest;
    found.state = 'closed';
  }
}

/** A library with acme/demo 1.0.0 long ago and `next` (1.1.0) on 2026-06-01. */
async function library(next: HarnessSpec): Promise<string> {
  const dir = await emptyLibrary();
  await release(dir, acme('1.0.0'), '2026-01-01T00:00:00Z');
  await release(dir, next, '2026-06-01T00:00:00Z');
  await writeIndex(dir);
  return dir;
}

function provider(lib: string, cacheDir: string, now: Date): LibraryProvider {
  return openLibrary({ url: lib, namespace: 'acme' }, { cacheDir, now: () => now });
}

/** An application repository with acme/demo 1.0.0 applied, pushed to a bare `origin`. */
async function appWithDemo(
  lib: string,
  cacheDir: string,
): Promise<{ app: string; origin: string }> {
  const origin = await temp();
  await git(['init', '--quiet', '--bare'], { cwd: origin });
  const app = await newRepo(APP);
  await git(['remote', 'add', 'origin', origin], { cwd: app });
  await runOperation(
    { op: 'apply', harness: 'acme/demo', version: '1.0.0' },
    {
      cwd: app,
      provider: provider(lib, cacheDir, OFFERED),
      here: true,
      confirm: async (plan) => ({
        accepted: new Map(plan.items.map((item) => [item.id, item.hash])),
        planHash: plan.planHash,
      }),
    },
  );
  await commitAll(app, 'apply acme/demo 1.0.0');
  await git(['push', '--quiet', 'origin', 'main'], { cwd: app });
  return { app, origin };
}

async function tipOf(origin: string, branch: string): Promise<string | undefined> {
  const out = await gitText(['ls-remote', '--heads', origin, `refs/heads/${branch}`], {
    cwd: origin,
  });
  return out === '' ? undefined : out.slice(0, 40);
}

async function commitAndPush(app: string, files: Record<string, string>, message: string) {
  await writeTree(app, files);
  await commitAll(app, message);
  await git(['push', '--quiet', 'origin', 'main'], { cwd: app });
}

const guideOnly = acme('1.1.0', GUIDE_V2);
const newScript: HarnessSpec = {
  ...demo('1.1.0', GUIDE_V1, {
    files: { 'files/root/package.json': json({ scripts: { lint: 'biome check --write .' } }) },
  }),
  id: 'acme/demo',
};

describe('update pull requests', () => {
  it('opens the update itself when nothing executable changes, and leaves it while it holds', async () => {
    const lib = await library(guideOnly);
    const cacheDir = await temp();
    const { app, origin } = await appWithDemo(lib, cacheDir);
    const host = new FakeHost();
    const options = {
      cwd: app,
      provider: provider(lib, cacheDir, OFFERED),
      host,
      base: 'main',
      versionInfo: async () => ({
        publishedAt: '2026-06-01T00:00:00Z',
        offeredAt: '2026-06-08T00:00:00.000Z',
      }),
    };

    const result = await updatePullRequests(options);
    expect(result.ok).toBe(true);
    expect(result.outcomes).toMatchObject([
      { harness: 'acme/demo', action: 'opened', kind: 'ready', from: '1.0.0', to: '1.1.0' },
    ]);
    const pull = host.pulls[0] as PullRequest;
    expect(pull).toMatchObject({ branch: BRANCH, draft: false });
    expect(pull.title).toBe('chore(harness): update acme/demo 1.0.0 to 1.1.0');
    expect(pull.body).toContain('+line 2 from 1.1.0');
    expect(pull.body).toContain('offered from 2026-06-08');

    const tip = await tipOf(origin, BRANCH);
    expect(commitOf(pull.body)).toBe(tip);
    const main = await tipOf(origin, 'main');
    expect(await gitText(['rev-parse', `${tip}^`], { cwd: origin })).toBe(main);
    expect(await gitText(['show', `${tip}:docs/guide.md`], { cwd: origin })).toBe(
      GUIDE_V2.trimEnd(),
    );
    const lock = JSON.parse(await gitText(['show', `${tip}:harnessed.lock.json`], { cwd: origin }));
    expect(lock.applications[0].version).toBe('1.1.0');
    // runOperation's local branch is not left behind in the person's (or the runner's) clone.
    expect(await gitText(['branch', '--list', 'harnessed/*'], { cwd: app })).toBe('');

    const again = await updatePullRequests(options);
    expect(again.outcomes[0]?.action).toBe('unchanged');
    expect(await tipOf(origin, BRANCH)).toBe(tip);

    // A change elsewhere on the base does not touch a pull request whose update is the same.
    await commitAndPush(app, { 'README.md': '# App\n' }, 'docs: readme');
    const third = await updatePullRequests(options);
    expect(third.outcomes[0]?.action).toBe('unchanged');
    expect(await tipOf(origin, BRANCH)).toBe(tip);
    expect(host.calls).toEqual(['create']);

    // A change to a file the update writes does: the branch is rebuilt on the new base.
    await commitAndPush(
      app,
      { 'docs/guide.md': `${GUIDE_V1}line 6 from the team\n` },
      'docs: guide',
    );
    const fourth = await updatePullRequests(options);
    expect(fourth.outcomes[0]).toMatchObject({ action: 'refreshed', kind: 'ready' });
    const rebuilt = await tipOf(origin, BRANCH);
    expect(rebuilt).not.toBe(tip);
    expect(await gitText(['show', `${rebuilt}:docs/guide.md`], { cwd: origin })).toBe(
      `${GUIDE_V2}line 6 from the team`,
    );
    expect(commitOf(host.pulls[0]?.body ?? '')).toBe(rebuilt);
  });

  it('never pushes executable changes: their pull request is a draft notice that writes nothing', async () => {
    const lib = await library(newScript);
    const cacheDir = await temp();
    const { app, origin } = await appWithDemo(lib, cacheDir);
    const host = new FakeHost();
    const result = await updatePullRequests({
      cwd: app,
      provider: provider(lib, cacheDir, OFFERED),
      host,
      base: 'main',
    });
    expect(result.outcomes).toMatchObject([{ action: 'opened', kind: 'consent' }]);
    const pull = host.pulls[0] as PullRequest;
    expect(pull.draft).toBe(true);
    expect(pull.body).toContain('Waiting for your consent');
    expect(pull.body).toContain('package.json#/scripts/lint');
    expect(pull.body).toContain('biome check --write .');
    expect(pull.body).toContain('harnessed update acme/demo --to 1.1.0');

    const tip = (await tipOf(origin, BRANCH)) as string;
    const main = (await tipOf(origin, 'main')) as string;
    expect(await gitText(['rev-parse', `${tip}^{tree}`], { cwd: origin })).toBe(
      await gitText(['rev-parse', `${main}^{tree}`], { cwd: origin }),
    );
    expect(await gitText(['show', `${tip}:package.json`], { cwd: origin })).not.toContain(
      '--write',
    );
  });

  it('opens a conflicting update as a draft that names the hunks', async () => {
    const lib = await library(guideOnly);
    const cacheDir = await temp();
    const { app, origin } = await appWithDemo(lib, cacheDir);
    await commitAndPush(
      app,
      { 'docs/guide.md': 'line 1\nline 2 from the team\nline 3\nline 4\nline 5\n' },
      'docs: our guide',
    );
    const host = new FakeHost();
    const result = await updatePullRequests({
      cwd: app,
      provider: provider(lib, cacheDir, OFFERED),
      host,
      base: 'main',
    });
    expect(result.outcomes).toMatchObject([{ action: 'opened', kind: 'conflict' }]);
    const pull = host.pulls[0] as PullRequest;
    expect(pull.draft).toBe(true);
    expect(pull.body).toContain('### Conflicts');
    expect(pull.body).toMatch(/Lines \d+ to \d+:/);
    expect(pull.body).toContain('line 2 from the team');
    expect(pull.body).toContain('<<<<<<<');
    const tip = (await tipOf(origin, BRANCH)) as string;
    expect(await gitText(['show', `${tip}:docs/guide.md`], { cwd: origin })).toContain(
      'from the team',
    );
  });

  it('offers nothing during the wait', async () => {
    const lib = await library(guideOnly);
    const cacheDir = await temp();
    const { app, origin } = await appWithDemo(lib, cacheDir);
    const host = new FakeHost();
    const result = await updatePullRequests({
      cwd: app,
      provider: provider(lib, cacheDir, WAITING),
      host,
      base: 'main',
    });
    expect(result.outcomes).toMatchObject([{ action: 'up-to-date' }]);
    expect(host.calls).toEqual([]);
    expect(await tipOf(origin, BRANCH)).toBeUndefined();
  });

  it('closes the pull request and deletes its branch when the version is revoked', async () => {
    const lib = await library(guideOnly);
    const cacheDir = await temp();
    const { app, origin } = await appWithDemo(lib, cacheDir);
    const host = new FakeHost();
    await updatePullRequests({
      cwd: app,
      provider: provider(lib, cacheDir, OFFERED),
      host,
      base: 'main',
    });
    expect(await tipOf(origin, BRANCH)).toBeDefined();

    await writeIndex(lib, {
      revoked: [{ id: 'acme/demo', versions: ['1.1.0'], reason: 'It deletes tests.' }],
    });
    const result = await updatePullRequests({
      cwd: app,
      provider: provider(lib, cacheDir, OFFERED),
      host,
      base: 'main',
    });
    expect(result.outcomes).toMatchObject([{ action: 'closed' }]);
    expect(host.pulls[0]?.state).toBe('closed');
    expect(host.comments[0]).toContain('no newer version is on offer');
    expect(await tipOf(origin, BRANCH)).toBeUndefined();
  });

  it('leaves a branch alone once someone else pushed to it', async () => {
    const lib = await library(guideOnly);
    const cacheDir = await temp();
    const { app, origin } = await appWithDemo(lib, cacheDir);
    const host = new FakeHost();
    const options = { cwd: app, provider: provider(lib, cacheDir, OFFERED), host, base: 'main' };
    await updatePullRequests(options);
    const tip = (await tipOf(origin, BRANCH)) as string;
    await git(['fetch', '--quiet', 'origin', BRANCH], { cwd: app });
    const theirs = await gitText(
      ['commit-tree', `${tip}^{tree}`, '-p', tip, '-m', 'fix: a hand edit'],
      { cwd: app },
    );
    await git(['push', '--quiet', 'origin', `${theirs}:refs/heads/${BRANCH}`], { cwd: app });

    const result = await updatePullRequests(options);
    expect(result.outcomes[0]?.action).toBe('left-alone');
    expect(await tipOf(origin, BRANCH)).toBe(theirs);
  });

  it('does not open again a pull request a person closed for the same version', async () => {
    const lib = await library(guideOnly);
    const cacheDir = await temp();
    const { app } = await appWithDemo(lib, cacheDir);
    const host = new FakeHost();
    const options = { cwd: app, provider: provider(lib, cacheDir, OFFERED), host, base: 'main' };
    await updatePullRequests(options);
    (host.pulls[0] as PullRequest).state = 'closed';
    const result = await updatePullRequests(options);
    expect(result.outcomes[0]?.action).toBe('left-alone');
    expect(result.outcomes[0]?.detail).toContain('closed without merging');
    expect(host.calls).toEqual(['create']);
  });

  it('closes the bot pull request of a harness that is no longer applied', async () => {
    const lib = await library(guideOnly);
    const cacheDir = await temp();
    const { app } = await appWithDemo(lib, cacheDir);
    const host = new FakeHost();
    await host.create('harnessed/update/acme/gone', 'main', {
      title: 'chore(harness): update acme/gone 1.0.0 to 2.0.0',
      body: '<!-- harnessed:update-pr harness=acme/gone to=2.0.0 kind=ready -->\n',
      draft: false,
    });
    await host.create('harnessed/update/acme/mine', 'main', {
      title: 'Not the bot',
      body: 'A person named their branch like this.',
      draft: false,
    });
    const result = await updatePullRequests({
      cwd: app,
      provider: provider(lib, cacheDir, WAITING),
      host,
      base: 'main',
    });
    expect(result.outcomes).toMatchObject([
      { harness: 'acme/demo', action: 'up-to-date' },
      { harness: 'acme/gone', action: 'closed' },
    ]);
    expect(host.pulls.map((p) => p.state)).toEqual(['closed', 'open']);
  });

  it('plans without pushing or calling the host on a dry run', async () => {
    const lib = await library(newScript);
    const cacheDir = await temp();
    const { app, origin } = await appWithDemo(lib, cacheDir);
    const result = await updatePullRequests({
      cwd: app,
      provider: provider(lib, cacheDir, OFFERED),
      dryRun: true,
    });
    expect(result.outcomes).toMatchObject([{ action: 'planned', kind: 'consent' }]);
    expect(result.outcomes[0]?.body).toContain('Waiting for your consent');
    expect(await tipOf(origin, BRANCH)).toBeUndefined();
  });

  it('refuses a HEAD that is not the base branch on the remote', async () => {
    const lib = await library(guideOnly);
    const cacheDir = await temp();
    const { app } = await appWithDemo(lib, cacheDir);
    await writeTree(app, { 'notes.md': 'not pushed\n' });
    await commitAll(app, 'docs: local only');
    await expect(
      updatePullRequests({
        cwd: app,
        provider: provider(lib, cacheDir, OFFERED),
        host: new FakeHost(),
        base: 'main',
      }),
    ).rejects.toThrow(OperationError);
  });
});
