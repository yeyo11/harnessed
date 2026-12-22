import { parse as parseToml } from '@decimalturn/toml-patch';
import { parse as parseJsonc } from 'jsonc-parser';
import { parseAllDocuments } from 'yaml';
import { readFrontMatter } from '../adapters/front-matter.js';
import { neutralizePlaceholders } from '../format/placeholders.js';
import type { HarnessSource } from '../format/types.js';
import { describeHiddenChar, findHiddenText } from './hidden-text.js';
import type { Issues } from './issues.js';

/** Enough to locate the problem; a file full of hidden characters needs no thousand lines. */
const PER_FILE = 10;

/** Every string a parsed JSON or YAML value holds, keys included. */
function* strings(value: unknown): Generator<string> {
  if (typeof value === 'string') {
    yield value;
  } else if (Array.isArray(value)) {
    for (const item of value) yield* strings(item);
  } else if (typeof value === 'object' && value !== null) {
    for (const [key, item] of Object.entries(value)) {
      yield key;
      yield* strings(item);
    }
  }
}

/**
 * Escapes hide characters from a scan of the raw text: `"\u200b"` in JSON, YAML or TOML is six
 * visible characters on disk and a zero-width space once parsed. So structured files are also
 * scanned after parsing. JSON is read the tolerant way (comments, trailing commas: `tsconfig.json`
 * and tool settings are often JSONC), so a comment cannot make the whole file skip this scan.
 */
function parsedStrings(path: string, text: string): Iterable<string> {
  const lower = path.toLowerCase();
  try {
    if (lower.endsWith('.json') || lower.endsWith('.jsonc')) {
      return strings(parseJsonc(text, [], { allowTrailingComma: true }));
    }
    if (lower.endsWith('.toml')) return strings(parseToml(neutralizePlaceholders(text)));
    if (lower.endsWith('.yaml') || lower.endsWith('.yml')) {
      const docs = parseAllDocuments(neutralizePlaceholders(text), { logLevel: 'silent' });
      return strings(docs.map((doc) => doc.toJS({ maxAliasCount: 100 })));
    }
    // A skill's or an agent's front matter is YAML the agent reads (its description decides when
    // the skill loads), so its escapes count too.
    if (lower.endsWith('.md')) {
      const fm = readFrontMatter(neutralizePlaceholders(text));
      return fm.ok ? strings(fm.data) : [];
    }
  } catch {
    return [];
  }
  return [];
}

export function checkHiddenText(
  source: HarnessSource,
  text: (path: string) => string | undefined,
  issues: Issues,
): void {
  for (const path of source.keys()) {
    const inName = findHiddenText(path, 1)[0];
    if (inName !== undefined) {
      issues.error('hidden-text', `The path contains ${describeHiddenChar(inName)}.`, {
        file: path,
      });
    }
    const content = text(path);
    if (content === undefined) continue;
    const found = findHiddenText(content, PER_FILE);
    for (const char of found) {
      issues.error('hidden-text', `contains ${describeHiddenChar(char)}.`, {
        file: path,
        line: char.line,
        column: char.column,
      });
    }
    if (found.length > 0) continue;
    for (const value of parsedStrings(path, content)) {
      const escaped = findHiddenText(value, 1)[0];
      if (escaped !== undefined) {
        issues.error(
          'hidden-text',
          `contains ${describeHiddenChar(escaped)} written as an escape sequence.`,
          { file: path },
        );
        break;
      }
    }
  }
}
