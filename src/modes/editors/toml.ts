/**
 * TOML through `@decimalturn/toml-patch` (spike S1): it diffs a changed object against the document
 * and rewrites only what differs. New keys land at the end of their table.
 */

import { parse, patch } from '@decimalturn/toml-patch';
import type { Editor, Path } from './types.js';

type Table = Record<string, unknown>;

function load(text: string): Table {
  try {
    return parse(text) as Table;
  } catch (error) {
    throw new Error(
      `it is not valid TOML (${error instanceof Error ? error.message.split('\n')[0] : String(error)})`,
    );
  }
}

function isTable(value: unknown): value is Table {
  return (
    typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Date)
  );
}

function container(root: Table, path: Path, create: boolean): Table {
  let current = root;
  for (const key of path) {
    const next = current[key];
    if (isTable(next)) {
      current = next;
    } else if (next === undefined && create) {
      const table: Table = {};
      current[key] = table;
      current = table;
    } else {
      throw new Error(`"${key}" is not a table`);
    }
  }
  return current;
}

function last(path: Path): string {
  const key = path.at(-1);
  if (key === undefined) throw new Error('an empty path names the whole file');
  return key;
}

function array(root: Table, path: Path): unknown[] {
  const value = container(root, path.slice(0, -1), false)[last(path)];
  if (!Array.isArray(value)) throw new Error(`there is no array at ${path.join('.')}`);
  return value;
}

export const tomlEditor: Editor = {
  parse: load,

  empty() {
    return '';
  },

  set(text, path, value) {
    const root = load(text);
    container(root, path.slice(0, -1), true)[last(path)] = value;
    // Tables the path creates become `[a.b]` sections, as Cargo.toml writes them; the value's own
    // tables stay inline, as a dependency's `{ version = … }` does.
    return patch(text, root, { inlineTableStart: Math.max(1, path.length - 1) });
  },

  remove(text, path) {
    const root = load(text);
    delete container(root, path.slice(0, -1), false)[last(path)];
    return patch(text, root);
  },

  append(text, path, value) {
    const root = load(text);
    array(root, path).push(value);
    return patch(text, root);
  },

  removeAt(text, path, index) {
    const root = load(text);
    array(root, path).splice(index, 1);
    return patch(text, root);
  },
};
