/**
 * Which code host, repository, base branch and token the bot uses: flags first, then the variables
 * GitHub Actions and GitLab CI set, then the remote's address for github.com and gitlab.com. The
 * token is only ever read from the environment, never from a flag a process list would show.
 */

import { githubHost } from './github.js';
import { gitlabHost } from './gitlab.js';
import type { CodeHost, Fetch } from './host.js';

export type HostKind = 'github' | 'gitlab';

export interface HostSettings {
  kind: HostKind;
  /** GitHub `owner/name`; GitLab the project's id or path. */
  repo: string;
  apiUrl: string;
  graphqlUrl?: string;
}

export interface HostFlags {
  host?: string;
  repo?: string;
  apiUrl?: string;
}

export class HostSettingsError extends Error {
  override readonly name = 'HostSettingsError';
}

type Env = Readonly<Record<string, string | undefined>>;

/** `owner/name` and the host of a remote address on github.com or gitlab.com. */
export function fromRemoteUrl(url: string): { kind: HostKind; repo: string } | undefined {
  const match =
    /^(?:https:\/\/(?:[^@/]+@)?|ssh:\/\/(?:[^@/]+@)?|[^@/:]+@)(github\.com|gitlab\.com)[:/](.+?)(?:\.git)?\/?$/i.exec(
      url.trim(),
    );
  if (match === null) return undefined;
  const [, host, path] = match as unknown as [string, string, string];
  return { kind: host.toLowerCase() === 'github.com' ? 'github' : 'gitlab', repo: path };
}

export function hostSettings(flags: HostFlags, env: Env, remoteUrl?: string): HostSettings {
  if (flags.host !== undefined && flags.host !== 'github' && flags.host !== 'gitlab') {
    throw new HostSettingsError('--host must be github or gitlab.');
  }
  const remote = remoteUrl === undefined ? undefined : fromRemoteUrl(remoteUrl);
  const kind: HostKind | undefined =
    (flags.host as HostKind | undefined) ??
    (env.GITHUB_ACTIONS === 'true' ? 'github' : env.GITLAB_CI === 'true' ? 'gitlab' : remote?.kind);
  if (kind === undefined) {
    throw new HostSettingsError(
      'Cannot tell the code host: pass --host github or --host gitlab, with --repo and --api-url for a server of your own.',
    );
  }
  const sameHost = remote?.kind === kind ? remote : undefined;
  if (kind === 'github') {
    const repo = flags.repo ?? env.GITHUB_REPOSITORY ?? sameHost?.repo;
    if (repo === undefined)
      throw new HostSettingsError('Pass the repository with --repo owner/name.');
    const apiUrl = flags.apiUrl ?? env.GITHUB_API_URL ?? 'https://api.github.com';
    const settings: HostSettings = { kind, repo, apiUrl };
    if (flags.apiUrl === undefined && env.GITHUB_GRAPHQL_URL !== undefined) {
      settings.graphqlUrl = env.GITHUB_GRAPHQL_URL;
    }
    return settings;
  }
  const repo = flags.repo ?? env.CI_PROJECT_ID ?? env.CI_PROJECT_PATH ?? sameHost?.repo;
  if (repo === undefined)
    throw new HostSettingsError('Pass the project with --repo group/project.');
  const apiUrl = flags.apiUrl ?? env.CI_API_V4_URL ?? 'https://gitlab.com/api/v4';
  return { kind, repo, apiUrl };
}

/** `HARNESSED_TOKEN`, else the host's usual variable. */
export function tokenFor(kind: HostKind, env: Env): string | undefined {
  const token =
    env.HARNESSED_TOKEN ?? (kind === 'github' ? env.GITHUB_TOKEN : (env.GITLAB_TOKEN ?? undefined));
  return token === undefined || token.trim() === '' ? undefined : token.trim();
}

/** The base branch: the flag, then the CI's branch, then the checked-out one. */
export function baseBranch(
  flag: string | undefined,
  env: Env,
  current: string | undefined,
): string | undefined {
  if (flag !== undefined) return flag;
  if (env.GITHUB_ACTIONS === 'true' && env.GITHUB_REF?.startsWith('refs/heads/') === true) {
    return env.GITHUB_REF.slice('refs/heads/'.length);
  }
  if (
    env.GITLAB_CI === 'true' &&
    env.CI_COMMIT_BRANCH !== undefined &&
    env.CI_COMMIT_BRANCH !== ''
  ) {
    return env.CI_COMMIT_BRANCH;
  }
  return current;
}

export function makeHost(settings: HostSettings, token: string, fetch: Fetch): CodeHost {
  return settings.kind === 'github'
    ? githubHost({
        repo: settings.repo,
        apiUrl: settings.apiUrl,
        ...(settings.graphqlUrl === undefined ? {} : { graphqlUrl: settings.graphqlUrl }),
        token,
        fetch,
      })
    : gitlabHost({ project: settings.repo, apiUrl: settings.apiUrl, token, fetch });
}
