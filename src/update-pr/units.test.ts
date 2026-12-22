import { describe, expect, it } from 'vitest';
import type { PermissionsManifest } from '../format/types.js';
import {
  code,
  commitOf,
  conflictHunks,
  fence,
  markerOf,
  renderBody,
  type UpdateReport,
  withCommit,
  withoutCommit,
} from './body.js';
import { baseBranch, fromRemoteUrl, hostSettings, tokenFor } from './env.js';
import { githubHost, graphqlUrlFor } from './github.js';
import { gitlabHost, withDraft } from './gitlab.js';
import { type Fetch, HostError } from './host.js';
import { permissionChanges } from './permissions.js';

function report(extra: Partial<UpdateReport> = {}): UpdateReport {
  return {
    harness: 'acme/demo',
    from: ['1.0.0'],
    to: '1.1.0',
    kind: 'ready',
    applications: [{ part: 'root', target: '.' }],
    library: 'https://example.test/lib',
    commit: 'a'.repeat(40),
    items: [],
    scripts: [],
    conflicts: [],
    stops: [],
    attention: [],
    warnings: [],
    permissions: [],
    changelog: [],
    diff: '--- a/docs/guide.md\n+++ b/docs/guide.md\n@@ -1 +1 @@\n-old\n+new',
    planHash: `sha256:${'b'.repeat(64)}`,
    ...extra,
  };
}

describe('the body', () => {
  it('keeps foreign text inside fences it cannot close', () => {
    const block = fence('```\n@everyone #1\n````');
    expect(block.startsWith('`````\n')).toBe(true);
    expect(block.endsWith('\n`````')).toBe(true);
  });

  it('writes out invisible characters and keeps lines from reading as quick actions', () => {
    const block = fence(`/merge\n  /approve\nsafe${String.fromCodePoint(0x202e)}txt.sh`);
    expect(block).toContain('\n /merge\n');
    expect(block).toContain('safe<U+202E>txt.sh');
    expect(code('a`b\nc')).toBe('``a`b c``');
    expect(code('`x')).toBe('`` `x ``');
  });

  it('names the conflicted hunks with their lines', () => {
    const merged = 'a\nb\n<<<<<<< ours\nmine\n=======\ntheirs\n>>>>>>> theirs\nc\nd\ne\n';
    const [hunk] = conflictHunks(merged);
    expect(hunk).toMatchObject({ start: 3, end: 7 });
    expect(hunk?.text.split('\n')).toEqual([
      'a',
      'b',
      '<<<<<<< ours',
      'mine',
      '=======',
      'theirs',
      '>>>>>>> theirs',
      'c',
      'd',
    ]);
  });

  it('says what waits for consent and how to finish it', () => {
    const body = renderBody(
      report({
        kind: 'consent',
        items: [
          {
            id: 'package-script:package.json#/scripts/lint',
            kind: 'package-script',
            harness: 'acme/demo',
            content: '"biome check --write ."',
            hash: `sha256:${'c'.repeat(64)}`,
            needsConsent: true,
          },
        ],
        permissions: [{ category: 'network', key: 'example.test', change: 'added', after: 'x' }],
        changelog: ['abc1234 feat: format on lint'],
      }),
      60_000,
    );
    expect(body).toContain('Waiting for your consent');
    expect(body).toContain('`harnessed update acme/demo --to 1.1.0`');
    expect(body).toContain(`\`sha256:${'c'.repeat(64)}\``);
    expect(body).toContain('+ network example.test: "x"');
    expect(body).toContain('abc1234 feat: format on lint');
    expect(markerOf(body)).toEqual({
      harness: 'acme/demo',
      to: '1.1.0',
      kind: 'consent',
      plan: `sha256:${'b'.repeat(64)}`,
    });
  });

  it('cuts the diff first to stay under the host limit', () => {
    const diff = `--- a/big\n+++ b/big\n@@ -0,0 +1,5000 @@\n${'+line\n'.repeat(5000)}`;
    const body = renderBody(report({ diff }), 6_000);
    expect(body.length).toBeLessThanOrEqual(6_000);
    expect(body).toContain('the diff is cut here');
    expect(body).toContain('Opened by `harnessed update --pr`');
  });

  it('records and strips the pushed commit', () => {
    const body = renderBody(report(), 60_000);
    const sha = 'd'.repeat(40);
    const stored = withCommit(body, sha);
    expect(commitOf(stored)).toBe(sha);
    expect(withoutCommit(stored)).toBe(body);
    expect(commitOf(body)).toBeUndefined();
  });
});

describe('permission changes', () => {
  it('lists entries added, removed and changed, dependencies by name', () => {
    const before: PermissionsManifest = {
      scripts: [{ id: 'fmt', command: ['pnpm', 'exec', 'biome', 'format'], when: 'apply' }],
      dependencies: { npm: ['@biomejs/biome@2.3.4', 'vitest@3.2.1'] },
      network: ['registry.npmjs.org'],
    };
    const after: PermissionsManifest = {
      scripts: [
        { id: 'fmt', command: ['pnpm', 'exec', 'biome', 'format', '--write'], when: 'apply' },
      ],
      dependencies: { npm: ['@biomejs/biome@2.4.0'] },
      network: ['registry.npmjs.org'],
      allow: ['Bash(pnpm test)'],
    };
    expect(
      permissionChanges(before, after).map((c) => `${c.change} ${c.category} ${c.key}`),
    ).toEqual([
      'changed scripts fmt',
      'added allow Bash(pnpm test)',
      'changed dependencies npm @biomejs/biome',
      'removed dependencies npm vitest',
    ]);
    expect(permissionChanges(before, before)).toEqual([]);
  });
});

describe('the host settings', () => {
  it('reads github.com and gitlab.com remotes, credentials stripped', () => {
    expect(fromRemoteUrl('git@github.com:acme/app.git')).toEqual({
      kind: 'github',
      repo: 'acme/app',
    });
    expect(fromRemoteUrl('https://x-access-token:t@github.com/acme/app')).toEqual({
      kind: 'github',
      repo: 'acme/app',
    });
    expect(fromRemoteUrl('https://gitlab-ci-token:t@gitlab.com/g/sub/app.git')).toEqual({
      kind: 'gitlab',
      repo: 'g/sub/app',
    });
    expect(fromRemoteUrl('https://git.example.com/acme/app')).toBeUndefined();
  });

  it('takes the CI variables, and flags over them', () => {
    const actions = {
      GITHUB_ACTIONS: 'true',
      GITHUB_REPOSITORY: 'acme/app',
      GITHUB_API_URL: 'https://ghe.example.com/api/v3',
      GITHUB_GRAPHQL_URL: 'https://ghe.example.com/api/graphql',
      GITHUB_REF: 'refs/heads/main',
    };
    expect(hostSettings({}, actions)).toEqual({
      kind: 'github',
      repo: 'acme/app',
      apiUrl: 'https://ghe.example.com/api/v3',
      graphqlUrl: 'https://ghe.example.com/api/graphql',
    });
    expect(baseBranch(undefined, actions, 'other')).toBe('main');
    expect(baseBranch('dev', actions, 'other')).toBe('dev');
    const gitlab = {
      GITLAB_CI: 'true',
      CI_PROJECT_ID: '42',
      CI_API_V4_URL: 'https://gitlab.example.com/api/v4',
      CI_COMMIT_BRANCH: 'main',
    };
    expect(hostSettings({}, gitlab)).toEqual({
      kind: 'gitlab',
      repo: '42',
      apiUrl: 'https://gitlab.example.com/api/v4',
    });
    expect(baseBranch(undefined, gitlab, undefined)).toBe('main');
    expect(hostSettings({ repo: 'acme/other' }, {}, 'git@github.com:acme/app.git')).toMatchObject({
      kind: 'github',
      repo: 'acme/other',
      apiUrl: 'https://api.github.com',
    });
    expect(() => hostSettings({}, {}, 'https://git.example.com/a/b')).toThrow(/--host/);
    expect(() => hostSettings({ host: 'bitbucket' }, {})).toThrow(/github or gitlab/);
  });

  it('reads the token from the environment only', () => {
    expect(tokenFor('github', { GITHUB_TOKEN: 'g', HARNESSED_TOKEN: 'h' })).toBe('h');
    expect(tokenFor('github', { GITHUB_TOKEN: 'g' })).toBe('g');
    expect(tokenFor('gitlab', { GITHUB_TOKEN: 'g' })).toBeUndefined();
    expect(tokenFor('gitlab', { GITLAB_TOKEN: ' l ' })).toBe('l');
  });

  it('finds the GraphQL endpoint of github.com and of GitHub Enterprise', () => {
    expect(graphqlUrlFor('https://api.github.com')).toBe('https://api.github.com/graphql');
    expect(graphqlUrlFor('https://ghe.example.com/api/v3/')).toBe(
      'https://ghe.example.com/api/graphql',
    );
  });
});

interface Sent {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

/** A fetch answering from `routes` (method and URL prefix), recording every request. */
function fakeFetch(routes: [string, (sent: Sent) => [number, unknown]][]): {
  fetch: Fetch;
  sent: Sent[];
} {
  const sent: Sent[] = [];
  const fetch: Fetch = async (url, init) => {
    const request: Sent = {
      method: init.method,
      url,
      headers: init.headers,
      body: init.body === undefined ? undefined : JSON.parse(init.body),
    };
    sent.push(request);
    const route = routes.find(([key]) => `${init.method} ${url}`.startsWith(key));
    const [status, data] =
      route === undefined ? [404, { message: 'Not Found' }] : route[1](request);
    return { status, ok: status < 300, text: async () => JSON.stringify(data) };
  };
  return { fetch, sent };
}

const ghPull = (extra: Record<string, unknown> = {}) => ({
  number: 7,
  node_id: 'PR_7',
  html_url: 'https://github.com/acme/app/pull/7',
  state: 'open',
  title: 't',
  body: 'b\r\nc',
  draft: false,
  merged_at: null,
  head: { ref: 'harnessed/update/acme/demo', repo: { full_name: 'acme/app' } },
  ...extra,
});

describe('GitHub', () => {
  const api = 'https://api.github.com';

  it('lists the repository pull requests of a branch, never a fork', async () => {
    const { fetch, sent } = fakeFetch([
      [
        `GET ${api}/repos/acme/app/pulls?head=`,
        () => [
          200,
          [
            ghPull(),
            ghPull({ number: 8, state: 'closed', merged_at: '2026-06-01T00:00:00Z' }),
            ghPull({
              number: 9,
              head: { ref: 'harnessed/update/acme/demo', repo: { full_name: 'evil/app' } },
            }),
          ],
        ],
      ],
    ]);
    const host = githubHost({ repo: 'acme/app', apiUrl: api, token: 'secret', fetch });
    const pulls = await host.pullsFor('harnessed/update/acme/demo');
    expect(pulls.map((p) => [p.number, p.state])).toEqual([
      [7, 'open'],
      [8, 'merged'],
    ]);
    expect(pulls[0]?.body).toBe('b\nc');
    expect(sent[0]?.url).toContain('head=acme%3Aharnessed%2Fupdate%2Facme%2Fdemo');
    expect(sent[0]?.headers.Authorization).toBe('Bearer secret');
  });

  it('opens a draft, and opens it plain when the plan has no drafts', async () => {
    let first = true;
    const { fetch, sent } = fakeFetch([
      [
        `POST ${api}/repos/acme/app/pulls`,
        () => {
          if (first) {
            first = false;
            return [
              422,
              {
                message: 'Validation Failed',
                errors: [{ message: 'Draft pull requests are not supported in this repository.' }],
              },
            ];
          }
          return [201, ghPull({ draft: false })];
        },
      ],
    ]);
    const host = githubHost({ repo: 'acme/app', apiUrl: api, token: 'secret', fetch });
    const pull = await host.create('harnessed/update/acme/demo', 'main', {
      title: 't',
      body: 'b',
      draft: true,
    });
    expect(pull.number).toBe(7);
    expect(sent.map((s) => (s.body as { draft: boolean }).draft)).toEqual([true, false]);
    expect(sent[0]?.body).toMatchObject({
      head: 'harnessed/update/acme/demo',
      base: 'main',
      maintainer_can_modify: false,
    });
  });

  it('switches the draft state through GraphQL, and closes with a comment', async () => {
    const { fetch, sent } = fakeFetch([
      [`PATCH ${api}/repos/acme/app/pulls/7`, () => [200, ghPull()]],
      [`POST ${api}/graphql`, () => [200, { data: {} }]],
      [`POST ${api}/repos/acme/app/issues/7/comments`, () => [201, {}]],
    ]);
    const host = githubHost({ repo: 'acme/app', apiUrl: api, token: 'secret', fetch });
    const pull = await host.update(
      {
        ...(await Promise.resolve({
          number: 7,
          url: '',
          state: 'open',
          title: 't',
          body: 'b',
          draft: false,
          branch: 'x',
          nodeId: 'PR_7',
        })),
      },
      { title: 'n', body: 'm', draft: true },
    );
    expect(pull.draft).toBe(true);
    const graphql = sent.find((s) => s.url.endsWith('/graphql'));
    expect(JSON.stringify(graphql?.body)).toContain('convertPullRequestToDraft');
    await host.close(pull, 'not needed');
    expect(sent.slice(-2).map((s) => `${s.method} ${s.url}`)).toEqual([
      `POST ${api}/repos/acme/app/issues/7/comments`,
      `PATCH ${api}/repos/acme/app/pulls/7`,
    ]);
    expect(sent.at(-1)?.body).toEqual({ state: 'closed' });
  });

  it('reports a refusal with the host message and never the token', async () => {
    const { fetch } = fakeFetch([]);
    const host = githubHost({ repo: 'acme/app', apiUrl: api, token: 'secret-token', fetch });
    const error = await host.openPulls('harnessed/').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HostError);
    expect((error as HostError).status).toBe(404);
    expect((error as HostError).message).toContain('Not Found');
    expect((error as HostError).message).not.toContain('secret-token');
  });
});

describe('GitLab', () => {
  const api = 'https://gitlab.example.com/api/v4';
  const mr = (extra: Record<string, unknown> = {}) => ({
    iid: 3,
    web_url: 'https://gitlab.example.com/g/app/-/merge_requests/3',
    state: 'opened',
    title: 'Draft: chore(harness): update',
    description: 'd',
    draft: true,
    source_branch: 'harnessed/update/acme/demo',
    source_project_id: 1,
    target_project_id: 1,
    ...extra,
  });

  it('marks drafts in the title, as GitLab does', async () => {
    expect(withDraft('chore: x', true)).toBe('Draft: chore: x');
    expect(withDraft('Draft: chore: x', false)).toBe('chore: x');
    expect(withDraft('[Draft] chore: x', true)).toBe('Draft: chore: x');
    const { fetch, sent } = fakeFetch([
      [`POST ${api}/projects/g%2Fapp/merge_requests`, () => [201, mr()]],
      [
        `PUT ${api}/projects/g%2Fapp/merge_requests/3`,
        () => [200, mr({ title: 'chore(harness): update', draft: false })],
      ],
      [`POST ${api}/projects/g%2Fapp/merge_requests/3/notes`, () => [201, {}]],
    ]);
    const host = gitlabHost({ project: 'g/app', apiUrl: api, token: 'secret', fetch });
    const created = await host.create('harnessed/update/acme/demo', 'main', {
      title: 'chore(harness): update',
      body: 'd',
      draft: true,
    });
    expect(created).toMatchObject({
      number: 3,
      draft: true,
      title: 'chore(harness): update',
      state: 'open',
    });
    expect(sent[0]?.body).toMatchObject({
      source_branch: 'harnessed/update/acme/demo',
      target_branch: 'main',
      title: 'Draft: chore(harness): update',
      remove_source_branch: true,
    });
    expect(sent[0]?.headers['PRIVATE-TOKEN']).toBe('secret');
    const updated = await host.update(created, {
      title: 'chore(harness): update',
      body: 'e',
      draft: false,
    });
    expect(updated.draft).toBe(false);
    expect(sent[1]?.body).toEqual({ title: 'chore(harness): update', description: 'e' });
    await host.close(updated, 'bye');
    expect(sent.at(-1)?.body).toEqual({ state_event: 'close' });
  });

  it('leaves merge requests from forks out', async () => {
    const { fetch } = fakeFetch([
      [
        `GET ${api}/projects/42/merge_requests?state=opened`,
        () => [
          200,
          [mr(), mr({ iid: 4, source_project_id: 9 }), mr({ iid: 5, source_branch: 'feature' })],
        ],
      ],
    ]);
    const host = gitlabHost({ project: '42', apiUrl: api, token: 'secret', fetch });
    expect((await host.openPulls('harnessed/update/')).map((p) => p.number)).toEqual([3]);
  });
});
