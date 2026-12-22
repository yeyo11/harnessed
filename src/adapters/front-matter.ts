/**
 * Markdown front matter, read the way Claude Code and the Agent Skills format read it: a YAML
 * mapping between two `---` lines at the very start of the file.
 */

import { parse } from 'yaml';
import { isRecord } from '../modes/editors/structured.js';

const FRONT_MATTER = /^---\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/;

export type FrontMatter =
  | { ok: true; data: Record<string, unknown>; body: string; present: boolean }
  | { ok: false; reason: string };

export function readFrontMatter(text: string): FrontMatter {
  const match = FRONT_MATTER.exec(text);
  if (match === null) return { ok: true, data: {}, body: text, present: false };
  const body = text.slice(match[0].length);
  let data: unknown;
  try {
    data = parse(match[1] ?? '');
  } catch (error) {
    const why = error instanceof Error ? error.message.split('\n')[0] : String(error);
    return { ok: false, reason: `its front matter is not valid YAML (${why})` };
  }
  if (data === null || data === undefined) return { ok: true, data: {}, body, present: true };
  if (!isRecord(data)) return { ok: false, reason: 'its front matter is not a mapping' };
  return { ok: true, data, body, present: true };
}

/** The keys of `data` outside `allowed`, sorted. */
export function unknownKeys(data: Record<string, unknown>, allowed: readonly string[]): string[] {
  return Object.keys(data)
    .filter((key) => !allowed.includes(key))
    .sort();
}

/** A string or a list of strings, as front matter lists are written either way. */
export function stringList(value: unknown): string[] | undefined {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value) && value.every((v) => typeof v === 'string')) return value;
  return undefined;
}
