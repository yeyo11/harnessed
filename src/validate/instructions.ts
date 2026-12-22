import type { Ecosystem, Part } from '../format/types.js';
import { type Context, intentOf, lineCount, PARTS, positionOf } from './context.js';

/**
 * The most instruction lines a harness may carry in all (docs/plan.md, section 1.4): context files
 * help little on average and cost on every turn, so a harness carries only what the model lacks.
 */
export const INSTRUCTION_BUDGET = 60;

/** The body of a markdown file without its front matter. */
export function withoutFrontMatter(text: string): string {
  const match = /^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  return match === null ? text : text.slice(match[0].length);
}

/**
 * Code is quoted, not followed: an `@` inside a code span or block is not an import, and Claude Code
 * does not evaluate imports there either. Blanked with spaces so offsets stay true.
 */
function blankCode(text: string): string {
  const blank = (s: string): string => s.replace(/[^\n]/g, ' ');
  return text.replace(/^(```|~~~)[^\n]*\n[\s\S]*?^\1[^\n]*$/gm, blank).replace(/`[^`\n]*`/g, blank);
}

/** `@` followed by an absolute path, a home path, a parent path or a URL. */
const EXTERNAL_IMPORT = /(^|[\s(])@(~\/|\/|\.\.\/|[A-Za-z][A-Za-z0-9+.-]*:\/\/)/g;

const FETCH_AND_RUN: readonly RegExp[] = [
  /\b(curl|wget)\b[^\n|]*\|\s*(sudo\s+)?(sh|bash|zsh|dash|ksh|fish|python3?|node|perl|ruby|php)\b/,
  /\b(sh|bash|zsh|dash|ksh)\s+(-s\s+)?<\(\s*(curl|wget)\b/,
  /\b(sh|bash|zsh|dash|ksh)\s+-c\s+["']?\$\(\s*(curl|wget)\b/,
  /\b(iwr|irm|Invoke-WebRequest|Invoke-RestMethod)\b[^\n|]*\|\s*(iex|Invoke-Expression)\b/i,
  /\b(iex|Invoke-Expression)\b[^\n]*\b(iwr|irm|Invoke-WebRequest|Invoke-RestMethod|DownloadString)\b/i,
];

interface Installer {
  pattern: RegExp;
  /** `undefined`: the manifest has no way to declare what it installs. */
  ecosystem: Ecosystem | undefined;
}

const INSTALLERS: readonly Installer[] = [
  { pattern: /\b(?:npm|pnpm|yarn|bun)\s+(?:add|install|i)\b([^\n;&|`)]*)/g, ecosystem: 'npm' },
  { pattern: /\bcargo\s+(?:add|install)\b([^\n;&|`)]*)/g, ecosystem: 'cargo' },
  { pattern: /\bgo\s+(?:install|get)\b([^\n;&|`)]*)/g, ecosystem: 'go' },
  { pattern: /\b(?:pip3?|pipx|uv\s+pip|gem|brew)\s+install\b([^\n;&|`)]*)/g, ecosystem: undefined },
  {
    pattern: /\b(?:apt|apt-get|dnf|yum|apk)\s+(?:install|add)\b([^\n;&|`)]*)/g,
    ecosystem: undefined,
  },
];

/** The packages an install command names: words that look like package specs, flags skipped. */
function packagesIn(args: string): string[] {
  const out: string[] = [];
  for (const raw of args.trim().split(/\s+/)) {
    const word = raw.replace(/[.,:]+$/, '');
    if (word === '' || word.startsWith('-')) continue;
    if (!/^@?[A-Za-z0-9][\w.\-/]*(@[\w.\-^~<>=*]+)?$/.test(word)) break;
    out.push(word);
    if (word !== raw) break;
  }
  return out;
}

function packageName(spec: string): string {
  const at = spec.indexOf('@', spec.startsWith('@') ? 1 : 0);
  return at === -1 ? spec : spec.slice(0, at);
}

/** The markdown files of a part's intent that a model reads: instructions, rules, agents, commands, skills. */
function markdownOf(ctx: Context, part: Part): string[] {
  const intent = intentOf(ctx.manifest, part);
  const files = [
    ...(intent.instructions ?? []),
    ...(intent.rules ?? []),
    ...(intent.agents ?? []),
    ...(intent.commands ?? []),
  ];
  for (const skill of intent.skills ?? []) {
    const dir = skill.endsWith('/') ? skill : `${skill}/`;
    for (const path of ctx.source.keys()) {
      if (path.startsWith(dir) && path.endsWith('.md')) files.push(path);
    }
  }
  return files;
}

export function checkInstructions(ctx: Context): void {
  const { manifest, issues } = ctx;

  // Rules count with the instructions: the agents-md adapter writes them into AGENTS.md too.
  const budgeted = new Set<string>();
  for (const part of PARTS) {
    const intent = intentOf(manifest, part);
    for (const path of [...(intent.instructions ?? []), ...(intent.rules ?? [])])
      budgeted.add(path);
  }
  let total = 0;
  for (const path of budgeted) {
    const text = ctx.text(path);
    if (text !== undefined) total += lineCount(withoutFrontMatter(text));
  }
  if (total > INSTRUCTION_BUDGET) {
    issues.error(
      'instruction-budget',
      `The instruction sections and rules have ${total} lines in all, over the budget of ${INSTRUCTION_BUDGET}; keep only facts the model lacks and project commands.`,
      { file: 'harness.json' },
    );
  }

  const declared = new Map<Ecosystem, Set<string>>();
  for (const part of PARTS) {
    for (const [ecosystem, groups] of Object.entries(manifest.dependencies?.[part] ?? {})) {
      const names = declared.get(ecosystem as Ecosystem) ?? new Set<string>();
      for (const map of [groups?.prod ?? {}, groups?.dev ?? {}]) {
        for (const name of Object.keys(map)) names.add(name);
      }
      declared.set(ecosystem as Ecosystem, names);
    }
  }

  const files = new Set(PARTS.flatMap((part) => markdownOf(ctx, part)));
  for (const file of files) {
    const text = ctx.text(file);
    if (text === undefined) continue;

    const prose = blankCode(text);
    for (const match of prose.matchAll(EXTERNAL_IMPORT)) {
      const index = match.index + (match[1]?.length ?? 0);
      issues.error(
        'instruction-import',
        'imports a file from outside the repository with @; instructions may only import files the harness writes.',
        { file, ...positionOf(text, index) },
      );
    }

    for (const pattern of FETCH_AND_RUN) {
      const match = pattern.exec(text);
      if (match !== null) {
        issues.error(
          'instruction-fetch-run',
          'tells the agent to download a script and run it; a harness declares what runs instead.',
          { file, ...positionOf(text, match.index) },
        );
      }
    }

    for (const installer of INSTALLERS) {
      for (const match of text.matchAll(installer.pattern)) {
        const at = { file, ...positionOf(text, match.index) };
        for (const spec of packagesIn(match[1] ?? '')) {
          const name = packageName(spec);
          if (installer.ecosystem === undefined) {
            issues.error(
              'instruction-install',
              `tells the agent to install "${name}", which a harness cannot declare; install it through a declared dependency or leave it out.`,
              at,
            );
          } else if (!declared.get(installer.ecosystem)?.has(name)) {
            issues.error(
              'instruction-install',
              `tells the agent to install "${name}", which harness.json does not declare under dependencies.${installer.ecosystem}.`,
              at,
            );
          }
        }
      }
    }
  }
}
