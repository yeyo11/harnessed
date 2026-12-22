/**
 * Renovate-style update pull requests (docs/plan.md, section 15, task E9): for each applied
 * harness with a newer version on offer (after its library's wait), one pull or merge request on a
 * branch of its own, opened or refreshed.
 *
 * The bot never applies executable content. An update whose plan holds no executable item is
 * written on the branch by the operations' own `runOperation`, with an empty consent, so its gate
 * refuses anything executable a second time. Any other update (executable items or scripts, a
 * conflict, a stop) is a notice: a draft whose branch holds one empty commit, and whose body shows
 * the update and says how a person finishes it. So a branch the bot pushes never carries a hook, a
 * workflow, a script or a dependency change for anyone to check out or for CI to run.
 */

import { posix } from 'node:path';
import type { PackageManager } from '../format/types.js';
import { git, gitText } from '../git/git.js';
import { headCommit, repositoryRoot } from '../git/repo.js';
import { readBlob, unifiedDiff } from '../git/tree.js';
import { LockError, parseLock } from '../lock/lock.js';
import { LOCK_FILE, type LockApplication, type LockSource } from '../lock/types.js';
import { decodeText } from '../modes/editors/text.js';
import { runOperation } from '../ops/execute.js';
import type { OperationPlan } from '../ops/plan.js';
import { compareVersions, latestVersion, parseVersion } from '../ops/semver.js';
import { type Adapter, type HarnessProvider, OperationError } from '../ops/types.js';
import {
  BRANCH_PREFIX,
  branchFor,
  commitOf,
  isBotBody,
  markerOf,
  renderBody,
  titleFor,
  type UpdateKind,
  type UpdateReport,
  withCommit,
  withoutCommit,
} from './body.js';
import type { CodeHost, PullRequest } from './host.js';
import { permissionChanges, permissionsOf } from './permissions.js';

export interface UpdatePrOptions {
  /** A directory in the repository; the update is computed from its `HEAD`. */
  cwd: string;
  /**
   * Where harnesses come from. It decides what is on offer: the configured libraries offer a
   * version only after their wait and never a revoked one.
   */
  provider: HarnessProvider;
  /** Required unless `dryRun`. */
  host?: CodeHost;
  /** The branch the pull requests merge into; `HEAD` must be its tip on `remote`. */
  base?: string;
  /** The git remote branches are pushed to, with git's own credentials. Default `origin`. */
  remote?: string;
  /** Only this harness; every applied one when absent. */
  harness?: string;
  /** Plan and render the pull requests, and change nothing: no push, no call to the host. */
  dryRun?: boolean;
  adapters?: readonly Adapter[];
  pm?: PackageManager;
  /** One line per library commit to the harness between two pins, newest first. */
  changelog?: (from: LockSource, to: LockSource) => Promise<string[]>;
  /** When a version was published and offered, for the body. */
  versionInfo?: (
    id: string,
    version: string,
  ) => Promise<{ publishedAt: string; offeredAt: string } | undefined>;
  /** The body's limit; the host's by default. */
  bodyLimit?: number;
  gitTimeoutMs?: number;
}

export type PullAction =
  /** A new pull request. */
  | 'opened'
  /** An open one whose branch or body changed. */
  | 'refreshed'
  /** An open one that already shows this update. */
  | 'unchanged'
  /** Nothing newer is on offer. */
  | 'up-to-date'
  /** An open pull request no update needs any more. */
  | 'closed'
  /** A person pushed to the branch or closed the pull request for this version. */
  | 'left-alone'
  /** `dryRun`: what would be opened or refreshed. */
  | 'planned'
  | 'failed';

export interface PullOutcome {
  harness: string;
  action: PullAction;
  kind?: UpdateKind;
  from?: string;
  to?: string;
  pull?: { number: number; url: string };
  /** Plain English. */
  detail: string;
  title?: string;
  body?: string;
}

export interface UpdatePrResult {
  outcomes: PullOutcome[];
  /** False when any harness failed. */
  ok: boolean;
}

/** What the bot makes of a plan: only a plan with nothing to consent to is written. */
export function classify(plan: OperationPlan): UpdateKind {
  if (!plan.ok) return plan.stops.length > 0 ? 'stopped' : 'conflict';
  if (plan.items.length > 0 || plan.scripts.length > 0) return 'consent';
  return 'ready';
}

async function previewDiff(plan: OperationPlan): Promise<string> {
  const parts: string[] = [];
  for (const change of plan.preview) {
    const diff = await unifiedDiff(change.path, change.before?.content, change.after?.content);
    if (diff !== '') parts.push(diff.replace(/\n$/, ''));
    else if (change.before?.executable !== change.after?.executable) {
      parts.push(
        `mode of ${change.path}: ${change.after?.executable === true ? 'executable' : 'not executable'}`,
      );
    }
  }
  return parts.join('\n');
}

const NOTICE_NOTE =
  'This commit changes nothing. The update waits for a person (see the pull request): the bot\nnever applies executable changes, conflicts or stopped updates.\n';

class Repo {
  constructor(
    readonly root: string,
    readonly head: string,
    readonly remote: string,
    private readonly timeoutMs: number,
  ) {}

  /** The tip of `branch` on the remote, or `undefined` when it does not exist there. */
  async remoteTip(branch: string): Promise<string | undefined> {
    const out = await gitText(['ls-remote', '--heads', '--', this.remote, `refs/heads/${branch}`], {
      cwd: this.root,
      timeoutMs: this.timeoutMs,
    });
    const line = out.split('\n').find((l) => l.endsWith(`\trefs/heads/${branch}`));
    return line?.slice(0, line.indexOf('\t'));
  }

  /** Pushes `commit` to `branch`, only if the branch is still at `expected` ('' = absent). */
  async push(commit: string, branch: string, expected: string | undefined): Promise<void> {
    await git(
      [
        'push',
        '--quiet',
        '--no-verify',
        `--force-with-lease=refs/heads/${branch}:${expected ?? ''}`,
        '--',
        this.remote,
        `${commit}:refs/heads/${branch}`,
      ],
      { cwd: this.root, timeoutMs: this.timeoutMs },
    );
  }

  async deleteBranch(branch: string, expected: string): Promise<void> {
    await git(
      [
        'push',
        '--quiet',
        '--no-verify',
        `--force-with-lease=refs/heads/${branch}:${expected}`,
        '--',
        this.remote,
        `:refs/heads/${branch}`,
      ],
      { cwd: this.root, timeoutMs: this.timeoutMs },
    );
  }

  /** One commit on `HEAD` that changes nothing, carrying a notice's title. */
  async emptyCommit(title: string): Promise<string> {
    return gitText(['commit-tree', `${this.head}^{tree}`, '-p', this.head, '-F', '-'], {
      cwd: this.root,
      input: `${title}\n\n${NOTICE_NOTE}`,
    });
  }

  async dropLocalBranch(branch: string): Promise<void> {
    await git(['branch', '--quiet', '-D', '--', branch], { cwd: this.root }).catch(() => undefined);
  }
}

/** The bot's own open pull request among `pulls`, if any. */
function openBotPull(pulls: readonly PullRequest[]): PullRequest | undefined {
  return pulls.find((p) => p.state === 'open' && isBotBody(p.body));
}

function describe(kind: UpdateKind): string {
  switch (kind) {
    case 'ready':
      return 'the update, ready for review';
    case 'consent':
      return 'a draft: executable changes wait for consent';
    case 'conflict':
      return 'a draft: the update conflicts';
    case 'stopped':
      return 'a draft: the update stopped';
  }
}

function versionsOf(apps: readonly LockApplication[]): string[] {
  return [...new Set(apps.map((a) => a.version))].sort((a, b) => {
    const [x, y] = [parseVersion(a), parseVersion(b)];
    return x === undefined || y === undefined ? (a < b ? -1 : 1) : compareVersions(x, y);
  });
}

function newer(candidate: string | undefined, than: string | undefined): boolean {
  if (candidate === undefined) return false;
  if (than === undefined) return true;
  const [a, b] = [parseVersion(candidate), parseVersion(than)];
  return a !== undefined && b !== undefined && compareVersions(a, b) > 0;
}

/** Opens, refreshes or closes the update pull requests of every applied harness. */
export async function updatePullRequests(options: UpdatePrOptions): Promise<UpdatePrResult> {
  const dryRun = options.dryRun === true;
  const host = options.host;
  if (!dryRun && (host === undefined || options.base === undefined)) {
    throw new OperationError('Update pull requests need a code host and a base branch.');
  }
  const root = await repositoryRoot(options.cwd);
  if (root === undefined) throw new OperationError(`${options.cwd} is not in a git repository.`);
  const head = await headCommit(root);
  if (head === undefined) throw new OperationError('The repository has no commit yet.');
  const repo = new Repo(root, head, options.remote ?? 'origin', options.gitTimeoutMs ?? 120_000);

  if (!dryRun) {
    const base = options.base as string;
    const tip = await repo.remoteTip(base);
    if (tip !== head) {
      throw new OperationError(
        tip === undefined
          ? `The branch ${base} does not exist on ${repo.remote}.`
          : `HEAD (${head.slice(0, 12)}) is not the tip of ${base} on ${repo.remote} (${tip.slice(0, 12)}); check out ${base} as it is there, so the pull requests hold nothing else.`,
      );
    }
  }

  const lockBytes = await readBlob(root, head, LOCK_FILE);
  let applications: LockApplication[] = [];
  if (lockBytes !== undefined) {
    const lockText = decodeText(lockBytes);
    if (lockText === undefined) throw new OperationError(`${LOCK_FILE} is not UTF-8 text.`);
    try {
      applications = parseLock(lockText).applications;
    } catch (error) {
      if (error instanceof LockError) throw new OperationError(error.message);
      throw error;
    }
  }
  const ids = [...new Set(applications.map((a) => a.harness))]
    .filter((id) => options.harness === undefined || id === options.harness)
    .sort();
  if (options.harness !== undefined && ids.length === 0) {
    throw new OperationError(`${options.harness} is not applied here.`);
  }

  const outcomes: PullOutcome[] = [];
  for (const id of ids) {
    try {
      outcomes.push(
        await updateOne(
          id,
          applications.filter((a) => a.harness === id),
          repo,
          options,
        ),
      );
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      outcomes.push({ harness: id, action: 'failed', detail: error.message });
    }
  }

  // A pull request for a harness that is no longer applied is closed; with one harness asked
  // for, the others are left as they are.
  if (!dryRun && options.harness === undefined) {
    const known = new Set(ids.map(branchFor));
    for (const pull of await (host as CodeHost).openPulls(BRANCH_PREFIX)) {
      if (known.has(pull.branch) || !isBotBody(pull.body)) continue;
      const harness = markerOf(pull.body)?.harness ?? pull.branch.slice(BRANCH_PREFIX.length);
      try {
        await closePull(
          repo,
          host as CodeHost,
          pull,
          `${harness} is no longer applied in this repository, so this update is not needed.`,
        );
        outcomes.push({
          harness,
          action: 'closed',
          pull: { number: pull.number, url: pull.url },
          detail: 'no longer applied',
        });
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        outcomes.push({ harness, action: 'failed', detail: error.message });
      }
    }
  }
  return { outcomes, ok: outcomes.every((o) => o.action !== 'failed') };
}

async function closePull(
  repo: Repo,
  host: CodeHost,
  pull: PullRequest,
  comment: string,
): Promise<void> {
  await host.close(pull, comment);
  // The branch goes too, unless someone pushed to it since the bot did.
  const recorded = commitOf(pull.body);
  const tip = await repo.remoteTip(pull.branch);
  if (recorded !== undefined && tip === recorded) await repo.deleteBranch(pull.branch, tip);
}

async function updateOne(
  id: string,
  apps: readonly LockApplication[],
  repo: Repo,
  options: UpdatePrOptions,
): Promise<PullOutcome> {
  const dryRun = options.dryRun === true;
  const host = options.host;
  const branch = branchFor(id);
  const from = versionsOf(apps);
  const applied = latestVersion(from) ?? from[from.length - 1];
  const latest = latestVersion(await options.provider.versions(id));
  const pulls = dryRun || host === undefined ? [] : await host.pullsFor(branch);
  const open = openBotPull(pulls);

  if (!newer(latest, applied)) {
    const detail = `${id} ${from.join(', ')} is applied, and no newer version is on offer.`;
    if (open !== undefined && host !== undefined) {
      await closePull(repo, host, open, `${detail} This update is not needed any more.`);
      return {
        harness: id,
        action: 'closed',
        pull: { number: open.number, url: open.url },
        detail,
      };
    }
    return { harness: id, action: 'up-to-date', detail };
  }
  const to = latest as string;

  // As Renovate does: a person who closed the pull request for this version does not get it again.
  const last = pulls.find((p) => isBotBody(p.body));
  if (last !== undefined && last.state === 'closed' && markerOf(last.body)?.to === to) {
    return {
      harness: id,
      action: 'left-alone',
      from: from.join(', '),
      to,
      pull: { number: last.number, url: last.url },
      detail: `The pull request for ${to} was closed without merging; a newer version opens a new one.`,
    };
  }

  const next = await options.provider.resolve(id, to);
  let kind: UpdateKind | undefined;
  const result = await runOperation(
    { op: 'update', harness: id, to },
    {
      cwd: repo.root,
      provider: options.provider,
      ...(options.adapters === undefined ? {} : { adapters: options.adapters }),
      ...(options.pm === undefined ? {} : { pm: options.pm }),
      dryRun,
      // The bot's consent is empty: it writes only a plan with nothing to consent to, and the
      // operation's own gate checks that again on what it is about to write.
      confirm: async (plan) => {
        kind = classify(plan);
        return kind === 'ready' ? { accepted: new Map(), planHash: plan.planHash } : false;
      },
    },
  );
  const plan = result.plan;
  kind ??= classify(plan);
  if (result.reason === 'nothing-to-do') {
    return {
      harness: id,
      action: 'up-to-date',
      detail: `Updating ${id} to ${to} changes nothing.`,
    };
  }

  let oldPermissions: ReturnType<typeof permissionsOf>;
  try {
    oldPermissions = permissionsOf(
      (await options.provider.load((apps[0] as LockApplication).source)).source,
    );
  } catch {
    oldPermissions = undefined;
  }
  const first = apps[0] as LockApplication;
  // Both only add to the body; a library that cannot say does not stop the pull request.
  const revoked = await options.provider
    .revocation?.(id, first.version, first.source.commit)
    .catch(() => undefined);
  const published = await options.versionInfo?.(id, to).catch(() => undefined);
  const report: UpdateReport = {
    harness: id,
    from,
    to,
    kind,
    applications: apps.map((a) => ({ part: a.part, target: a.target })),
    library: next.pin.library,
    commit: next.pin.commit,
    ...(published === undefined ? {} : { published }),
    ...(revoked === undefined
      ? {}
      : {
          revoked: {
            reason: revoked.reason,
            ...(revoked.advisory === undefined ? {} : { advisory: revoked.advisory }),
          },
        }),
    items: plan.items,
    scripts: plan.scripts,
    conflicts: plan.conflicts,
    stops: plan.stops,
    attention: plan.outcomes
      .filter((o) => o.attention)
      .map((o) => ({ claim: o.claim, detail: o.detail })),
    warnings: plan.warnings,
    permissions: permissionChanges(oldPermissions, permissionsOf(next.source)),
    changelog: (await options.changelog?.(first.source, next.pin).catch(() => [])) ?? [],
    diff: await previewDiff(plan),
    planHash: plan.planHash,
  };
  const title = titleFor(report);
  const body = renderBody(report, options.bodyLimit ?? host?.bodyLimit ?? 60_000);
  const base = { harness: id, kind, from: from.join(', '), to, title };

  if (dryRun || host === undefined) {
    return { ...base, action: 'planned', detail: `would open ${describe(kind)}`, body };
  }

  let commit: string;
  if (kind === 'ready') {
    if (result.committed === undefined) {
      throw new OperationError(
        `The update of ${id} was not written: ${result.reason ?? 'unknown'}.`,
      );
    }
    commit = result.committed.commit;
    // runOperation names a local branch for a person; the bot's branch is on the remote only.
    await repo.dropLocalBranch(result.committed.branch);
  } else {
    commit = await repo.emptyCommit(title);
  }

  const tip = await repo.remoteTip(branch);
  if (open !== undefined) {
    const recorded = commitOf(open.body);
    if (tip !== undefined && tip !== recorded) {
      return {
        ...base,
        action: 'left-alone',
        pull: { number: open.number, url: open.url },
        detail: `Someone pushed to ${branch}, so the bot leaves it alone; close the pull request to let it start again.`,
      };
    }
    const sameBody = withoutCommit(open.body) === body;
    const draft = kind !== 'ready';
    if (sameBody && tip !== undefined && open.title === title && open.draft === draft) {
      return {
        ...base,
        action: 'unchanged',
        pull: { number: open.number, url: open.url },
        detail: `already shows ${describe(kind)}`,
      };
    }
    let pushed = tip;
    if (!sameBody || tip === undefined) {
      await repo.push(commit, branch, tip);
      pushed = commit;
    }
    const updated = await host.update(open, {
      title,
      body: withCommit(body, pushed as string),
      draft,
    });
    return {
      ...base,
      action: 'refreshed',
      pull: { number: updated.number, url: updated.url || open.url },
      detail: describe(kind),
    };
  }

  if (tip !== undefined && tip !== (last === undefined ? undefined : commitOf(last.body))) {
    return {
      ...base,
      action: 'left-alone',
      detail: `A branch ${branch} exists that the bot did not push; delete it to let the bot open the pull request.`,
    };
  }
  await repo.push(commit, branch, tip);
  const created = await host.create(branch, options.base as string, {
    title,
    body: withCommit(body, commit),
    draft: kind !== 'ready',
  });
  return {
    ...base,
    action: 'opened',
    pull: { number: created.number, url: created.url },
    detail: describe(kind),
  };
}

/** The library commits to `to.path` after `from.commit`, read from a repository holding both. */
export function gitChangelog(
  repoFor: (library: string) => string | undefined,
): (from: LockSource, to: LockSource) => Promise<string[]> {
  return async (from, to) => {
    const repo = repoFor(to.library);
    if (repo === undefined) return [];
    const out = await gitText(
      [
        'log',
        '--no-merges',
        '--max-count=200',
        '--format=%h %s',
        `${from.commit}..${to.commit}`,
        '--',
        posix.normalize(to.path),
      ],
      { cwd: repo },
    );
    return out === '' ? [] : out.split('\n');
  };
}
