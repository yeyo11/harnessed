/**
 * The command a Claude Code hook entry runs for one neutral hook (docs/plan.md, sections 3.2 and 5).
 *
 * Claude Code reads hooks only from the settings at the directory it started in, so every hook goes
 * into the root `.claude/settings.json` and its command says where the script lives:
 * - It runs from the target's directory, so a package's script works on its package wherever the
 *   session started.
 * - An `after-edit` hook runs only when the edited file is inside the target and matches the hook's
 *   globs: the guard reads `tool_input.file_path` from the hook's JSON input and hands the path,
 *   relative to the target, to the script as `$1`. The JSON input still reaches the script on stdin.
 * - `blocking` is made exact whatever the script's own exit codes: any failure of a blocking hook
 *   exits 2 (Claude Code's "block"), any failure of another one exits 1 (shown, not blocking).
 *
 * POSIX `sh`, `sed` and `grep -E` only, so the command needs nothing a POSIX system lacks.
 */

/** Characters with a meaning in an extended regular expression, outside a bracket. */
const ERE_SPECIAL = new Set([
  '.',
  '^',
  '$',
  '+',
  '(',
  ')',
  '|',
  '{',
  '}',
  '\\',
  '[',
  ']',
  '*',
  '?',
]);

function closingBracket(glob: string, open: number): number {
  let i = open + 1;
  if (glob[i] === '!' || glob[i] === '^') i += 1;
  if (glob[i] === ']') i += 1;
  const close = glob.indexOf(']', i);
  return close;
}

function closingBrace(glob: string, open: number): number {
  let depth = 0;
  for (let i = open; i < glob.length; i += 1) {
    if (glob[i] === '{') depth += 1;
    if (glob[i] === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitAlternatives(inner: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let current = '';
  for (const char of inner) {
    if (char === '{') depth += 1;
    if (char === '}') depth -= 1;
    if (char === ',' && depth === 0) {
      out.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  out.push(current);
  return out;
}

/**
 * A glob (`*`, `**`, `?`, `[set]`, `{a,b}`, the syntax of `src/workspace/glob.ts`) as an extended
 * regular expression, unanchored. `*` and `?` stay inside one path segment; `**` crosses them.
 */
export function globToRegex(glob: string): string {
  let out = '';
  let i = 0;
  while (i < glob.length) {
    const char = glob[i] as string;
    if (glob.startsWith('**/', i)) {
      out += '(.*/)?';
      i += 3;
    } else if (glob.startsWith('**', i)) {
      out += '.*';
      i += 2;
    } else if (char === '*') {
      out += '[^/]*';
      i += 1;
    } else if (char === '?') {
      out += '[^/]';
      i += 1;
    } else if (char === '[' && closingBracket(glob, i) !== -1) {
      const close = closingBracket(glob, i);
      let set = glob.slice(i + 1, close);
      if (set.startsWith('!')) set = `^${set.slice(1)}`;
      out += `[${set}]`;
      i = close + 1;
    } else if (char === '{' && closingBrace(glob, i) !== -1) {
      const close = closingBrace(glob, i);
      out += `(${splitAlternatives(glob.slice(i + 1, close))
        .map(globToRegex)
        .join('|')})`;
      i = close + 1;
    } else {
      out += ERE_SPECIAL.has(char) ? `\\${char}` : char;
      i += 1;
    }
  }
  return out;
}

/** One anchored expression matching any of the globs. */
export function globsToRegex(globs: readonly string[]): string {
  return `^(${globs.map(globToRegex).join('|')})$`;
}

/** A word in single quotes: nothing inside is expanded. */
export function singleQuoted(text: string): string {
  return `'${text.replaceAll("'", `'\\''`)}'`;
}

/** Text for inside double quotes, where `$`, `` ` ``, `"` and `\` would otherwise act. */
export function insideDoubleQuotes(text: string): string {
  return text.replace(/[$`"\\]/g, (c) => `\\${c}`);
}

export interface HookCommandInput {
  /** Repository-relative directory the script runs from; `.` for the root. */
  target: string;
  /** The script, relative to `target`. */
  script: string;
  /** Only `after-edit` hooks know an edited file. */
  afterEdit: boolean;
  /** Target-relative globs the edited file must match; none means any file in the target. */
  globs: readonly string[];
  blocking: boolean;
}

/** Reads the edited path from the hook's JSON input; a path with an escape in it is not matched. */
const READ_FILE_PATH = `f=$(printf '%s\\n' "$i" | sed -n 's/.*"file_path" *: *"\\([^"\\\\]*\\)".*/\\1/p' | head -n 1)`;

export function hookCommand(input: HookCommandInput): string {
  const dir =
    input.target === '.'
      ? '$CLAUDE_PROJECT_DIR'
      : `$CLAUDE_PROJECT_DIR/${insideDoubleQuotes(input.target)}`;
  const failure = input.blocking ? 'exit 2' : 'exit 1';
  const script = singleQuoted(`./${input.script}`);
  const steps = ['[ -n "$CLAUDE_PROJECT_DIR" ] || exit 1'];
  if (!input.afterEdit) {
    steps.push(`cd "${dir}" && sh ${script} || ${failure}`);
    return steps.join('; ');
  }
  steps.push(
    'i=$(cat)',
    READ_FILE_PATH,
    `r=\${f#"${dir}/"}`,
    '[ -n "$f" ] && [ "$r" != "$f" ] || exit 0',
  );
  if (input.globs.length > 0) {
    steps.push(
      `printf '%s\\n' "$r" | grep -Eq ${singleQuoted(globsToRegex(input.globs))} || exit 0`,
    );
  }
  steps.push(`cd "${dir}" && printf '%s\\n' "$i" | sh ${script} "$r" || ${failure}`);
  return steps.join('; ');
}
