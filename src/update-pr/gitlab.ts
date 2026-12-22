/**
 * GitLab's merge requests through its REST API (v4). A draft is a title starting with "Draft:",
 * which is how GitLab itself marks one. Merge requests from forks are never touched.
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

export interface GitlabSettings {
  /** The project's numeric id or its path (`group/sub/project`). */
  project: string;
  /** `https://gitlab.com/api/v4`, or a self-managed instance's. */
  apiUrl: string;
  token: string;
  fetch: Fetch;
}

const PROJECT = /^(\d+|[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)+)$/;
const PAGES = 10;
const DRAFT = /^\s*(\[draft\]|\(draft\)|draft:|draft\s+-|wip:)\s*/i;

export function withDraft(title: string, draft: boolean): string {
  const bare = title.replace(DRAFT, '');
  return draft ? `Draft: ${bare}` : bare;
}

export function gitlabHost(settings: GitlabSettings): CodeHost {
  if (!PROJECT.test(settings.project)) {
    throw new HostError(
      `"${settings.project}" is not a GitLab project: give its id or its path, as group/project.`,
      0,
    );
  }
  const api = settings.apiUrl.replace(/\/+$/, '');
  const projectUrl = `${api}/projects/${encodeURIComponent(settings.project)}`;
  const headers = { 'PRIVATE-TOKEN': settings.token };
  const send = (request: Request): Promise<unknown> =>
    call(settings.fetch, headers, request, 'GitLab');

  function pullOf(data: unknown): PullRequest | undefined {
    if (!isRecord(data) || typeof data.iid !== 'number') return undefined;
    // A fork's merge request comes from another project.
    if (
      data.source_project_id !== undefined &&
      data.target_project_id !== undefined &&
      data.source_project_id !== data.target_project_id
    ) {
      return undefined;
    }
    const state = text(data.state);
    const title = text(data.title);
    return {
      number: data.iid,
      url: text(data.web_url),
      state: state === 'opened' ? 'open' : state === 'merged' ? 'merged' : 'closed',
      title: withDraft(title, false),
      body: normalizeBody(text(data.description)),
      draft: data.draft === true || data.work_in_progress === true || DRAFT.test(title),
      branch: text(data.source_branch),
    };
  }

  async function list(query: string): Promise<PullRequest[]> {
    const found: PullRequest[] = [];
    for (let page = 1; page <= PAGES; page++) {
      const data = await send({
        method: 'GET',
        url: `${projectUrl}/merge_requests?${query}&per_page=100&page=${page}`,
      });
      if (!Array.isArray(data)) break;
      for (const item of data) {
        const pull = pullOf(item);
        if (pull !== undefined) found.push(pull);
      }
      if (data.length < 100) break;
    }
    return found;
  }

  function single(data: unknown): PullRequest {
    const pull = pullOf(data);
    if (pull === undefined) throw new HostError('GitLab answered an unexpected merge request.', 0);
    return pull;
  }

  return {
    kind: 'gitlab',
    bodyLimit: 200_000,

    pullsFor(branch) {
      return list(
        `source_branch=${encodeURIComponent(branch)}&state=all&order_by=created_at&sort=desc`,
      );
    },

    async openPulls(prefix) {
      const all = await list('state=opened&order_by=created_at&sort=desc');
      return all.filter((pull) => pull.branch.startsWith(prefix));
    },

    async create(branch, base, input: PullInput) {
      return single(
        await send({
          method: 'POST',
          url: `${projectUrl}/merge_requests`,
          body: {
            source_branch: branch,
            target_branch: base,
            title: withDraft(input.title, input.draft),
            description: input.body,
            remove_source_branch: true,
          },
        }),
      );
    },

    async update(pull, input) {
      return single(
        await send({
          method: 'PUT',
          url: `${projectUrl}/merge_requests/${pull.number}`,
          body: { title: withDraft(input.title, input.draft), description: input.body },
        }),
      );
    },

    async close(pull, comment) {
      await send({
        method: 'POST',
        url: `${projectUrl}/merge_requests/${pull.number}/notes`,
        body: { body: comment },
      });
      await send({
        method: 'PUT',
        url: `${projectUrl}/merge_requests/${pull.number}`,
        body: { state_event: 'close' },
      });
    },
  };
}
