/**
 * The `agents-md` adapter (docs/plan.md, section 5): the common one, read by most tools. It writes
 * the part's instructions and its path-scoped rules into one section of `AGENTS.md` at the target;
 * everything else in the intent has no cross-tool place, so each such item is a warning.
 */

import type { RenderedIntent } from '../render/part.js';
import { instructionsSection, joinPath, skillDir, textOf } from './common.js';
import { readFrontMatter, stringList, unknownKeys } from './front-matter.js';
import type {
  Adapter,
  AdapterContext,
  AdapterId,
  AdapterIssue,
  AdapterOutput,
  AdapterWarning,
} from './types.js';

export const AGENTS_MD_VERSION = '1.0.0';

/** Rules carry `paths` and nothing else, as Claude Code's rules do. */
export const RULE_FRONT_MATTER: readonly string[] = ['paths'];

/** Text without blank lines at either end, with LF line ends. */
export function trimBlankLines(text: string): string {
  return text
    .replaceAll('\r\n', '\n')
    .replace(/^(?:[ \t]*\n)+/, '')
    .replace(/\s+$/, '');
}

export interface ParsedRule {
  /** Globs relative to the target; empty when the rule applies everywhere. */
  paths: string[];
  body: string;
}

/** A rule's globs and body, or the issue that makes it unusable. */
export function parseRule(
  text: string,
  item: string,
  adapter: AdapterId,
): ParsedRule | AdapterIssue {
  const fm = readFrontMatter(text);
  if (!fm.ok) return { code: 'bad-front-matter', adapter, item, message: `${item}: ${fm.reason}.` };
  const extra = unknownKeys(fm.data, RULE_FRONT_MATTER);
  if (extra.length > 0) {
    return {
      code: 'bad-front-matter',
      adapter,
      item,
      message: `${item}: a rule's front matter holds only "paths"; it also has ${extra.map((k) => `"${k}"`).join(', ')}.`,
    };
  }
  const raw = fm.data.paths;
  const paths = raw === undefined ? [] : stringList(raw);
  if (paths === undefined || paths.some((p) => p.trim() === '')) {
    return {
      code: 'bad-front-matter',
      adapter,
      item,
      message: `${item}: "paths" must be a glob or a list of globs.`,
    };
  }
  return { paths, body: fm.body };
}

export function isIssue(value: ParsedRule | AdapterIssue): value is AdapterIssue {
  return 'code' in value;
}

function skillItem(skill: RenderedIntent['skills'][number]): string {
  return skillDir(skill)?.slice(0, -1) ?? `intent/skills/${skill.name}`;
}

function render(intent: RenderedIntent, ctx: AdapterContext): AdapterOutput {
  const adapter = 'agents-md';
  const issues: AdapterIssue[] = [];
  const warnings: AdapterWarning[] = [];
  const blocks: string[] = [];
  const from: string[] = [];

  for (const blob of intent.instructions) {
    const text = trimBlankLines(textOf(blob));
    if (text !== '') blocks.push(text);
    from.push(blob.path);
  }
  for (const blob of intent.rules) {
    const rule = parseRule(textOf(blob), blob.path, adapter);
    from.push(blob.path);
    if (isIssue(rule)) {
      issues.push(rule);
      continue;
    }
    const body = trimBlankLines(rule.body);
    if (rule.paths.length === 0) {
      if (body !== '') blocks.push(body);
      continue;
    }
    const where = rule.paths.map((p) => `\`${p}\``).join(' or ');
    blocks.push(
      body === '' ? `## When working on ${where}` : `## When working on ${where}\n\n${body}`,
    );
  }

  const writes: AdapterOutput['writes'] = [];
  if (blocks.length > 0) {
    writes.push({
      claim: {
        mode: 'section',
        file: joinPath(ctx.target, 'AGENTS.md'),
        id: `${ctx.harness}#${instructionsSection(ctx.part)}`,
        content: `${blocks.join('\n\n')}\n`,
      },
      from,
    });
  }

  const notWritten = (item: string, what: string): void => {
    warnings.push({
      adapter,
      item,
      reason: `${what} is not written for tools that read only AGENTS.md: no cross-tool location for it was verified.`,
    });
  };
  for (const skill of intent.skills) notWritten(skillItem(skill), `The skill "${skill.name}"`);
  for (const blob of intent.agents) notWritten(blob.path, 'This agent');
  for (const blob of intent.commands) notWritten(blob.path, 'This command');
  for (const { hook, script } of intent.hooks) {
    warnings.push({
      adapter,
      item: script.path,
      reason: `The ${hook.event} hook is not written for tools that read only AGENTS.md, which have no hooks: for them this gate runs only in CI and local gates.`,
    });
  }
  for (const list of ['deny', 'allow'] as const) {
    const rules = intent.permissions[list];
    if (rules.length === 0) continue;
    warnings.push({
      adapter,
      item: `harness.json intent.${ctx.part}.permissions.${list}`,
      reason: `Tools that read only AGENTS.md have no permission settings; the ${list} rules (${rules.join(', ')}) are not written for them.`,
    });
  }

  return { writes, warnings, issues };
}

export const agentsMd: Adapter = { id: 'agents-md', version: AGENTS_MD_VERSION, render };
