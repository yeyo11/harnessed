import { readHarnessDir } from '../format/load.js';
import {
  checkIndexSchema,
  checkManifestSchema,
  checkPermissionsSchema,
  type SchemaResult,
} from '../format/schemas.js';
import type {
  HarnessManifest,
  HarnessSource,
  LibraryIndex,
  PermissionsManifest,
} from '../format/types.js';
import { type Context, textReader } from './context.js';
import { checkExecutables } from './executables.js';
import { checkHiddenText } from './hidden.js';
import { describeHiddenChar, findHiddenText } from './hidden-text.js';
import { checkInstructions } from './instructions.js';
import { type Issue, Issues } from './issues.js';
import { checkModes } from './modes.js';
import { checkParams } from './params.js';
import { checkPlaceholders } from './placeholders.js';
import { checkTree } from './tree.js';

/** The manifest format versions this engine reads. */
export const SUPPORTED_SCHEMA = 1;

export interface ValidationResult {
  ok: boolean;
  errors: Issue[];
  warnings: Issue[];
  /** Present when harness.json matched its schema. */
  manifest?: HarnessManifest;
  /** Present when permissions.json matched its schema. */
  permissions?: PermissionsManifest;
}

function parseJson(
  file: string,
  text: (path: string) => string | undefined,
  source: HarnessSource,
  issues: Issues,
): { ok: true; value: unknown } | { ok: false } {
  if (!source.has(file)) {
    issues.error('unreadable', 'is missing.', { file });
    return { ok: false };
  }
  const content = text(file);
  if (content === undefined) {
    issues.error('not-text', 'must be UTF-8 text.', { file });
    return { ok: false };
  }
  try {
    return { ok: true, value: JSON.parse(content) };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    issues.error('unreadable', `is not valid JSON: ${reason}`, { file });
    return { ok: false };
  }
}

function reportSchema<T>(file: string, result: SchemaResult<T>, issues: Issues): T | undefined {
  if (result.ok) return result.value;
  for (const problem of result.problems) {
    const where = problem.pointer === '' ? 'The document' : `"${problem.pointer}"`;
    issues.error('schema', `${where} ${problem.message}.`, { file });
  }
  return undefined;
}

/**
 * Validates a harness held in memory: its format, and every refusal of docs/plan.md (undeclared files
 * and executables, unknown placeholders, sections in JSON, hidden text, the instruction budget,
 * unpinned starters and actions). Never throws on bad input; every problem is an issue.
 */
export function validateHarness(source: HarnessSource): ValidationResult {
  const issues = new Issues();
  const text = textReader(source);
  const finish = (extra: Partial<ValidationResult> = {}): ValidationResult => ({
    ok: issues.errors.length === 0,
    errors: issues.errors,
    warnings: issues.warnings,
    ...extra,
  });

  checkHiddenText(source, text, issues);

  const rawManifest = parseJson('harness.json', text, source, issues);
  const rawPermissions = parseJson('permissions.json', text, source, issues);
  if (rawManifest.ok) {
    const value = rawManifest.value;
    const schema =
      typeof value === 'object' && value !== null && 'schema' in value ? value.schema : undefined;
    if (typeof schema === 'number' && schema > SUPPORTED_SCHEMA) {
      issues.error(
        'unsupported-schema',
        `uses format version ${schema}; this engine reads version ${SUPPORTED_SCHEMA}. Update harnessed.`,
        { file: 'harness.json' },
      );
      return finish();
    }
  }
  const manifest = rawManifest.ok
    ? reportSchema('harness.json', checkManifestSchema(rawManifest.value), issues)
    : undefined;
  const permissions = rawPermissions.ok
    ? reportSchema('permissions.json', checkPermissionsSchema(rawPermissions.value), issues)
    : undefined;
  if (manifest === undefined || permissions === undefined) {
    return finish({
      ...(manifest === undefined ? {} : { manifest }),
      ...(permissions === undefined ? {} : { permissions }),
    });
  }

  const ctx: Context = { source, manifest, permissions, issues, text };
  checkTree(ctx);
  checkParams(ctx);
  checkModes(ctx);
  checkPlaceholders(ctx);
  checkExecutables(ctx);
  checkInstructions(ctx);
  return finish({ manifest, permissions });
}

/** Reads a harness directory and validates it. */
export async function validateHarnessDir(dir: string): Promise<ValidationResult> {
  return validateHarness(await readHarnessDir(dir));
}

export interface IndexValidationResult {
  ok: boolean;
  errors: Issue[];
  index?: LibraryIndex;
}

function* stringsOf(value: unknown): Generator<string> {
  if (typeof value === 'string') yield value;
  else if (Array.isArray(value)) for (const item of value) yield* stringsOf(item);
  else if (typeof value === 'object' && value !== null) {
    for (const [key, item] of Object.entries(value)) {
      yield key;
      yield* stringsOf(item);
    }
  }
}

/**
 * Validates a library's parsed index.json: its schema, that every harness belongs to the library's
 * namespace, that ids and versions are unique, and that no string hides text.
 */
export function validateIndex(data: unknown): IndexValidationResult {
  const issues = new Issues();
  const at = { file: 'index.json' };
  for (const value of stringsOf(data)) {
    const hidden = findHiddenText(value, 1)[0];
    if (hidden !== undefined) {
      issues.error('hidden-text', `contains ${describeHiddenChar(hidden)}.`, at);
      break;
    }
  }
  const index = reportSchema('index.json', checkIndexSchema(data), issues);
  if (index === undefined) return { ok: false, errors: issues.errors };

  const namespace = index.library.namespace;
  const ids = new Set<string>();
  for (const harness of index.harnesses) {
    if (!harness.id.startsWith(`${namespace}/`)) {
      issues.error(
        'index-namespace',
        `harness "${harness.id}" is not in the library's namespace "${namespace}".`,
        at,
      );
    }
    if (ids.has(harness.id)) {
      issues.error('index-duplicate', `harness "${harness.id}" is listed more than once.`, at);
    }
    ids.add(harness.id);
    const versions = new Set<string>();
    for (const version of harness.versions) {
      if (versions.has(version.version)) {
        issues.error(
          'index-duplicate',
          `harness "${harness.id}" lists version ${version.version} more than once.`,
          at,
        );
      }
      versions.add(version.version);
    }
  }
  for (const revocation of index.revoked) {
    if (!revocation.id.startsWith(`${namespace}/`)) {
      issues.error(
        'index-namespace',
        `revocation of "${revocation.id}" is not in the library's namespace "${namespace}".`,
        at,
      );
    }
  }
  return issues.errors.length === 0
    ? { ok: true, errors: [], index }
    : { ok: false, errors: issues.errors, index };
}
