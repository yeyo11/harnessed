/**
 * The `claude-code` adapter (docs/plan.md, section 5): a thin `CLAUDE.md` that imports `AGENTS.md`,
 * and the `.claude/` files Claude Code documents as its interface. Hooks and permissions go into the
 * root `.claude/settings.json`, the only settings Claude Code reads in a project, whichever part they
 * come from (section 3.2).
 */

import { stringify } from 'yaml';
import type { HookEvent } from '../format/types.js';
import type { KeysClaim } from '../modes/claims.js';
import type { RenderedBlob, RenderedIntent } from '../render/part.js';
import { isIssue, parseRule } from './agents-md.js';
import {
  baseName,
  below,
  engineRel,
  hasControl,
  instructionsSection,
  joinPath,
  markdownName,
  skillDir,
  textOf,
} from './common.js';
import { readFrontMatter, stringList, unknownKeys } from './front-matter.js';
import { hookCommand } from './hook-command.js';
import {
  allowedToolProblem,
  allowedToolsEntries,
  allowProblem,
  toToolRule,
} from './permissions.js';
import type {
  Adapter,
  AdapterContext,
  AdapterIssue,
  AdapterOutput,
  AdapterWarning,
  AdapterWrite,
} from './types.js';

export const CLAUDE_CODE_VERSION = '1.0.0';

/** The Agent Skills format's portable front matter; Claude Code's other fields stay out. */
export const SKILL_FRONT_MATTER: readonly string[] = [
  'name',
  'description',
  'license',
  'compatibility',
  'metadata',
  'allowed-tools',
];
/** The neutral agent: `tier` instead of a model id, `tools` as a hint. */
export const AGENT_FRONT_MATTER: readonly string[] = ['name', 'description', 'tools', 'tier'];
export const COMMAND_FRONT_MATTER: readonly string[] = ['description', 'argument-hint'];

/**
 * Front matter that would run or reach something no consent covered: hooks and MCP servers declared
 * inside a skill, agent or command, and an agent's own permission mode.
 */
export const FORBIDDEN_FRONT_MATTER: readonly string[] = ['hooks', 'mcpServers', 'permissionMode'];

export const TIER_MODELS: Readonly<Record<string, string>> = {
  deep: 'opus',
  standard: 'sonnet',
  fast: 'haiku',
};

export const CLAUDE_HOOK_EVENTS: Readonly<Record<HookEvent, { event: string; matcher?: string }>> =
  {
    'after-edit': { event: 'PostToolUse', matcher: 'Edit|Write' },
    'before-stop': { event: 'Stop' },
    'session-start': { event: 'SessionStart' },
    'before-shell': { event: 'PreToolUse', matcher: 'Bash' },
  };

/** Claude Code reads project settings only where the session starts: the repository root. */
export const ROOT_SETTINGS = '.claude/settings.json';

const ADAPTER = 'claude-code';

interface Collector {
  writes: AdapterWrite[];
  warnings: AdapterWarning[];
  issues: AdapterIssue[];
}

function frontMatterIssues(
  item: string,
  data: Record<string, unknown>,
  allowed: readonly string[],
  what: string,
): AdapterIssue[] {
  const issues: AdapterIssue[] = [];
  const extra = unknownKeys(data, allowed);
  const forbidden = extra.filter((k) => FORBIDDEN_FRONT_MATTER.includes(k));
  const other = extra.filter((k) => !FORBIDDEN_FRONT_MATTER.includes(k));
  if (forbidden.length > 0) {
    issues.push({
      code: 'forbidden-front-matter',
      adapter: ADAPTER,
      item,
      message: `${item}: ${forbidden.map((k) => `"${k}"`).join(', ')} in a ${what}'s front matter would run or reach things outside the permissions manifest; the engine never writes it.`,
    });
  }
  if (other.length > 0) {
    issues.push({
      code: 'bad-front-matter',
      adapter: ADAPTER,
      item,
      message: `${item}: a ${what}'s front matter holds only ${allowed.map((k) => `"${k}"`).join(', ')}; it also has ${other.map((k) => `"${k}"`).join(', ')}.`,
    });
  }
  return issues;
}

function owned(path: string, content: Uint8Array, executable: boolean, from: string): AdapterWrite {
  return { claim: { mode: 'owned', path, content, executable }, from: [from] };
}

function badPath(item: string, path: string): AdapterIssue | undefined {
  if (hasControl(path)) {
    return {
      code: 'bad-path',
      adapter: ADAPTER,
      item,
      message: `${item}: the path has a control character.`,
    };
  }
  if (path.split('/').includes('.claude-plugin')) {
    return {
      code: 'forbidden-path',
      adapter: ADAPTER,
      item,
      message: `${item}: a ".claude-plugin" directory would load as a plugin with its own hooks and servers; plugins are left out of v1.`,
    };
  }
  return undefined;
}

function instructions(intent: RenderedIntent, ctx: AdapterContext, out: Collector): void {
  const from = [...intent.instructions, ...intent.rules].map((b) => b.path);
  if (from.length === 0) return;
  // The same condition as agents-md's section: CLAUDE.md imports what AGENTS.md holds.
  out.writes.push({
    claim: {
      mode: 'section',
      file: joinPath(ctx.target, 'CLAUDE.md'),
      id: `${ctx.harness}#${instructionsSection(ctx.part)}`,
      content: '@AGENTS.md\n',
    },
    from,
  });
}

function rules(intent: RenderedIntent, ctx: AdapterContext, out: Collector): void {
  for (const blob of intent.rules) {
    const rule = parseRule(textOf(blob), blob.path, ADAPTER);
    if (isIssue(rule)) {
      out.issues.push(rule);
      continue;
    }
    const path = joinPath(ctx.target, engineRel(ctx, 'rules', below(blob.path, 'intent/rules')));
    const problem = badPath(blob.path, path);
    if (problem !== undefined) out.issues.push(problem);
    else out.writes.push(owned(path, blob.bytes, false, blob.path));
  }
}

function skills(intent: RenderedIntent, ctx: AdapterContext, out: Collector): void {
  for (const skill of intent.skills) {
    const dir = skillDir(skill);
    const item = dir?.slice(0, -1) ?? `intent/skills/${skill.name}`;
    const main = skill.files.find((b) => b.path === `${dir}SKILL.md`);
    const rel = (blob: RenderedBlob): string => blob.path.slice(dir?.length ?? 0);
    if (dir === undefined || main === undefined) {
      out.issues.push({
        code: 'bad-front-matter',
        adapter: ADAPTER,
        item,
        message: `${item}: a skill needs a SKILL.md at the top of its directory.`,
      });
      continue;
    }
    const fm = readFrontMatter(textOf(main));
    if (!fm.ok) {
      out.issues.push({
        code: 'bad-front-matter',
        adapter: ADAPTER,
        item: main.path,
        message: `${main.path}: ${fm.reason}.`,
      });
      continue;
    }
    out.issues.push(...frontMatterIssues(main.path, fm.data, SKILL_FRONT_MATTER, 'skill'));
    if (fm.data.name !== undefined && fm.data.name !== skill.name) {
      out.issues.push({
        code: 'bad-front-matter',
        adapter: ADAPTER,
        item: main.path,
        message: `${main.path}: "name" must be the skill's directory name, "${skill.name}".`,
      });
    }
    if (typeof fm.data.description !== 'string' || fm.data.description.trim() === '') {
      out.issues.push({
        code: 'bad-front-matter',
        adapter: ADAPTER,
        item: main.path,
        message: `${main.path}: a skill needs a "description", the only part that stays in context.`,
      });
    }
    const tools = fm.data['allowed-tools'];
    if (tools !== undefined) {
      const entries = allowedToolsEntries(tools);
      if (entries === undefined) {
        out.issues.push({
          code: 'bad-front-matter',
          adapter: ADAPTER,
          item: main.path,
          message: `${main.path}: "allowed-tools" must be a string or a list of strings.`,
        });
      }
      for (const entry of entries ?? []) {
        const problem = allowedToolProblem(entry);
        if (problem !== undefined) {
          out.issues.push({
            code: 'unsafe-allow',
            adapter: ADAPTER,
            item: main.path,
            message: `${main.path}: ${problem}`,
          });
        }
      }
    }
    for (const blob of skill.files) {
      const path = joinPath(ctx.target, `.claude/skills/${skill.name}/${rel(blob)}`);
      const problem = badPath(blob.path, path);
      if (problem !== undefined) out.issues.push(problem);
      else out.writes.push(owned(path, blob.bytes, blob.executable, blob.path));
    }
  }
}

function agents(intent: RenderedIntent, ctx: AdapterContext, out: Collector): void {
  for (const blob of intent.agents) {
    const name = markdownName(blob.path);
    const fm = readFrontMatter(textOf(blob));
    if (!fm.ok) {
      out.issues.push({
        code: 'bad-front-matter',
        adapter: ADAPTER,
        item: blob.path,
        message: `${blob.path}: ${fm.reason}.`,
      });
      continue;
    }
    const found = frontMatterIssues(blob.path, fm.data, AGENT_FRONT_MATTER, 'agent');
    const bad = (message: string): void => {
      found.push({ code: 'bad-front-matter', adapter: ADAPTER, item: blob.path, message });
    };
    const { description, tier, tools } = fm.data;
    if (fm.data.name !== undefined && fm.data.name !== name) {
      bad(`${blob.path}: "name" must be the file's name, "${name}".`);
    }
    if (typeof description !== 'string' || description.trim() === '') {
      bad(`${blob.path}: an agent needs a "description", which says when to use it.`);
    }
    const model = tier === undefined ? undefined : TIER_MODELS[String(tier)];
    if (tier !== undefined && model === undefined) {
      bad(`${blob.path}: "tier" is one of ${Object.keys(TIER_MODELS).join(', ')}.`);
    }
    const toolList = tools === undefined ? undefined : stringList(tools);
    if (tools !== undefined && toolList === undefined) {
      bad(`${blob.path}: "tools" must be a string or a list of strings.`);
    }
    out.issues.push(...found);
    if (found.length > 0) continue;

    const header: Record<string, string> = { name, description: String(description) };
    if (toolList !== undefined) header.tools = toolList.join(', ');
    if (model !== undefined) header.model = model;
    const text = `---\n${stringify(header, { lineWidth: 0 })}---\n${fm.body}`;
    const path = joinPath(ctx.target, `.claude/agents/${baseName(blob.path)}`);
    out.writes.push(owned(path, new TextEncoder().encode(text), false, blob.path));
  }
}

function commands(intent: RenderedIntent, ctx: AdapterContext, out: Collector): void {
  for (const blob of intent.commands) {
    const fm = readFrontMatter(textOf(blob));
    if (!fm.ok) {
      out.issues.push({
        code: 'bad-front-matter',
        adapter: ADAPTER,
        item: blob.path,
        message: `${blob.path}: ${fm.reason}.`,
      });
      continue;
    }
    const found = frontMatterIssues(blob.path, fm.data, COMMAND_FRONT_MATTER, 'command');
    out.issues.push(...found);
    if (found.length > 0) continue;
    const path = joinPath(ctx.target, `.claude/commands/${baseName(blob.path)}`);
    out.writes.push(owned(path, blob.bytes, false, blob.path));
  }
}

const EVENT_ORDER: readonly HookEvent[] = [
  'session-start',
  'before-shell',
  'after-edit',
  'before-stop',
];

function hooks(intent: RenderedIntent, ctx: AdapterContext, out: Collector): void {
  const entries = new Map<HookEvent, { values: unknown[]; from: string[] }>();
  const scripts = new Set<string>();
  for (const { hook, script } of intent.hooks) {
    const afterEdit = hook.event === 'after-edit';
    const globs = hook.globs ?? [];
    if (!afterEdit && globs.length > 0) {
      out.issues.push({
        code: 'bad-hook',
        adapter: ADAPTER,
        item: script.path,
        message: `${script.path}: only an after-edit hook has an edited file for "globs" to match; a ${hook.event} hook with globs would run everywhere.`,
      });
      continue;
    }
    const scriptRel = engineRel(ctx, 'hooks', below(script.path, 'intent/hooks'));
    const scriptPath = joinPath(ctx.target, scriptRel);
    const problem =
      badPath(script.path, scriptPath) ??
      globs.map((g) => badPath(script.path, g)).find((p) => p !== undefined);
    if (problem !== undefined) {
      out.issues.push(problem);
      continue;
    }
    let blocking = hook.blocking;
    if (hook.event === 'session-start' && blocking) {
      blocking = false;
      out.warnings.push({
        adapter: ADAPTER,
        item: script.path,
        reason:
          'Claude Code cannot block the start of a session; this hook runs and its failure is shown, without blocking.',
      });
    }
    if (ctx.target !== '.' && !afterEdit) {
      out.warnings.push({
        adapter: ADAPTER,
        item: script.path,
        reason: `Claude Code reads hooks only from the root settings, so this ${hook.event} hook of ${ctx.target} runs in every session of the repository (from ${ctx.target}), not only when working there.`,
      });
    }
    // One script may serve several events; it is written once.
    if (!scripts.has(scriptPath))
      out.writes.push(owned(scriptPath, script.bytes, true, script.path));
    scripts.add(scriptPath);
    const { matcher } = CLAUDE_HOOK_EVENTS[hook.event];
    const command = hookCommand({
      target: ctx.target,
      script: scriptRel,
      afterEdit,
      globs,
      blocking,
    });
    const entry = {
      ...(matcher === undefined ? {} : { matcher }),
      hooks: [{ type: 'command', command }],
    };
    const group = entries.get(hook.event) ?? { values: [], from: [] };
    group.values.push(entry);
    group.from.push(script.path);
    entries.set(hook.event, group);
  }
  for (const event of EVENT_ORDER) {
    const group = entries.get(event);
    if (group === undefined) continue;
    const claim: KeysClaim = {
      mode: 'keys',
      file: ROOT_SETTINGS,
      pointer: `/hooks/${CLAUDE_HOOK_EVENTS[event].event}`,
      value: group.values,
    };
    out.writes.push({ claim, from: group.from });
  }
}

function permissions(intent: RenderedIntent, ctx: AdapterContext, out: Collector): void {
  const item = (list: string): string => `harness.json intent.${ctx.part}.permissions.${list}`;
  const lifted = (list: string): void => {
    if (ctx.target === '.') return;
    out.warnings.push({
      adapter: ADAPTER,
      item: item(list),
      reason: `Claude Code reads permissions only from the root settings, so the ${list} rules of ${ctx.target} apply to the whole repository.`,
    });
  };
  const deny = [...new Set(intent.permissions.deny.map(toToolRule))];
  if (deny.length > 0) {
    out.writes.push({
      claim: { mode: 'keys', file: ROOT_SETTINGS, pointer: '/permissions/deny', value: deny },
      from: [item('deny')],
    });
    lifted('deny');
  }
  const allow = [...new Set(intent.permissions.allow.map(toToolRule))];
  const unsafe = allow.flatMap((rule) => {
    const problem = allowProblem(rule);
    return problem === undefined ? [] : [problem];
  });
  for (const problem of unsafe) {
    out.issues.push({
      code: 'unsafe-allow',
      adapter: ADAPTER,
      item: item('allow'),
      message: problem,
    });
  }
  if (allow.length > 0 && unsafe.length === 0) {
    out.writes.push({
      claim: { mode: 'keys', file: ROOT_SETTINGS, pointer: '/permissions/allow', value: allow },
      from: [item('allow')],
    });
    lifted('allow');
  }
}

function render(intent: RenderedIntent, ctx: AdapterContext): AdapterOutput {
  const out: Collector = { writes: [], warnings: [], issues: [] };
  instructions(intent, ctx, out);
  rules(intent, ctx, out);
  skills(intent, ctx, out);
  agents(intent, ctx, out);
  commands(intent, ctx, out);
  hooks(intent, ctx, out);
  permissions(intent, ctx, out);
  return out;
}

export const claudeCode: Adapter = { id: 'claude-code', version: CLAUDE_CODE_VERSION, render };
