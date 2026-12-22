import { readFileSync } from 'node:fs';
import { Ajv2020, type ErrorObject, type ValidateFunction } from 'ajv/dist/2020.js';
import type { HarnessManifest, LibraryIndex, PermissionsManifest } from './types.js';

export type SchemaName = 'harness' | 'permissions' | 'index';

/** The JSON Schemas ship in the package's schema/ directory, two levels above this module. */
export function schemaUrl(name: SchemaName): URL {
  return new URL(`../../schema/${name}.schema.json`, import.meta.url);
}

let ajv: Ajv2020 | undefined;
const compiled = new Map<SchemaName, ValidateFunction>();

function validator(name: SchemaName): ValidateFunction {
  const cached = compiled.get(name);
  if (cached !== undefined) return cached;
  ajv ??= new Ajv2020({
    allErrors: true,
    strict: true,
    strictRequired: false,
    allowUnionTypes: true,
  });
  const schema: unknown = JSON.parse(readFileSync(schemaUrl(name), 'utf8'));
  if (typeof schema !== 'object' || schema === null) {
    throw new Error(`The ${name} schema is not a JSON object.`);
  }
  const compiledSchema = ajv.compile(schema);
  compiled.set(name, compiledSchema);
  return compiledSchema;
}

export interface SchemaProblem {
  /** JSON Pointer of the offending value, `` for the whole document. */
  pointer: string;
  message: string;
}

function describe(error: ErrorObject): string {
  const params: Record<string, unknown> = error.params;
  switch (error.keyword) {
    case 'additionalProperties':
      return `has an unknown property "${String(params.additionalProperty)}"`;
    case 'required':
      return `is missing the required property "${String(params.missingProperty)}"`;
    case 'enum': {
      const allowed = Array.isArray(params.allowedValues) ? params.allowedValues : [];
      return `must be one of: ${allowed.map((v) => JSON.stringify(v)).join(', ')}`;
    }
    case 'const':
      return `must be ${JSON.stringify(params.allowedValue)}`;
    case 'pattern':
      return 'has a value in the wrong form';
    case 'propertyNames':
      return `has a property name in the wrong form ("${String(params.propertyName)}")`;
    case 'oneOf':
    case 'anyOf':
      return 'matches none of the allowed shapes';
    case 'not':
      return 'has a property that its mode does not allow';
    default:
      return error.message ?? 'is not valid';
  }
}

/**
 * Plain-English problems, one per offending value. Ajv reports every failed branch of a `oneOf`, so
 * errors under a path that already has a shape error are dropped: the shape error says it all.
 */
function problems(errors: readonly ErrorObject[] | null | undefined): SchemaProblem[] {
  if (errors === null || errors === undefined) return [];
  const shapeFailures = errors
    .filter((e) => e.keyword === 'oneOf' || e.keyword === 'anyOf')
    .map((e) => e.instancePath);
  const seen = new Set<string>();
  const out: SchemaProblem[] = [];
  for (const error of errors) {
    // `if` only says which branch failed; the branch's own error follows it.
    if (error.keyword === 'if') continue;
    const underShape = shapeFailures.some(
      (path) =>
        error.keyword !== 'oneOf' &&
        error.keyword !== 'anyOf' &&
        (error.instancePath === path || error.instancePath.startsWith(`${path}/`)),
    );
    if (underShape) continue;
    const message = describe(error);
    const key = `${error.instancePath}\u0000${message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ pointer: error.instancePath, message });
  }
  return out;
}

export type SchemaResult<T> = { ok: true; value: T } | { ok: false; problems: SchemaProblem[] };

function check<T>(name: SchemaName, data: unknown): SchemaResult<T> {
  const validate = validator(name);
  if (validate(data)) return { ok: true, value: data as T };
  return { ok: false, problems: problems(validate.errors) };
}

export function checkManifestSchema(data: unknown): SchemaResult<HarnessManifest> {
  return check<HarnessManifest>('harness', data);
}

export function checkPermissionsSchema(data: unknown): SchemaResult<PermissionsManifest> {
  return check<PermissionsManifest>('permissions', data);
}

export function checkIndexSchema(data: unknown): SchemaResult<LibraryIndex> {
  return check<LibraryIndex>('index', data);
}
