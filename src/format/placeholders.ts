/**
 * The one token form, `{{h:name}}` (docs/plan.md, section 1.3). The renderer and validate share this
 * scanner so that what validate accepts is exactly what the renderer fills.
 */

/** Names the engine fills; `package.*` exist only where a package is the target. */
export const BUILT_INS: readonly string[] = [
  'project.name',
  'package.name',
  'package.path',
  'package.rootRel',
  'pm',
  'pm.run',
  'pm.exec',
];

/** Built-ins that have no single value in a root part, which serves every package at once. */
export const PACKAGE_BUILT_INS: readonly string[] = [
  'package.name',
  'package.path',
  'package.rootRel',
];

const OPEN = '{{h:';
const NAME = /^[A-Za-z][A-Za-z0-9]*(?:\.[A-Za-z][A-Za-z0-9]*)*$/;
/** Longest name worth looking at before deciding a token is malformed. */
const MAX_TOKEN = 128;

export interface PlaceholderToken {
  /** The text between `{{h:` and `}}`, or what follows `{{h:` on its line when malformed. */
  name: string;
  /** Offset of `{{h:` in the text. */
  index: number;
  length: number;
  /** False when `{{h:` is not followed by a valid name and `}}`. */
  wellFormed: boolean;
}

/** Every `{{h:` in the text, well-formed or not. Anything without the `h:` prefix is not a token. */
export function scanPlaceholders(text: string): PlaceholderToken[] {
  const tokens: PlaceholderToken[] = [];
  let from = 0;
  for (;;) {
    const index = text.indexOf(OPEN, from);
    if (index === -1) return tokens;
    const start = index + OPEN.length;
    const close = text.indexOf('}}', start);
    const lineEnd = text.indexOf('\n', start);
    const name = close === -1 ? '' : text.slice(start, close);
    const closedOnLine = close !== -1 && (lineEnd === -1 || close < lineEnd);
    if (closedOnLine && name.length <= MAX_TOKEN && NAME.test(name)) {
      tokens.push({ name, index, length: close + 2 - index, wellFormed: true });
      from = close + 2;
    } else {
      const end = lineEnd === -1 ? text.length : lineEnd;
      const shown = text.slice(start, Math.min(end, start + 40));
      tokens.push({ name: shown, index, length: OPEN.length, wellFormed: false });
      from = start;
    }
  }
}

/**
 * The text with every well-formed token replaced by a neutral word. Placeholders are filled before
 * a file is used, but `run: {{h:pm}} install` is not valid YAML as it is (a plain scalar may not
 * start with `{`), so checks that parse a template parse this instead.
 */
export function neutralizePlaceholders(text: string): string {
  let out = '';
  let from = 0;
  for (const token of scanPlaceholders(text)) {
    if (!token.wellFormed) continue;
    out += `${text.slice(from, token.index)}h-placeholder`;
    from = token.index + token.length;
  }
  return out + text.slice(from);
}
