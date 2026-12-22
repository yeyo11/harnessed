import { parse as parseYaml } from 'yaml';
import { commentSyntaxFor, structuredFormatFor } from '../format/markers.js';
import { type Context, fileEntries, partsInScope, sourcePath } from './context.js';

export function decodePointerSegment(segment: string): string {
  return segment.replaceAll('~1', '/').replaceAll('~0', '~');
}

export function pointerSegments(pointer: string): string[] {
  return pointer === '' ? [] : pointer.slice(1).split('/').map(decodePointerSegment);
}

export type Resolved = { found: true; value: unknown } | { found: false };

export function resolvePointer(document: unknown, pointer: string): Resolved {
  let current: unknown = document;
  for (const segment of pointerSegments(pointer)) {
    if (Array.isArray(current)) {
      if (!/^(0|[1-9]\d*)$/.test(segment)) return { found: false };
      const index = Number(segment);
      if (index >= current.length) return { found: false };
      current = current[index];
    } else if (typeof current === 'object' && current !== null && Object.hasOwn(current, segment)) {
      current = (current as Record<string, unknown>)[segment];
    } else {
      return { found: false };
    }
  }
  return { found: true, value: current };
}

export type Structured = { ok: true; value: unknown } | { ok: false; reason: string };

/**
 * A structured file of the harness, parsed. The harness's own copy must be plain JSON or YAML even
 * where the destination allows comments: it only carries values. TOML has no parser here (spike S1
 * picks one), so TOML values are not read.
 */
export function readStructured(ctx: Context, file: string): Structured | undefined {
  const format = structuredFormatFor(file);
  const text = ctx.text(file);
  if (format === undefined || format === 'toml' || text === undefined) return undefined;
  try {
    return {
      ok: true,
      value: format === 'json' ? JSON.parse(text) : parseYaml(text, { logLevel: 'silent' }),
    };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

export function checkModes(ctx: Context): void {
  const { manifest, issues } = ctx;
  for (const part of partsInScope(manifest)) {
    for (const entry of fileEntries(manifest, part)) {
      if (entry.mode === 'section') {
        const syntax = commentSyntaxFor(entry.path);
        if (syntax.kind === 'json') {
          issues.error(
            'section-in-json',
            `files.${part} "${entry.path}" is a section, but JSON has no comments to hold its markers; use mode "keys".`,
            { file: 'harness.json' },
          );
        } else if (syntax.kind === 'unknown') {
          issues.error(
            'section-unknown-format',
            `files.${part} "${entry.path}" is a section, but its comment syntax is unknown, so its markers cannot be written.`,
            { file: 'harness.json' },
          );
        }
      }
      if (entry.mode === 'keys') {
        if (structuredFormatFor(entry.path) === undefined) {
          issues.error(
            'keys-unknown-format',
            `files.${part} "${entry.path}" uses mode "keys", which needs a JSON, YAML or TOML file.`,
            { file: 'harness.json' },
          );
          continue;
        }
        const file = sourcePath(part, entry.path);
        const parsed = readStructured(ctx, file);
        if (parsed === undefined) continue;
        if (!parsed.ok) {
          issues.error('unreadable', `cannot be parsed: ${parsed.reason}`, { file });
          continue;
        }
        for (const pointer of entry.keys ?? []) {
          if (!resolvePointer(parsed.value, pointer).found) {
            issues.error(
              'keys-missing-value',
              `has no value at "${pointer}", which harness.json lists as an owned key.`,
              { file },
            );
          }
        }
      }
    }
  }
}
