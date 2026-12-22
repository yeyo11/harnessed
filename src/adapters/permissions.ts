/**
 * Permission rules (docs/plan.md, section 5): `deny` takes command patterns, `allow` only named
 * commands. The intent may give a rule in Claude Code's own form (`Bash(pnpm test)`, `Read(./.env)`)
 * or as a bare command (`pnpm test`), which is a `Bash` rule.
 */

const TOOL_RULE = /^([A-Z][A-Za-z0-9_]*)(?:\(([\s\S]*)\))?$/;

/** Characters that would let one "named command" chain, redirect or substitute another. */
const SHELL_SYNTAX = /[;&|<>$`\\\n\r]/;

export interface ToolRule {
  tool: string;
  /** What is inside the parentheses; `undefined` for a bare tool name. */
  spec: string | undefined;
}

export function parseToolRule(rule: string): ToolRule | undefined {
  const match = TOOL_RULE.exec(rule);
  if (match === null) return undefined;
  return { tool: match[1] ?? '', spec: match[2] };
}

/** The rule as Claude Code writes it. */
export function toToolRule(pattern: string): string {
  const trimmed = pattern.trim();
  return parseToolRule(trimmed) === undefined ? `Bash(${trimmed})` : trimmed;
}

/** Why an allow rule is refused, or `undefined` when it names one command. */
export function allowProblem(rule: string): string | undefined {
  const parsed = parseToolRule(rule);
  if (parsed === undefined || parsed.tool !== 'Bash' || parsed.spec === undefined) {
    return `"${rule}" is not a named command; allow rules may only name one shell command, as Bash(<command>).`;
  }
  const spec = parsed.spec.trim();
  if (spec === '') return `"${rule}" names no command.`;
  if (spec.includes('*')) {
    return `"${rule}" has a wildcard; allow rules may only name one command, never a pattern.`;
  }
  if (SHELL_SYNTAX.test(spec)) {
    return `"${rule}" has shell syntax (; & | < > $ \` or \\) that could run another command.`;
  }
  return undefined;
}

/**
 * The entries of a skill's `allowed-tools`: a list, or one string separated by commas or spaces
 * (parentheses keep `Bash(git status)` whole).
 */
export function allowedToolsEntries(value: unknown): string[] | undefined {
  if (Array.isArray(value)) {
    return value.every((v) => typeof v === 'string') ? value.map((v) => v.trim()) : undefined;
  }
  if (typeof value !== 'string') return undefined;
  const out: string[] = [];
  let depth = 0;
  let current = '';
  for (const char of value) {
    if (char === '(') depth += 1;
    if (char === ')') depth = Math.max(0, depth - 1);
    if (depth === 0 && (char === ',' || /\s/.test(char))) {
      if (current !== '') out.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  if (current !== '') out.push(current);
  return out;
}

/**
 * Why an `allowed-tools` entry is refused: it widens what runs without asking while the skill is
 * active, so shell access follows the allow rule, and no entry may be a wildcard.
 */
export function allowedToolProblem(entry: string): string | undefined {
  const parsed = parseToolRule(entry);
  if (parsed?.tool === 'Bash') return allowProblem(entry);
  if (entry.includes('*')) {
    return `"${entry}" has a wildcard; allowed-tools may only name tools and single commands.`;
  }
  return undefined;
}
