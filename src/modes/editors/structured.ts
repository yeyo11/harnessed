/**
 * Edits of structured files for the `keys` and `extends` modes, with the safety net spike S1
 * recommends: after every edit both texts are parsed, and the new one must hold exactly the old
 * values with the one intended change. Anything else (a library bug, an odd file) throws before a
 * byte is written.
 */

import { structuredFormatFor } from '../../format/markers.js';
import { valuesEqual } from '../../lock/hash.js';
import { pointerSegments } from '../../validate/modes.js';
import { jsonEditor } from './json.js';
import { detectEol, splitBom } from './text.js';
import { tomlEditor } from './toml.js';
import type { Editor, Path } from './types.js';
import { yamlEditor } from './yaml.js';

export type { Path } from './types.js';

export type EditOp =
  | { kind: 'set'; path: Path; value: unknown }
  | { kind: 'remove'; path: Path }
  | { kind: 'append'; path: Path; value: unknown }
  | { kind: 'removeAt'; path: Path; index: number };

export class EditError extends Error {
  override readonly name = 'EditError';
}

const EDITORS = { json: jsonEditor, yaml: yamlEditor, toml: tomlEditor } as const;

export function editorFor(file: string): Editor | undefined {
  const format = structuredFormatFor(file);
  return format === undefined ? undefined : EDITORS[format];
}

function requireEditor(file: string): Editor {
  const editor = editorFor(file);
  if (editor === undefined) throw new EditError(`${file} is not a JSON, YAML or TOML file.`);
  return editor;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A pointer as a path of object keys. */
export function pointerPath(pointer: string): Path {
  return pointerSegments(pointer);
}

export function pathPointer(path: Path): string {
  return path.map((key) => `/${key.replaceAll('~', '~0').replaceAll('/', '~1')}`).join('');
}

/** The parsed value of a structured file; an empty document is an empty object. */
export function parseStructured(file: string, text: string): unknown {
  const editor = requireEditor(file);
  const { body } = splitBom(text);
  if (body.trim() === '') return {};
  try {
    return editor.parse(body) ?? {};
  } catch (error) {
    throw new EditError(`${file} cannot be read: ${message(error)}.`);
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Date)
  );
}

export type Lookup =
  | { found: true; value: unknown }
  /** `blocked`: a parent on the way is not an object, so the key cannot be set without replacing it. */
  | { found: false; blocked: boolean; depth: number };

/** The value at a path; `depth` is how many keys of the path exist. */
export function lookup(root: unknown, path: Path): Lookup {
  let current = root;
  for (const [depth, key] of path.entries()) {
    if (!isRecord(current)) return { found: false, blocked: true, depth };
    if (!Object.hasOwn(current, key)) return { found: false, blocked: false, depth };
    current = current[key];
  }
  return { found: true, value: current };
}

function updated(node: unknown, path: Path, change: (value: unknown) => unknown): unknown {
  const [key, ...rest] = path;
  if (key === undefined) return change(node);
  const record = node === undefined ? {} : node;
  if (!isRecord(record)) throw new EditError('a parent of the key is not an object');
  const copy: Record<string, unknown> = { ...record };
  const value = updated(record[key], rest, change);
  if (value === undefined) delete copy[key];
  else copy[key] = value;
  return copy;
}

function expectedAfter(root: unknown, op: EditOp): unknown {
  switch (op.kind) {
    case 'set':
      return updated(root, op.path, () => op.value);
    case 'remove':
      return updated(root, op.path, () => undefined);
    case 'append':
      return updated(root, op.path, (value) => [...(value as unknown[]), op.value]);
    case 'removeAt':
      return updated(root, op.path, (value) =>
        (value as unknown[]).filter((_, index) => index !== op.index),
      );
  }
}

function describe(op: EditOp): string {
  const where = pathPointer(op.path);
  switch (op.kind) {
    case 'set':
      return `setting ${where}`;
    case 'remove':
      return `removing ${where}`;
    case 'append':
      return `adding an entry to ${where}`;
    case 'removeAt':
      return `removing an entry from ${where}`;
  }
}

/** Applies one edit to a structured file's text, keeping its format, and checks the result. */
export function editStructured(file: string, text: string, op: EditOp): string {
  const editor = requireEditor(file);
  const { bom, body } = splitBom(text);
  // An empty file is an empty document; JSON has no text for one, so it is created.
  let source = body.trim() === '' ? editor.empty(detectEol(body)) : body;
  let before: unknown;
  try {
    before = editor.parse(source);
  } catch (error) {
    throw new EditError(`${file} cannot be read: ${message(error)}.`);
  }
  if (before === undefined || before === null) {
    source = editor.empty(detectEol(body));
    before = {};
  }
  if (op.kind === 'append' || op.kind === 'removeAt') {
    const target = lookup(before, op.path);
    if (!target.found || !Array.isArray(target.value)) {
      throw new EditError(`${file} has no array at ${pathPointer(op.path)}.`);
    }
  }
  let expected: unknown;
  try {
    expected = expectedAfter(before, op);
  } catch (error) {
    throw new EditError(`${describe(op)} in ${file} is not possible: ${message(error)}.`);
  }
  let out: string;
  let after: unknown;
  try {
    out = editorEdit(editor, source, op);
    after = editor.parse(out) ?? {};
  } catch (error) {
    throw new EditError(`${describe(op)} in ${file} failed: ${message(error)}.`);
  }
  if (!valuesEqual(expected, after)) {
    throw new EditError(
      `${describe(op)} in ${file} would have changed other values of the file, so nothing was written. Edit it by hand.`,
    );
  }
  return bom + out;
}

function editorEdit(editor: Editor, text: string, op: EditOp): string {
  switch (op.kind) {
    case 'set':
      return editor.set(text, op.path, op.value);
    case 'remove':
      return editor.remove(text, op.path);
    case 'append':
      return editor.append(text, op.path, op.value);
    case 'removeAt':
      return editor.removeAt(text, op.path, op.index);
  }
}
