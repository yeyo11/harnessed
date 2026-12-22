/**
 * A reader for the little of TOML that workspace and stack detection needs from `Cargo.toml`: the
 * `[workspace]` member lists, the package name and the names of the dependencies. It is not a TOML
 * parser: it splits a document into tables and `key = raw value` entries and extracts strings and
 * arrays of strings from the raw values. Spike S1 picks the TOML editor that `keys` needs; once it
 * is in the package this can be replaced by its parser without changing the callers.
 */

export interface TomlEntry {
  /** The table the entry sits in: `[dependencies.foo]` is `['dependencies', 'foo']`. */
  table: string[];
  /** The key, dotted keys split: `foo.workspace = true` is `['foo', 'workspace']`. */
  key: string[];
  /** The value as written, comments removed, line breaks inside arrays turned into spaces. */
  raw: string;
}

export interface TomlScan {
  /** Every `[table]` and `[[table]]` header, in order. */
  tables: string[][];
  entries: TomlEntry[];
}

const BARE_KEY = /[A-Za-z0-9_-]/;

function isSpace(c: string | undefined): boolean {
  return c === ' ' || c === '\t' || c === '\r';
}

function skipSpaces(text: string, from: number): number {
  let i = from;
  while (isSpace(text[i])) i++;
  return i;
}

function skipLine(text: string, from: number): number {
  const end = text.indexOf('\n', from);
  return end === -1 ? text.length : end + 1;
}

/** The end of the string literal that starts at `from` (one past its closing quote). */
function quotedEnd(text: string, from: number): number {
  const quote = text[from] ?? '"';
  const multi = text.startsWith(quote.repeat(3), from);
  const delimiter = multi ? quote.repeat(3) : quote;
  let i = from + delimiter.length;
  while (i < text.length) {
    if (quote === '"' && text[i] === '\\') {
      i += 2;
    } else if (text.startsWith(delimiter, i)) {
      return i + delimiter.length;
    } else if (!multi && text[i] === '\n') {
      return i;
    } else {
      i++;
    }
  }
  return text.length;
}

const ESCAPES: Record<string, string> = { n: '\n', t: '\t', r: '\r', '"': '"', '\\': '\\' };

/** The value of a quoted string as written in `raw` (single or triple quotes, either kind). */
function decodeQuoted(raw: string): string {
  const quote = raw[0] ?? '"';
  const width = raw.startsWith(quote.repeat(3)) ? 3 : 1;
  const closed = raw.length >= 2 * width && raw.endsWith(quote.repeat(width));
  const body = raw.slice(width, closed ? raw.length - width : raw.length);
  if (quote === "'") return body;
  return body.replaceAll(/\\(u[0-9A-Fa-f]{4}|.)/g, (_, seq: string) => {
    if (seq.length === 5) return String.fromCharCode(Number.parseInt(seq.slice(1), 16));
    return ESCAPES[seq] ?? seq;
  });
}

/** A possibly dotted, possibly quoted key; `undefined` when the text is not a key. */
function readKey(text: string, from: number): { key: string[]; next: number } | undefined {
  const key: string[] = [];
  let i = from;
  for (;;) {
    i = skipSpaces(text, i);
    const c = text[i];
    if (c === '"' || c === "'") {
      const end = quotedEnd(text, i);
      key.push(decodeQuoted(text.slice(i, end)));
      i = end;
    } else {
      const start = i;
      while (BARE_KEY.test(text[i] ?? '')) i++;
      if (i === start) return undefined;
      key.push(text.slice(start, i));
    }
    i = skipSpaces(text, i);
    if (text[i] !== '.') return { key, next: i };
    i++;
  }
}

/** The raw value that starts at `from`: it ends at the line's end unless a bracket is still open. */
function readValue(text: string, from: number): { raw: string; next: number } {
  let i = from;
  let depth = 0;
  let raw = '';
  while (i < text.length) {
    const c = text[i] ?? '';
    if (c === '"' || c === "'") {
      const end = quotedEnd(text, i);
      raw += text.slice(i, end);
      i = end;
      continue;
    }
    if (c === '#') {
      i = text.indexOf('\n', i);
      if (i === -1) i = text.length;
      continue;
    }
    if (c === '\n') {
      if (depth <= 0) break;
      raw += ' ';
    } else {
      if (c === '[' || c === '{') depth++;
      if (c === ']' || c === '}') depth--;
      raw += c;
    }
    i++;
  }
  return { raw: raw.trim(), next: i };
}

export function scanToml(text: string): TomlScan {
  const tables: string[][] = [];
  const entries: TomlEntry[] = [];
  let table: string[] = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i] ?? '';
    if (c === '\n' || isSpace(c)) {
      i++;
    } else if (c === '#') {
      i = skipLine(text, i);
    } else if (c === '[') {
      const double = text[i + 1] === '[';
      const header = readKey(text, i + (double ? 2 : 1));
      if (header === undefined || text[header.next] !== ']') {
        i = skipLine(text, i);
        continue;
      }
      table = header.key;
      tables.push(table);
      i = skipLine(text, header.next);
    } else {
      const key = readKey(text, i);
      if (key === undefined || text[key.next] !== '=') {
        i = skipLine(text, i);
        continue;
      }
      const value = readValue(text, skipSpaces(text, key.next + 1));
      entries.push({ table, key: key.key, raw: value.raw });
      i = value.next;
    }
  }
  return { tables, entries };
}

/** The string a raw value holds, or `undefined` when it is not a string. */
export function tomlString(raw: string): string | undefined {
  const c = raw[0];
  return c === '"' || c === "'" ? decodeQuoted(raw.slice(0, quotedEnd(raw, 0))) : undefined;
}

/** The strings of a raw array of strings, or `undefined` when it is anything else. */
export function tomlStrings(raw: string): string[] | undefined {
  if (!raw.startsWith('[') || !raw.endsWith(']')) return undefined;
  const out: string[] = [];
  let i = 1;
  while (i < raw.length - 1) {
    const c = raw[i] ?? '';
    if (c === '"' || c === "'") {
      const end = quotedEnd(raw, i);
      out.push(decodeQuoted(raw.slice(i, end)));
      i = end;
    } else if (c === ',' || isSpace(c)) {
      i++;
    } else {
      return undefined;
    }
  }
  return out;
}
