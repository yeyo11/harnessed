/**
 * Running an operation (docs/plan.md, section 4.1): plan it in a temporary worktree at `HEAD` (or
 * in the person's directory with `--here`), show it, take the consent, write, run the consented
 * scripts, and make one commit on a new branch. Nothing reaches the person's checkout unless they
 * asked for `--here`, and a plan that cannot be written writes nothing, the lock included.
 */

import { join } from 'node:path';
import { assertDistinct, ConsentError as GateError, guardWrites } from '../consent/consent.js';
import { collectItems, forbiddenWrites } from '../consent/items.js';
import { checkCommand } from '../exec/exec.js';
import { git } from '../git/git.js';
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
import { readBlob } from '../git/tree.js';
import { bytesEqual } from '../merge/merge-file.js';
import type { FileChange, FileState } from '../modes/run.js';
import { type DeclineEffect, declineEffects } from './declining.js';
import { diskReader, writeChanges } from './files.js';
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
  /**
   * Declined executable items, by id: left out with what only exists for them, while the rest is
   * written. An item neither accepted nor declined stops the operation: silence is not consent.
   */
  declined?: ReadonlySet<string>;
}

export interface RunOptions extends Omit<PlanOptions, 'dir'> {
  /** A directory inside the repository, or the directory to write into with `here`. */
  cwd: string;
  /** Write into `cwd` itself instead of a new branch. */
  here?: boolean;
  dryRun?: boolean;
  /**
   * Called with the plan before anything is written; returns the consent, or `false` to stop.
   * Without it, `consent` is used as it is. A consent that declines items the plan still holds
   * makes the operation plan again without them and call `confirm` with the new plan.
   */
  confirm?: (plan: OperationPlan) => Promise<Consent | false>;
  consent?: Consent;
  /** Runs the consented scripts; required when the plan has any. */
  exec?: Exec;
  scriptTimeoutMs?: number;
  /**
   * When nothing is written (a dry run, a consent that stops, a plan that cannot be written), also
   * say what declining each item would leave out (`OperationResult.declineEffects`). Costs one
   * plan per item.
   */
  explainDeclines?: boolean;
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
  /**
   * Executable items the scripts wrote or rewrote beyond the plan, by id: committed on the branch
   * for the person to review, never shown item by item. Empty with `--here` (not checked there).
   */
  unreviewed?: string[];
  /** With `explainDeclines`, when nothing was written: the effect of declining each item. */
  declineEffects?: DeclineEffect[];
}

export class ConsentError extends OperationError {
  constructor(readonly refused: readonly ExecutableItem[]) {
    super(
      `These executable items were neither accepted nor declined, so nothing was written:\n${refused
        .map((item) => `  ${item.id} ${item.hash}`)
        .join('\n')}`,
    );
  }
}

/** The plan made now differs from the one whose hash the caller confirmed. */
export class PlanChangedError extends OperationError {
  constructor() {
    super('The plan changed since it was shown; review it again.');
  }
}

/**
 * The items whose exact hash the consent does not accept. The plan holds no declined item (they
 * were left out when it was made), so these are the items nobody answered for.
 */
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
    const request = {
      argv: script.command,
      cwd: script.cwd === '.' ? dir : join(dir, script.cwd),
      timeoutMs: options.scriptTimeoutMs ?? 10 * 60_000,
    };
    // The same refusals whatever runs it: an injected exec gets no shell and no relative directory.
    checkCommand({ ...request, env: {} });
    const result = await options.exec(request);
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
export function commitMessage(plan: OperationPlan, unreviewed: readonly string[] = []): string {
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
  if (unreviewed.length > 0) {
    lines.push('', 'Executable content the scripts wrote, not reviewed item by item:');
    for (const id of unreviewed) lines.push(`- ${id}`);
  }
  return `${lines.join('\n')}\n`;
}

async function headState(worktree: Worktree, path: string): Promise<FileState | undefined> {
  const listed = await git(['ls-tree', '-z', worktree.commit, '--', path], {
    cwd: worktree.dir,
  });
  const record = listed.stdout.toString('utf8').split('\0')[0] ?? '';
  if (record === '') return undefined;
  const content = await readBlob(worktree.dir, worktree.commit, path);
  if (content === undefined) return undefined;
  return { content, executable: record.startsWith('100755') };
}

/**
 * What the consented scripts changed beyond the plan, read from the worktree before the commit. A
 * script runs with the person's consent, but what it writes was never shown: a refused settings key
 * or `.mcp.json` stops the commit, and any other executable content it wrote or rewrote is named
 * in the result and the commit message, for the person to review before merging the branch.
 */
async function checkScriptChanges(worktree: Worktree, plan: OperationPlan): Promise<string[]> {
  const status = await git(
    ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames'],
    { cwd: worktree.dir },
  );
  const planned = new Map(plan.writes.map((change) => [change.path, change.after]));
  const read = diskReader(worktree.dir);
  const changes: FileChange[] = [];
  for (const record of status.stdout.toString('utf8').split('\0')) {
    if (record.length < 4) continue;
    const path = record.slice(3);
    const after = await read(path);
    const expected = planned.has(path) ? planned.get(path) : await headState(worktree, path);
    const same =
      after === undefined || expected === undefined
        ? after === expected
        : after.executable === expected.executable && bytesEqual(after.content, expected.content);
    if (same) continue;
    const change: FileChange = { path };
    if (expected !== undefined) change.before = expected;
    if (after !== undefined) change.after = after;
    changes.push(change);
  }
  const forbidden = forbiddenWrites(changes);
  if (forbidden.length > 0) {
    throw new OperationError(
      [
        'A script wrote what the engine never writes, so nothing was committed:',
        ...forbidden.map((f) => `  ${f}`),
      ].join('\n'),
    );
  }
  return collectItems({ changes }).map((item) => item.id);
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
    let declined = new Set([...(options.declined ?? []), ...(options.consent?.declined ?? [])]);
    let plan = await planOperation(request, { ...options, dir, declined });
    const notWritten = async (reason: NotWritten): Promise<OperationResult> => {
      const result: OperationResult = { plan, written: false, reason, scripts: [] };
      if (options.explainDeclines === true && reason !== 'nothing-to-do') {
        result.declineEffects = await declineEffects(request, { ...options, dir, declined }, plan);
      }
      return result;
    };
    if (options.dryRun === true) return await notWritten('dry-run');
    let consent: Consent | false | undefined;
    for (;;) {
      if (!plan.ok) return await notWritten('not-ok');
      if (plan.writes.length === 0 && plan.scripts.length === 0) {
        return await notWritten('nothing-to-do');
      }
      consent = options.confirm === undefined ? options.consent : await options.confirm(plan);
      if (consent === undefined || consent === false) return await notWritten('declined');
      const more = [...(consent.declined ?? [])].filter((id) => !declined.has(id));
      if (more.length === 0) break;
      // The person declined items of this plan: plan again without them and show that plan.
      declined = new Set([...declined, ...more]);
      plan = await planOperation(request, { ...options, dir, declined });
    }
    try {
      assertDistinct(consent.accepted, declined);
    } catch (error) {
      if (error instanceof GateError) throw new OperationError(error.message);
      throw error;
    }
    if (consent.planHash !== undefined && consent.planHash !== plan.planHash) {
      throw new PlanChangedError();
    }
    const refused = refusedItems(plan, consent);
    if (refused.length > 0) throw new ConsentError(refused);
    // The last check, on exactly what is about to be written and run: the items are computed
    // again from the writes and the argvs, never taken from `plan.items`, and nothing declined
    // may be among them.
    try {
      guardWrites(
        { ...plan.consentInput, changes: plan.writes },
        consent.accepted,
        new Set([...declined, ...plan.declined.map((item) => item.id)]),
      );
    } catch (error) {
      if (!(error instanceof GateError)) throw error;
      const ids = new Set(error.items.map((item) => item.id));
      const shown = plan.items.filter((item) => ids.has(item.id));
      if (shown.length > 0 && shown.length === ids.size) throw new ConsentError(shown);
      throw new OperationError(error.message);
    }

    await writeChanges(dir, plan.writes);
    const scripts = await runScripts(plan, dir, options);
    const result: OperationResult = { plan, written: true, scripts, unreviewed: [] };
    if (worktree !== undefined) {
      if (scripts.length > 0) result.unreviewed = await checkScriptChanges(worktree, plan);
      const short = worktree.commit.slice(0, 7);
      const branch = await freeBranchName(worktree.repo, `harnessed/${plan.slug}-${short}`);
      result.committed = await commitWorktree(
        worktree,
        branch,
        commitMessage(plan, result.unreviewed),
      );
    }
    return result;
  } finally {
    if (worktree !== undefined) await removeWorktree(worktree);
  }
}
