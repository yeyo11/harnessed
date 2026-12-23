/**
 * What the CLI shows: the plan before anything is written (outcomes, decisions, conflicts,
 * executable items with their content, warnings, the diff), the result after, and the status.
 */

import { unifiedDiff } from '../git/tree.js';
import type { DeclinedItem, OperationPlan, OperationResult } from '../ops/index.js';
import type { ExecutableItem } from '../ops/items.js';
import type { StatusReport } from '../ops/status.js';

function indent(text: string, by = '      '): string {
  return text
    .replace(/\n$/, '')
    .split('\n')
    .map((line) => `${by}${line}`)
    .join('\n');
}

export function describeItem(item: ExecutableItem): string {
  const lines = [`  ${item.id}  (${item.kind}, ${item.harness})`, `    ${item.hash}`];
  if (item.why !== undefined) lines.push(`    why: ${item.why}`);
  lines.push(indent(item.content));
  return lines.join('\n');
}

function declinedReason(item: DeclinedItem): string {
  switch (item.reason) {
    case 'declined':
      return '(declined)';
    case 'declined-earlier':
      return '(declined earlier, unchanged since)';
    case 'only-for':
      return `(only runs for ${item.because ?? 'a declined item'})`;
  }
}

const answerHint = (options: readonly unknown[]): string =>
  options
    .map((o) => (typeof o === 'string' ? (o === 'content' ? '@<file>' : o) : '@<file>'))
    .join('|');

export async function formatPlan(plan: OperationPlan, withDiff: boolean): Promise<string> {
  const out: string[] = [`Plan: ${plan.subject}`];
  for (const step of plan.steps) {
    const version =
      step.from !== undefined && step.to !== undefined && step.from !== step.to
        ? `${step.from} → ${step.to}`
        : (step.to ?? step.from ?? '');
    out.push('', `${step.harness} ${version}, ${step.part} part at ${step.target}:`);
    if (step.plan.outcomes.length === 0) out.push('  nothing to change');
    for (const outcome of step.plan.outcomes) {
      const mark = outcome.attention ? '!' : ' ';
      out.push(` ${mark} ${outcome.kind.padEnd(9)} ${outcome.claim}  ${outcome.detail}`);
    }
  }
  if (plan.stops.length > 0) {
    out.push('', 'Stopped:');
    for (const stop of plan.stops)
      out.push(`  ${stop.harness} (${stop.part} part at ${stop.target}): ${stop.stop.detail}`);
    out.push(
      '  Run the update with --adopt to plan it as an adoption of the current files instead.',
    );
  }
  if (plan.decisions.length > 0) {
    out.push('', 'Decisions (the default is taken unless you answer with --resolve):');
    for (const decision of plan.decisions) {
      const how = decision.defaulted ? 'default' : 'your answer';
      const chosen = typeof decision.chosen === 'string' ? decision.chosen : 'your content';
      out.push(`  ${decision.claim}: ${decision.detail}`);
      out.push(
        `    → ${chosen} (${how}); --resolve ${decision.claim}=${answerHint(decision.options)}`,
      );
    }
  }
  if (plan.conflicts.length > 0) {
    out.push('', 'Conflicts (nothing is written until each one is answered):');
    for (const conflict of plan.conflicts) {
      out.push(`  ${conflict.claim} (${conflict.kind}): ${conflict.detail}`);
      out.push(`    answer with --resolve ${conflict.claim}=${answerHint(conflict.options)}`);
      if (conflict.merged !== undefined) out.push(indent(conflict.merged));
      if (conflict.values !== undefined) {
        out.push(`    base: ${JSON.stringify(conflict.values.base)}`);
        out.push(`    yours: ${JSON.stringify(conflict.values.current)}`);
        out.push(`    new: ${JSON.stringify(conflict.values.next)}`);
      }
    }
  }
  const asked = plan.items.filter((item) => item.needsConsent);
  if (asked.length > 0) {
    out.push('', 'Executable items (each needs your consent):');
    for (const item of asked) out.push(describeItem(item));
  }
  if (plan.declined.length > 0) {
    out.push('', 'Declined, so left out (not written, not run):');
    for (const item of plan.declined) out.push(`  ${item.id}  ${declinedReason(item)}`);
  }
  if (plan.scripts.length > 0) {
    out.push('', 'Scripts run after the files are written:');
    for (const script of plan.scripts)
      out.push(`  ${script.id} in ${script.cwd}: ${script.command.join(' ')}`);
  }
  if (plan.warnings.length > 0) {
    out.push('', 'Warnings:');
    for (const warning of plan.warnings) out.push(`  ${warning}`);
  }
  if (withDiff && plan.preview.length > 0) {
    out.push('', 'Diff:');
    for (const change of plan.preview) {
      const diff = await unifiedDiff(change.path, change.before?.content, change.after?.content);
      if (diff !== '') out.push(diff.replace(/\n$/, ''));
      else if (change.before?.executable !== change.after?.executable) {
        out.push(
          `mode of ${change.path}: ${change.after?.executable === true ? 'executable' : 'not executable'}`,
        );
      }
    }
  } else if (plan.preview.length > 0) {
    out.push(
      '',
      `Files: ${plan.preview.map((c) => c.path).join(', ')} (add --diff to see the changes)`,
    );
  }
  return `${out.join('\n')}\n`;
}

export function formatResult(result: OperationResult, here: boolean): string {
  const out: string[] = [];
  for (const run of result.scripts) {
    out.push(`Ran ${run.id}: ${run.command.join(' ')}`);
    const text = `${run.result.stdout}${run.result.stderr}`.trim();
    if (text !== '') out.push(indent(text, '  '));
  }
  if ((result.unreviewed ?? []).length > 0) {
    out.push(
      'The scripts wrote executable content you did not review item by item; read it before merging:',
    );
    for (const id of result.unreviewed ?? []) out.push(`  ${id}`);
  }
  if (result.committed !== undefined) {
    out.push(
      `Created branch ${result.committed.branch} (commit ${result.committed.commit.slice(0, 12)}):`,
      indent(result.committed.stat, '  '),
      'Merge it, or open a pull request from it.',
    );
  } else if (here) {
    out.push(
      `Wrote ${result.plan.writes.length} file${result.plan.writes.length === 1 ? '' : 's'} into the working tree.`,
    );
  }
  return `${out.join('\n')}\n`;
}

export function formatStatus(report: StatusReport): string {
  if (report.applications.length === 0) return 'No harness is applied here.\n';
  const out: string[] = [];
  for (const app of report.applications) {
    out.push(`${app.harness} ${app.version}, ${app.part} part at ${app.target}`);
    if (app.revoked !== undefined) {
      const advisory = app.revoked.advisory === undefined ? '' : ` (${app.revoked.advisory})`;
      out.push(
        `  REVOKED: ${app.revoked.reason}${advisory}`,
        '  Remove it, or update to a version that is not revoked.',
      );
    }
    const drift = app.claims.filter((c) => c.state !== 'ok' && c.state !== 'present');
    if (drift.length === 0) out.push('  up to date with what was applied');
    for (const claim of drift) {
      const exec =
        claim.executable && claim.state !== 'deleted'
          ? ' (executable: changed since it was accepted)'
          : '';
      out.push(`  ${claim.state.padEnd(14)} ${claim.claim}${exec}`);
    }
    if (app.updateAvailable) out.push(`  update available: ${app.latest}`);
    for (const warning of app.warnings) out.push(`  warning: ${warning}`);
  }
  return `${out.join('\n')}\n`;
}
