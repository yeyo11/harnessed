/**
 * The code host seen by the update bot: pull requests (GitHub) and merge requests (GitLab) as one
 * shape, through each host's REST API. Branches are pushed with git, never through the API, so the
 * token here only reads and writes pull requests.
 */

/** The part of `fetch` the hosts use; the global `fetch` is one, and tests give their own. */
export type Fetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{ status: number; ok: boolean; text(): Promise<string> }>;

export type PullState = 'open' | 'closed' | 'merged';

export interface PullRequest {
  /** GitHub's number, GitLab's `iid`: what people write as #12 or !12. */
  number: number;
  url: string;
  state: PullState;
  title: string;
  body: string;
  draft: boolean;
  /** The branch it merges from. */
  branch: string;
  /** GitHub's node id, needed to switch the draft state (only GraphQL can). */
  nodeId?: string;
}

export interface PullInput {
  title: string;
  body: string;
  draft: boolean;
}

export interface CodeHost {
  readonly kind: 'github' | 'gitlab';
  /** The most a description holds; longer ones are refused by the host. */
  readonly bodyLimit: number;
  /** Pull requests from `branch` of this repository (not a fork), newest first, in any state. */
  pullsFor(branch: string): Promise<PullRequest[]>;
  /** Open pull requests of this repository whose branch starts with `prefix`. */
  openPulls(prefix: string): Promise<PullRequest[]>;
  create(branch: string, base: string, input: PullInput): Promise<PullRequest>;
  update(pull: PullRequest, input: PullInput): Promise<PullRequest>;
  /** Comments, then closes. */
  close(pull: PullRequest, comment: string): Promise<void>;
}

/** A refusal of the host's API, with its status and message; never the request's headers. */
export class HostError extends Error {
  override readonly name = 'HostError';
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

const TIMEOUT_MS = 30_000;

export interface Request {
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  url: string;
  body?: unknown;
}

/** The host's own explanation of a refusal, when its answer carries one. */
function reasonOf(text: string): string {
  try {
    const data: unknown = JSON.parse(text);
    if (typeof data === 'object' && data !== null) {
      const record = data as Record<string, unknown>;
      const parts: string[] = [];
      for (const key of ['message', 'error', 'error_description']) {
        const value = record[key];
        if (typeof value === 'string') parts.push(value);
        else if (Array.isArray(value)) parts.push(value.map(String).join('; '));
      }
      if (Array.isArray(record.errors)) {
        for (const error of record.errors) {
          if (typeof error === 'string') parts.push(error);
          else if (typeof error === 'object' && error !== null && 'message' in error) {
            parts.push(String((error as { message: unknown }).message));
          }
        }
      }
      if (parts.length > 0) return parts.join('; ').slice(0, 300);
    }
  } catch {
    // Not JSON: the start of the text says enough.
  }
  return text.trim().slice(0, 300);
}

/** Sends one JSON request and returns the parsed answer; throws {@link HostError} when refused. */
export async function call(
  fetch: Fetch,
  headers: Record<string, string>,
  request: Request,
  label: string,
): Promise<unknown> {
  const init: Parameters<Fetch>[1] = {
    method: request.method,
    headers: {
      ...headers,
      'User-Agent': 'harnessed',
      ...(request.body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  };
  if (request.body !== undefined) init.body = JSON.stringify(request.body);
  let response: Awaited<ReturnType<Fetch>>;
  try {
    response = await fetch(request.url, init);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new HostError(`${label}: ${request.method} ${request.url} failed: ${reason}`, 0);
  }
  const text = await response.text();
  if (!response.ok) {
    throw new HostError(
      `${label}: ${request.method} ${request.url} was refused (${response.status}): ${reasonOf(text)}`,
      response.status,
    );
  }
  if (text.trim() === '') return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw new HostError(`${label}: ${request.method} ${request.url} did not answer JSON.`, 0);
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** Hosts store descriptions as they were last edited; a browser sends CRLF line ends. */
export function normalizeBody(body: string): string {
  return body.replace(/\r\n/g, '\n');
}
