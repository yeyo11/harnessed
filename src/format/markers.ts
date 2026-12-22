/**
 * Section markers in the file's own comment syntax (docs/plan.md, section 1.2). Markers carry the
 * harness and the section and nothing else, so an update never has to rewrite them.
 */

export interface CommentStyle {
  open: string;
  /** Empty for line comments. */
  close: string;
}

export type CommentSyntax =
  | { kind: 'comment'; style: CommentStyle }
  /** JSON has no comments, so it can never hold a section. */
  | { kind: 'json' }
  | { kind: 'unknown' };

const HTML: CommentStyle = { open: '<!--', close: '-->' };
const HASH: CommentStyle = { open: '#', close: '' };
const SLASH: CommentStyle = { open: '//', close: '' };
const BLOCK: CommentStyle = { open: '/*', close: '*/' };

const BY_EXTENSION: Readonly<Record<string, CommentStyle>> = {
  md: HTML,
  mdx: HTML,
  html: HTML,
  htm: HTML,
  xml: HTML,
  svg: HTML,
  yaml: HASH,
  yml: HASH,
  toml: HASH,
  sh: HASH,
  bash: HASH,
  zsh: HASH,
  py: HASH,
  rb: HASH,
  pl: HASH,
  ps1: HASH,
  mk: HASH,
  conf: HASH,
  cfg: HASH,
  properties: HASH,
  dockerfile: HASH,
  js: SLASH,
  mjs: SLASH,
  cjs: SLASH,
  jsx: SLASH,
  ts: SLASH,
  mts: SLASH,
  cts: SLASH,
  tsx: SLASH,
  jsonc: SLASH,
  json5: SLASH,
  go: SLASH,
  rs: SLASH,
  java: SLASH,
  kt: SLASH,
  kts: SLASH,
  swift: SLASH,
  c: SLASH,
  h: SLASH,
  cc: SLASH,
  cpp: SLASH,
  hpp: SLASH,
  cs: SLASH,
  scss: SLASH,
  less: SLASH,
  css: BLOCK,
};

/** Files known by their whole name, most of them dotfiles with no extension. */
const BY_NAME: Readonly<Record<string, CommentStyle>> = {
  '.gitignore': HASH,
  '.gitattributes': HASH,
  '.dockerignore': HASH,
  '.npmignore': HASH,
  '.prettierignore': HASH,
  '.eslintignore': HASH,
  '.editorconfig': HASH,
  '.npmrc': HASH,
  '.env': HASH,
  '.env.example': HASH,
  '.tool-versions': HASH,
  makefile: HASH,
  gnumakefile: HASH,
  dockerfile: HASH,
  containerfile: HASH,
  justfile: HASH,
  '.justfile': HASH,
  codeowners: HASH,
};

function baseName(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash === -1 ? path : path.slice(slash + 1);
}

/** The comment syntax of a file, from its name. */
export function commentSyntaxFor(path: string): CommentSyntax {
  const name = baseName(path).toLowerCase();
  const byName = BY_NAME[name];
  if (byName !== undefined) return { kind: 'comment', style: byName };
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return { kind: 'unknown' };
  const extension = name.slice(dot + 1);
  if (extension === 'json') return { kind: 'json' };
  const byExtension = BY_EXTENSION[extension];
  return byExtension === undefined ? { kind: 'unknown' } : { kind: 'comment', style: byExtension };
}

function wrap(style: CommentStyle, text: string): string {
  return style.close === '' ? `${style.open} ${text}` : `${style.open} ${text} ${style.close}`;
}

/** The begin and end marker lines of a section, without line endings. */
export function sectionMarkers(
  harnessId: string,
  section: string,
  style: CommentStyle,
): { begin: string; end: string } {
  const id = `${harnessId}#${section}`;
  return { begin: wrap(style, `harnessed:begin ${id}`), end: wrap(style, `harnessed:end ${id}`) };
}

/** Formats `keys` mode can edit in place (spike S1 picks the editor per format). */
export type StructuredFormat = 'json' | 'yaml' | 'toml';

export function structuredFormatFor(path: string): StructuredFormat | undefined {
  const name = baseName(path).toLowerCase();
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return undefined;
  switch (name.slice(dot + 1)) {
    case 'json':
    case 'jsonc':
    case 'json5':
      return 'json';
    case 'yaml':
    case 'yml':
      return 'yaml';
    case 'toml':
      return 'toml';
    default:
      return undefined;
  }
}
