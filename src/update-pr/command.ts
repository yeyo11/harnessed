/**
 * `harnessed update --pr`: the command line of the update bot. It reads the configured libraries
 * (their wait and revocations decide what is offered), finds the code host from flags and the CI's
 * variables, and reports one line per harness.
 */

import type { Io } from '../cli/main.js';
import { harnessRef, type Parsed, UsageError } from '../cli/options.js';
import { GitError, gitText } from '../git/git.js';
import { repositoryRoot } from '../git/repo.js';
import {
  cacheRepoPath,
  type LibraryProvider,
  librariesProvider,
  type Paths,
  readConfig,
  sameLibrary,
} from '../library/index.js';
import { DEFAULT_ADAPTERS } from '../ops/adapters.js';
import { baseBranch, HostSettingsError, hostSettings, makeHost, tokenFor } from './env.js';
import { type CodeHost, type Fetch, HostError } from './host.js';
import { gitChangelog, type PullOutcome, updatePullRequests } from './run.js';

export interface UpdatePrDeps {
  env: Readonly<Record<string, string | undefined>>;
  fetch: Fetch;
}

const NAME = /^[A-Za-z0-9._/-]+$/;

function refuseOthers(parsed: Parsed): void {
  const others: [boolean, string][] = [
    [parsed.library !== undefined, '--library (it has no index, so no wait and no revocations)'],
    [parsed.offline, "--offline (the bot must see today's versions and revocations)"],
    [parsed.to !== undefined, '--to (the bot takes the latest version on offer)'],
    [parsed.here, '--here'],
    [parsed.adopt, '--adopt'],
    [parsed.yes, '--yes'],
    [parsed.accepted.size > 0, '--accept (the bot never applies executable changes)'],
    [parsed.resolutions.size > 0, '--resolve'],
    [Object.keys(parsed.params).length > 0, '--param'],
  ];
  const used = others.filter(([on]) => on).map(([, what]) => what);
  if (used.length > 0) throw new UsageError(`update --pr does not take ${used.join(', ')}.`);
  for (const [flag, value] of [
    ['--base', parsed.base],
    ['--remote', parsed.remote],
  ] as const) {
    if (value !== undefined && (value.startsWith('-') || !NAME.test(value))) {
      throw new UsageError(`${flag} "${value}" is not a branch or remote name.`);
    }
  }
}

function line(outcome: PullOutcome): string {
  const versions =
    outcome.from !== undefined && outcome.to !== undefined
      ? ` ${outcome.from} → ${outcome.to}`
      : '';
  const pull = outcome.pull === undefined ? '' : ` #${outcome.pull.number} ${outcome.pull.url}`;
  return `${outcome.harness}${versions}: ${outcome.action}${pull} (${outcome.detail})`;
}

async function currentBranch(root: string): Promise<string | undefined> {
  try {
    const name = await gitText(['symbolic-ref', '--quiet', '--short', 'HEAD'], { cwd: root });
    return name === '' ? undefined : name;
  } catch {
    return undefined;
  }
}

export async function updatePrCommand(
  parsed: Parsed,
  io: Io,
  paths: Paths,
  deps: UpdatePrDeps,
): Promise<number> {
  refuseOthers(parsed);
  const first = parsed.positionals[0];
  const ref = first === undefined ? undefined : harnessRef(first, 'update');
  if (ref?.version !== undefined) {
    throw new UsageError(
      'update --pr takes the latest version on offer; name the harness without @version.',
    );
  }
  const root = await repositoryRoot(io.cwd);
  if (root === undefined) throw new UsageError(`${io.cwd} is not in a git repository.`);
  const config = await readConfig(paths.configFile);
  if (config.libraries.length === 0) {
    throw new UsageError(
      'No library is configured. Add one with "harnessed library add <address>".',
    );
  }
  const provider = librariesProvider(config.libraries, {
    cacheDir: paths.cacheDir,
    mode: 'online',
    warn: (text) => io.err(`warning: ${text}\n`),
  });
  const libraryOf = (id: string): LibraryProvider | undefined =>
    provider.libraries.find((l) => id.startsWith(`${l.settings.namespace}/`));

  const remote = parsed.remote ?? 'origin';
  let host: CodeHost | undefined;
  let base: string | undefined;
  if (!parsed.dryRun) {
    let remoteUrl: string | undefined;
    try {
      remoteUrl = await gitText(['remote', 'get-url', '--', remote], { cwd: root });
    } catch {
      throw new UsageError(
        `The repository has no remote "${remote}"; pass the one to push to with --remote.`,
      );
    }
    let settings: ReturnType<typeof hostSettings>;
    try {
      settings = hostSettings(
        {
          ...(parsed.host === undefined ? {} : { host: parsed.host }),
          ...(parsed.repo === undefined ? {} : { repo: parsed.repo }),
          ...(parsed.apiUrl === undefined ? {} : { apiUrl: parsed.apiUrl }),
        },
        deps.env,
        remoteUrl,
      );
    } catch (error) {
      if (error instanceof HostSettingsError) throw new UsageError(error.message);
      throw error;
    }
    const token = tokenFor(settings.kind, deps.env);
    if (token === undefined) {
      throw new UsageError(
        `Set HARNESSED_TOKEN (or ${settings.kind === 'github' ? 'GITHUB_TOKEN' : 'GITLAB_TOKEN'}) to a token that may open pull requests; it is read from the environment only.`,
      );
    }
    host = makeHost(settings, token, deps.fetch);
    base = baseBranch(parsed.base, deps.env, await currentBranch(root));
    if (base === undefined)
      throw new UsageError('Pass the branch the pull requests merge into with --base.');
    try {
      await gitText(['var', 'GIT_COMMITTER_IDENT'], { cwd: root });
    } catch {
      throw new UsageError(
        'git has no identity to commit with; set user.name and user.email, or GIT_AUTHOR_NAME, GIT_AUTHOR_EMAIL, GIT_COMMITTER_NAME and GIT_COMMITTER_EMAIL.',
      );
    }
  }

  let result: Awaited<ReturnType<typeof updatePullRequests>>;
  try {
    result = await updatePullRequests({
      cwd: root,
      provider,
      ...(host === undefined ? {} : { host }),
      ...(base === undefined ? {} : { base }),
      remote,
      ...(ref === undefined ? {} : { harness: ref.id }),
      dryRun: parsed.dryRun,
      adapters: DEFAULT_ADAPTERS,
      ...(parsed.pm === undefined ? {} : { pm: parsed.pm }),
      changelog: gitChangelog((library) => {
        const settings = config.libraries.find((l) => sameLibrary(l.url, library));
        return settings === undefined ? undefined : cacheRepoPath(paths.cacheDir, settings.url);
      }),
      versionInfo: async (id, version) => {
        const info = (await libraryOf(id)?.versionInfos(id))?.find((v) => v.version === version);
        return info === undefined
          ? undefined
          : { publishedAt: info.publishedAt, offeredAt: info.offeredAt };
      },
    });
  } catch (error) {
    // The host refusing a call, or git failing to reach the remote, is reported, not a crash.
    if (!(error instanceof HostError) && !(error instanceof GitError)) throw error;
    io.err(`harnessed: ${error.message}\n`);
    return 1;
  }
  if (result.outcomes.length === 0) io.out('No harness is applied here.\n');
  for (const outcome of result.outcomes) {
    const text = `${line(outcome)}\n`;
    if (outcome.action === 'failed') io.err(text);
    else io.out(text);
    if (outcome.action === 'planned' && outcome.title !== undefined && outcome.body !== undefined) {
      io.out(`\nTitle: ${outcome.title}\n\n${outcome.body}\n\n`);
    }
  }
  return result.ok ? 0 : 1;
}
