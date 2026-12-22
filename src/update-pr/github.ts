/**
 * GitHub's pull requests through its REST API, and GraphQL for the one thing REST cannot do:
 * switching a pull request between draft and ready. Pull requests from forks are never touched.
 */

import {
  type CodeHost,
  call,
  type Fetch,
  HostError,
  isRecord,
  normalizeBody,
  type PullInput,
  type PullRequest,
  type Request,
  text,
} from './host.js';

export interface GithubSettings {
  /** `owner/name`. */
  repo: string;
  /** `https://api.github.com`, or a GitHub Enterprise Server's `https://<host>/api/v3`. */
  apiUrl: string;
  /** Defaults from `apiUrl`: `https://api.github.com/graphql`, or `https://<host>/api/graphql`. */
  graphqlUrl?: string;
  token: string;
  fetch: Fetch;
}

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const PAGES = 10;

export function graphqlUrlFor(apiUrl: string): string {
  const base = apiUrl.replace(/\/+$/, '');
  return base.endsWith('/api/v3') ? `${base.slice(0, -3)}/graphql` : `${base}/graphql`;
}

export function githubHost(settings: GithubSettings): CodeHost {
  if (!REPO.test(settings.repo)) {
    throw new HostError(`"${settings.repo}" is not a GitHub repository, as owner/name.`, 0);
  }
  const api = settings.apiUrl.replace(/\/+$/, '');
  const graphql = settings.graphqlUrl ?? graphqlUrlFor(api);
  const [owner] = settings.repo.split('/') as [string, string];
  const repoUrl = `${api}/repos/${settings.repo}`;
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${settings.token}`,
    'X-GitHub-Api-Version': '2022-11-28',
  };
  const send = (request: Request): Promise<unknown> =>
    call(settings.fetch, headers, request, 'GitHub');

  /** A pull request of this repository, or `undefined` for one from a fork or an odd answer. */
  function pullOf(data: unknown): PullRequest | undefined {
    if (!isRecord(data) || typeof data.number !== 'number' || !isRecord(data.head)) {
      return undefined;
    }
    const headRepo = isRecord(data.head.repo) ? text(data.head.repo.full_name) : '';
    if (headRepo.toLowerCase() !== settings.repo.toLowerCase()) return undefined;
    const merged = typeof data.merged_at === 'string' && data.merged_at !== '';
    const pull: PullRequest = {
      number: data.number,
      url: text(data.html_url),
      state: data.state === 'open' ? 'open' : merged ? 'merged' : 'closed',
      title: text(data.title),
      body: normalizeBody(text(data.body)),
      draft: data.draft === true,
      branch: text(data.head.ref),
    };
    if (typeof data.node_id === 'string') pull.nodeId = data.node_id;
    return pull;
  }

  async function list(query: string): Promise<PullRequest[]> {
    const found: PullRequest[] = [];
    for (let page = 1; page <= PAGES; page++) {
      const data = await send({ method: 'GET', url: `${repoUrl}/pulls?${query}&page=${page}` });
      if (!Array.isArray(data)) break;
      for (const item of data) {
        const pull = pullOf(item);
        if (pull !== undefined) found.push(pull);
      }
      if (data.length < 100) break;
    }
    return found;
  }

  async function setDraft(pull: PullRequest, draft: boolean): Promise<void> {
    if (pull.draft === draft) return;
    if (pull.nodeId === undefined) {
      throw new HostError(
        `GitHub gave no node id for #${pull.number}; cannot change its draft state.`,
        0,
      );
    }
    const mutation = draft
      ? 'mutation($id: ID!) { convertPullRequestToDraft(input: {pullRequestId: $id}) { clientMutationId } }'
      : 'mutation($id: ID!) { markPullRequestReadyForReview(input: {pullRequestId: $id}) { clientMutationId } }';
    const data = await send({
      method: 'POST',
      url: graphql,
      body: { query: mutation, variables: { id: pull.nodeId } },
    });
    if (isRecord(data) && Array.isArray(data.errors) && data.errors.length > 0) {
      const first = data.errors[0];
      const reason = isRecord(first) ? text(first.message) : '';
      throw new HostError(`GitHub: cannot change the draft state of #${pull.number}: ${reason}`, 0);
    }
  }

  return {
    kind: 'github',
    // GitHub refuses a body over 65536 characters; the rest is room for the markers.
    bodyLimit: 60_000,

    pullsFor(branch) {
      const head = encodeURIComponent(`${owner}:${branch}`);
      return list(`head=${head}&state=all&sort=created&direction=desc&per_page=100`);
    },

    async openPulls(prefix) {
      const all = await list('state=open&sort=created&direction=desc&per_page=100');
      return all.filter((pull) => pull.branch.startsWith(prefix));
    },

    async create(branch, base, input: PullInput) {
      const payload = {
        title: input.title,
        head: branch,
        base,
        body: input.body,
        draft: input.draft,
        maintainer_can_modify: false,
      };
      let data: unknown;
      try {
        data = await send({ method: 'POST', url: `${repoUrl}/pulls`, body: payload });
      } catch (error) {
        // Draft pull requests need a plan that has them on private repositories; a notice is
        // still worth opening, and its title and body say it waits.
        if (!(error instanceof HostError) || error.status !== 422 || !input.draft) throw error;
        if (!/draft/i.test(error.message)) throw error;
        data = await send({
          method: 'POST',
          url: `${repoUrl}/pulls`,
          body: { ...payload, draft: false },
        });
      }
      const pull = pullOf(data);
      if (pull === undefined) throw new HostError('GitHub answered an unexpected pull request.', 0);
      return pull;
    },

    async update(pull, input) {
      const data = await send({
        method: 'PATCH',
        url: `${repoUrl}/pulls/${pull.number}`,
        body: { title: input.title, body: input.body },
      });
      const updated = pullOf(data) ?? { ...pull, title: input.title, body: input.body };
      try {
        await setDraft(updated, input.draft);
      } catch (error) {
        // A repository whose plan has no drafts keeps the pull request as it is; its title and
        // body still say whether it waits.
        if (!(error instanceof HostError)) throw error;
        return updated;
      }
      return { ...updated, draft: input.draft };
    },

    async close(pull, comment) {
      await send({
        method: 'POST',
        url: `${repoUrl}/issues/${pull.number}/comments`,
        body: { body: comment },
      });
      await send({
        method: 'PATCH',
        url: `${repoUrl}/pulls/${pull.number}`,
        body: { state: 'closed' },
      });
    },
  };
}
