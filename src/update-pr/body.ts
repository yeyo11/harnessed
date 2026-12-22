/**
 * The title and body of an update pull request: what changes, why it waits when it does, the
 * executable items a person must accept elsewhere, the permission changes, the changelog and the
 * diff. Text that comes from a harness, a library or the repository is only ever shown inside code
 * spans and fenced blocks, with invisible characters written out, so it cannot mention people,
 * link issues, hide text, or (on GitLab) run quick actions.
 */

import type { Part } from '../format/types.js';
import type { ExecutableItem } from '../ops/items.js';
import type { OperationPlan, PlannedScript } from '../ops/plan.js';
import type { PermissionChange } from './permissions.js';

/**
 * `ready`: the update holds no executable change and was applied on the branch. The others are
 * notices: the branch writes nothing, and a person finishes the update in Claudio or locally.
 */
export type UpdateKind = 'ready' | 'consent' | 'conflict' | 'stopped';

export interface UpdateReport {
  harness: string;
  /** The versions applied now (one per application, usually one). */
  from: string[];
  to: string;
  kind: UpdateKind;
  applications: { part: Part; target: string }[];
  /** Where the new version comes from. */
  library: string;
  commit: string;
  published?: { publishedAt: string; offeredAt: string };
  /** The applied version is revoked by its library. */
  revoked?: { reason: string; advisory?: string };
  items: readonly ExecutableItem[];
  scripts: readonly PlannedScript[];
  conflicts: OperationPlan['conflicts'];
  stops: OperationPlan['stops'];
  /** Outcomes the person should read: their content kept, a file they deleted left deleted. */
  attention: { claim: string; detail: string }[];
  warnings: readonly string[];
  permissions: readonly PermissionChange[];
  /** One line per library commit between the two versions, newest first. */
  changelog: readonly string[];
  /** The unified diff of every file the update writes (or would write). */
  diff: string;
  /**
   * The plan's hash: it changes with any byte the update writes, so a pull request whose diff
   * reads the same (or is cut short) is still rebuilt when what it would write changed.
   */
  planHash: string;
}

export const BRANCH_PREFIX = 'harnessed/update/';
const MARKER = '<!-- harnessed:update-pr';
const COMMIT_MARKER = /\n?<!-- harnessed:commit ([0-9a-f]{40}) -->\s*$/;
const MAX_ITEM = 4_000;
const MAX_CHANGELOG = 50;

export function branchFor(harness: string): string {
  return `${BRANCH_PREFIX}${harness}`;
}

export function titleFor(report: Pick<UpdateReport, 'harness' | 'from' | 'to'>): string {
  return `chore(harness): update ${report.harness} ${report.from.join(', ')} to ${report.to}`;
}

const INVISIBLE = /[\p{Cc}\p{Cf}\p{Co}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;

/** Written out: a character people cannot see, so nothing hides in what a reviewer reads. */
function visible(value: string): string {
  let out = '';
  for (const char of value) {
    const hidden = char !== '\n' && char !== '\t' && INVISIBLE.test(char);
    const hex = (char.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0');
    out += hidden ? `<U+${hex}>` : char;
  }
  return out;
}

/** A code span that no backtick, line end or markup in `value` can leave. */
export function code(value: string): string {
  const flat = visible(value).replace(/[\r\n\t]+/g, ' ');
  const longest = Math.max(0, ...[...flat.matchAll(/`+/g)].map((m) => m[0].length));
  const ticks = '`'.repeat(longest + 1);
  const pad = flat.startsWith('`') || flat.endsWith('`') ? ' ' : '';
  return `${ticks}${pad}${flat}${pad}${ticks}`;
}

/**
 * A fenced block `value` cannot close. A line starting with `/` gets a space before it, so GitLab
 * never reads one as a quick action, even if a version of it stopped skipping code blocks.
 */
export function fence(value: string, lang = ''): string {
  const body = visible(value.replace(/\r\n/g, '\n').replace(/\n$/, ''))
    .split('\n')
    .map((line) => (line.startsWith('/') ? ` ${line}` : line))
    .join('\n');
  const longest = Math.max(2, ...[...body.matchAll(/`+/g)].map((m) => m[0].length));
  const ticks = '`'.repeat(longest + 1);
  return `${ticks}${lang}\n${body}\n${ticks}`;
}

function cut(value: string, limit: number, note: string): string {
  if (value.length <= limit) return value;
  const end = value.lastIndexOf('\n', limit);
  return `${value.slice(0, end > 0 ? end : limit)}\n… ${note}`;
}

export interface Hunk {
  /** 1-based lines of the merged text, markers included. */
  start: number;
  end: number;
  text: string;
}

/** The conflicted regions of a merge with markers, each with a little context around it. */
export function conflictHunks(merged: string, context = 2): Hunk[] {
  const lines = merged.split('\n');
  const hunks: Hunk[] = [];
  let i = 0;
  while (i < lines.length) {
    if (!(lines[i] ?? '').startsWith('<<<<<<<')) {
      i++;
      continue;
    }
    let j = i;
    while (j < lines.length && !(lines[j] ?? '').startsWith('>>>>>>>')) j++;
    const from = Math.max(0, i - context);
    const to = Math.min(lines.length - 1, j + context);
    hunks.push({
      start: i + 1,
      end: Math.min(j, lines.length - 1) + 1,
      text: lines.slice(from, to + 1).join('\n'),
    });
    i = j + 1;
  }
  return hunks;
}

function localCommand(report: UpdateReport): string {
  return `harnessed update ${report.harness} --to ${report.to}`;
}

function summary(report: UpdateReport): string[] {
  const command = code(localCommand(report));
  switch (report.kind) {
    case 'ready':
      return [
        'This pull request applies the update. It changes no executable content (hooks, scripts, workflows, dependencies and the like), so the bot could write it; review the diff and merge it when it reads right.',
      ];
    case 'consent':
      return [
        '**Waiting for your consent.** This update changes executable content, which the bot never applies: each item below needs a person to read it and accept it. This pull request writes nothing; it shows the update.',
        '',
        `Apply it in Claudio, or in a clone with ${command}, which shows each item and asks for it. This pull request closes itself once the lock holds ${code(report.to)}.`,
      ];
    case 'conflict':
      return [
        '**Draft: the update conflicts with changes made in this repository.** An update is written whole or not at all, so this pull request writes nothing. The conflicted hunks are below.',
        '',
        `Resolve them in Claudio, or in a clone with ${command} and ${code('--resolve <path>=ours|theirs|@<file>')} for each one. This pull request closes itself once the lock holds ${code(report.to)}.`,
      ];
    case 'stopped':
      return [
        '**Draft: the update stopped.** The applied version could not be checked against what the lock recorded, so nothing was written. The reasons are below.',
        '',
        `Look at it in a clone with ${command}; ${code('--adopt')} plans it as an adoption of the current files.`,
      ];
  }
}

function facts(report: UpdateReport): string[] {
  const applications = report.applications
    .map((app) => `${app.part} part at ${code(app.target)}`)
    .join(', ');
  const rows = [
    ['Harness', code(report.harness)],
    ['Applied', `${report.from.map(code).join(', ')} (${applications})`],
    ['New version', code(report.to)],
    ['Library', `${code(report.library)} at ${code(report.commit.slice(0, 12))}`],
  ];
  if (report.published !== undefined) {
    rows.push([
      'Published',
      `${report.published.publishedAt.slice(0, 10)}, offered from ${report.published.offeredAt.slice(0, 10)} after the wait`,
    ]);
  }
  return ['| | |', '| --- | --- |', ...rows.map(([key, value]) => `| ${key} | ${value} |`)];
}

function itemsSection(report: UpdateReport): string[] {
  if (report.items.length === 0 && report.scripts.length === 0) return [];
  const out = ['', '### Executable changes waiting for consent', ''];
  out.push(
    'The bot does not apply these. Each one is accepted by its id and hash, never all at once.',
  );
  for (const item of report.items) {
    out.push('', `- ${code(item.id)} (${item.kind}), ${code(item.hash)}`);
    if (item.why !== undefined) out.push(`  why: ${code(item.why)}`);
    out.push('', fence(cut(item.content, MAX_ITEM, 'cut here; see it whole locally.')));
  }
  if (report.scripts.length > 0) {
    out.push('', 'Scripts the update runs after writing:');
    for (const script of report.scripts) {
      out.push(`- ${code(script.id)} in ${code(script.cwd)}: ${code(script.command.join(' '))}`);
    }
  }
  return out;
}

function conflictsSection(report: UpdateReport): string[] {
  if (report.conflicts.length === 0) return [];
  const out = ['', '### Conflicts', ''];
  for (const conflict of report.conflicts) {
    out.push(`- ${code(conflict.path)}: ${code(conflict.claim)} (${conflict.kind})`);
    out.push(`  ${code(conflict.detail)}`);
    if (conflict.merged !== undefined) {
      for (const hunk of conflictHunks(conflict.merged)) {
        out.push(
          '',
          `  Lines ${hunk.start} to ${hunk.end}:`,
          '',
          fence(cut(hunk.text, MAX_ITEM, 'cut here.'), 'diff'),
        );
      }
    }
    if (conflict.values !== undefined) {
      const { base, current, next } = conflict.values;
      out.push(
        '',
        fence(
          [
            `applied: ${JSON.stringify(base)}`,
            `yours:   ${JSON.stringify(current)}`,
            `new:     ${JSON.stringify(next)}`,
          ].join('\n'),
        ),
      );
    }
  }
  return out;
}

function stopsSection(report: UpdateReport): string[] {
  if (report.stops.length === 0) return [];
  return [
    '',
    '### Why it stopped',
    '',
    fence(
      report.stops
        .map((s) => `${s.harness} (${s.part} part at ${s.target}): ${s.stop.detail}`)
        .join('\n'),
    ),
  ];
}

function permissionsSection(report: UpdateReport): string[] {
  if (report.permissions.length === 0) return [];
  const lines: string[] = [];
  for (const change of report.permissions) {
    const label = `${change.category} ${change.key}`;
    if (change.change !== 'added') lines.push(`- ${label}: ${JSON.stringify(change.before)}`);
    if (change.change !== 'removed') lines.push(`+ ${label}: ${JSON.stringify(change.after)}`);
  }
  return [
    '',
    '### Permission changes',
    '',
    'What the harness declares it may run or widen (its permissions.json), before and after:',
    '',
    fence(lines.join('\n'), 'diff'),
  ];
}

function changelogSection(report: UpdateReport): string[] {
  if (report.changelog.length === 0) return [];
  const shown = report.changelog.slice(0, MAX_CHANGELOG);
  const more =
    report.changelog.length > shown.length
      ? `\n… and ${report.changelog.length - shown.length} more`
      : '';
  return [
    '',
    '### Changelog',
    '',
    "The library's commits to this harness since the applied version:",
    '',
    fence(`${shown.join('\n')}${more}`),
  ];
}

function listSection(title: string, lines: readonly string[]): string[] {
  if (lines.length === 0) return [];
  return ['', `### ${title}`, '', fence(lines.join('\n'))];
}

function diffSection(report: UpdateReport, room: number): string[] {
  if (report.diff === '') return [];
  const files = (report.diff.match(/^\+\+\+ |^Binary file /gm) ?? []).length;
  const intro =
    report.kind === 'ready'
      ? `${files} file${files === 1 ? '' : 's'} changed`
      : `What the update would write: ${files} file${files === 1 ? '' : 's'}`;
  const head = ['', '### Diff', '', '<details>', `<summary>${intro}</summary>`, ''];
  const tail = ['', '</details>'];
  // Room for the fences, the note that the diff is cut, and characters written out.
  const fixed = [...head, ...tail].join('\n').length + 300;
  const budget = room - fixed;
  if (budget < 200) {
    return [
      '',
      '### Diff',
      '',
      `The diff is too long for this description; see it with ${code(`${localCommand(report)} --dry-run --diff`)}.`,
    ];
  }
  const shown = cut(
    report.diff,
    budget,
    `the diff is cut here; see it whole with ${localCommand(report)} --dry-run --diff`,
  );
  return [...head, fence(shown, 'diff'), ...tail];
}

export function markerOf(
  body: string,
): { harness: string; to: string; kind: string; plan?: string } | undefined {
  const match =
    /^<!-- harnessed:update-pr harness=(\S+) to=(\S+) kind=(\S+)(?: plan=(\S+))? -->/.exec(body);
  if (match === null) return undefined;
  const [, harness, to, kind, plan] = match as unknown as [string, string, string, string, string?];
  return plan === undefined ? { harness, to, kind } : { harness, to, kind, plan };
}

/** The commit the bot last pushed for this pull request, as its body records it. */
export function commitOf(body: string): string | undefined {
  return COMMIT_MARKER.exec(body)?.[1];
}

/** The body without the commit marker, to compare with a freshly rendered one. */
export function withoutCommit(body: string): string {
  return body.replace(COMMIT_MARKER, '');
}

export function withCommit(body: string, commit: string): string {
  return `${body}\n<!-- harnessed:commit ${commit} -->\n`;
}

export function isBotBody(body: string): boolean {
  return body.startsWith(MARKER);
}

/** The body, at most `limit` characters (without the commit marker); the diff gives way first. */
export function renderBody(report: UpdateReport, limit: number): string {
  const head = [
    `${MARKER} harness=${report.harness} to=${report.to} kind=${report.kind} plan=${report.planHash} -->`,
    `## Update ${code(report.harness)} to ${code(report.to)}`,
    '',
    ...summary(report),
    '',
    ...facts(report),
  ];
  if (report.revoked !== undefined) {
    const advisory = report.revoked.advisory === undefined ? '' : ` (${report.revoked.advisory})`;
    head.push(
      '',
      `**The applied version is revoked by its library:** ${code(`${report.revoked.reason}${advisory}`)}`,
    );
  }
  const middle = [
    ...stopsSection(report),
    ...conflictsSection(report),
    ...itemsSection(report),
    ...permissionsSection(report),
    ...changelogSection(report),
    ...listSection(
      'Kept or left for you',
      report.attention.map((a) => `${a.claim}: ${a.detail}`),
    ),
    ...listSection('Warnings', report.warnings),
  ];
  const foot = [
    '',
    '---',
    "Opened by `harnessed update --pr`. The bot never applies executable changes and never merges; versions are offered only after their library's wait.",
  ];
  const fixed = [...head, ...middle, ...foot].join('\n');
  const body = [...head, ...middle, ...diffSection(report, limit - fixed.length), ...foot].join(
    '\n',
  );
  return body.length <= limit
    ? body
    : `${cut(body, limit - 200, 'this description is cut here: it is longer than the code host allows.')}\n`;
}
