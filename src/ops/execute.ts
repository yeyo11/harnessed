/**
 * Running an operation (docs/plan.md, section 4.1): plan it in a temporary worktree at `HEAD` (or
 * in the person's directory with `--here`), show it, take the consent, write, run the consented
 * scripts, and make one commit on a new branch. Nothing reaches the person's checkout unless they
 * asked for `--here`, and a plan that cannot be written writes nothing, the lock included.
 */

import { join } from 'node:path';
import {
  addWorktree,
  type Committed,
  commitWorktree,
  freeBranchName,
  headCommit,
  removeWorktree,
  repositoryRoot,
  type Worktree,
} from '../git/repo.js';
import { writeChanges } from './files.js';
import type { ExecutableItem } from './items.js';
import {
  type OperationPlan,
  type OperationRequest,
  type PlanOptions,
  planOperation,
} from './plan.js';
import { type Exec, type ExecResult, OperationError } from './types.js';

export interface Consent {
  /** The hash of the plan the person saw; a plan that changed since is refused. */
  planHash?: string;
  /** Accepted executable items: id to the sha256 that was shown. */
  accepted: ReadonlyMap<string, string>;
}

export interface RunOptions extends Omit<PlanOptions, 'dir'> {
  /** A directory inside the repository, or the directory to write into with `here`. */
  cwd: string;
  /** Write into `cwd` itself instead of a new branch. */
  here?: boolean;
  dryRun?: boolean;
  /**
   * Called with the plan before anything is written; returns the consent, or `false` to stop.
   * Without it, `consent` is used as it is.
   */
  confirm?: (plan: OperationPlan) => Promise<Consent | false>;
  consent?: Consent;
  /** Runs the consented scripts; required when the plan has any. */
  exec?: Exec;
  scriptTimeoutMs?: number;
}

export type NotWritten = 'dry-run' | 'not-ok' | 'declined' | 'nothing-to-do';

export interface ScriptRun {
  id: string;
  harness: string;
  command: string[];
  result: ExecResult;
}

export interface OperationResult {
  plan: OperationPlan;
  written: boolean;
  /** Why nothing was written, when it was not. */
  reason?: NotWritten;
  /** The branch, commit and diff stat, unless `here`. */
  committed?: Committed;
  scripts: ScriptRun[];
}

export class ConsentError extends OperationError {
  constructor(readonly refused: readonly ExecutableItem[]) {
    super(
      `These executable items were not accepted, so nothing was written:\n${refused
        .map((item) => `  ${item.id} ${item.hash}`)
        .join('\n')}`,
    );
  }
}

/** The items whose exact hash the consent does not accept. */
export function refusedItems(plan: OperationPlan, consent: Consent): ExecutableItem[] {
  return plan.items.filter(
    (item) => item.needsConsent && consent.accepted.get(item.id) !== item.hash,
  );
}

async function runScripts(
  plan: OperationPlan,
  dir: string,
  options: RunOptions,
): Promise<ScriptRun[]> {
  const runs: ScriptRun[] = [];
  if (plan.scripts.length === 0) return runs;
  if (options.exec === undefined) {
    throw new OperationError('This plan runs scripts, and no way to run commands was given.');
  }
  for (const script of plan.scripts) {
    const result = await options.exec({
      argv: script.command,
      cwd: script.cwd === '.' ? dir : join(dir, script.cwd),
      timeoutMs: options.scriptTimeoutMs ?? 10 * 60_000,
    });
    runs.push({ id: script.id, harness: script.harness, command: script.command, result });
    if (result.code !== 0) {
      const why = result.timedOut ? 'timed out' : `exited with ${result.code ?? result.signal}`;
      const tail = (result.stderr || result.stdout).trim().split('\n').slice(-10).join('\n');
      throw new OperationError(`${script.id} (${script.command.join(' ')}) ${why}:\n${tail}`);
    }
  }
  return runs;
}

/** The commit message: the subject, then what the person should know was kept. */
export function commitMessage(plan: OperationPlan): string {
  const lines = [`chore(harness): ${plan.subject}`];
  const kept = plan.outcomes.filter((o) => o.attention);
  if (kept.length > 0) {
    lines.push('', 'Kept or left for you:');
    for (const outcome of kept) lines.push(`- ${outcome.path}: ${outcome.detail}`);
  }
  if (plan.warnings.length > 0) {
    lines.push('', 'Warnings:');
    for (const warning of plan.warnings) lines.push(`- ${warning}`);
  }
  return `${lines.join('\n')}\n`;
}

/** Plans and, when confirmed and consented, writes one operation. */
export async function runOperation(
  request: OperationRequest,
  options: RunOptions,
): Promise<OperationResult> {
  let worktree: Worktree | undefined;
  let dir = options.cwd;
  if (options.here !== true) {
    const root = await repositoryRoot(options.cwd);
    if (root === undefined) {
      throw new OperationError(
        `${options.cwd} is not in a git repository; use --here to write into it directly.`,
      );
    }
    const head = await headCommit(root);
    if (head === undefined) {
      throw new OperationError(
        'The repository has no commit yet; make a first commit, or use --here.',
      );
    }
    worktree = await addWorktree(root, head);
    dir = worktree.dir;
  }
  try {
    const plan = await planOperation(request, { ...options, dir });
    const notWritten = (reason: NotWritten): OperationResult => ({
      plan,
      written: false,
      reason,
      scripts: [],
    });
    if (options.dryRun === true) return notWritten('dry-run');
    if (!plan.ok) return notWritten('not-ok');
    if (plan.writes.length === 0 && plan.scripts.length === 0) return notWritten('nothing-to-do');
    const consent = options.confirm === undefined ? options.consent : await options.confirm(plan);
    if (consent === undefined || consent === false) return notWritten('declined');
    if (consent.planHash !== undefined && consent.planHash !== plan.planHash) {
      throw new OperationError('The plan changed since it was shown; review it again.');
    }
    const refused = refusedItems(plan, consent);
    if (refused.length > 0) throw new ConsentError(refused);

    await writeChanges(dir, plan.writes);
    const scripts = await runScripts(plan, dir, options);
    const result: OperationResult = { plan, written: true, scripts };
    if (worktree !== undefined) {
      const short = worktree.commit.slice(0, 7);
      const branch = await freeBranchName(worktree.repo, `harnessed/${plan.slug}-${short}`);
      result.committed = await commitWorktree(worktree, branch, commitMessage(plan));
    }
    return result;
  } finally {
    if (worktree !== undefined) await removeWorktree(worktree);
  }
}
