/**
 * JSON and JSONC through `jsonc-parser` (spike S1): edits are text splices at offsets, so every
 * byte outside the edited value stays where it was, comments included.
 */

import {
  applyEdits,
  type FormattingOptions,
  findNodeAtLocation,
  modify,
  type Node,
  type ParseError,
  parse,
  parseTree,
  printParseErrorCode,
} from 'jsonc-parser';
import { detectEol } from './text.js';
import type { Editor, Path } from './types.js';

const PARSE_OPTIONS = { allowTrailingComma: true, disallowComments: false };

function indentUnit(text: string): string {
  const match = /\n([ \t]+)\S/.exec(text);
  if (match?.[1] === undefined) return '  ';
  return match[1].startsWith('\t') ? '\t' : match[1];
}

function formatting(text: string): FormattingOptions {
  const unit = indentUnit(text);
  return unit === '\t'
    ? { insertSpaces: false, tabSize: 1, eol: detectEol(text) }
    : { insertSpaces: true, tabSize: unit.length, eol: detectEol(text) };
}

function lineStart(text: string, offset: number): number {
  return text.lastIndexOf('\n', offset - 1) + 1;
}

function indentOfLine(text: string, offset: number): string {
  const start = lineStart(text, offset);
  return /^[ \t]*/.exec(text.slice(start))?.[0] ?? '';
}

/** Nothing but indentation sits before `offset` on its line. */
function startsLine(text: string, offset: number): boolean {
  return /^[ \t]*$/.test(text.slice(lineStart(text, offset), offset));
}

function arrayNode(text: string, path: Path): Node {
  const tree = parseTree(text, undefined, PARSE_OPTIONS);
  const node = tree === undefined ? undefined : findNodeAtLocation(tree, path);
  if (node?.type !== 'array') throw new Error(`there is no array at ${path.join('/')}`);
  return node;
}

function pretty(value: unknown, unit: string, pad: string, eol: string): string {
  return JSON.stringify(value, null, unit).replaceAll('\n', `${eol}${pad}`);
}

export const jsonEditor: Editor = {
  parse(text) {
    const errors: ParseError[] = [];
    const value: unknown = parse(text, errors, PARSE_OPTIONS);
    const [first] = errors;
    if (first !== undefined) {
      throw new Error(
        `it is not valid JSON (${printParseErrorCode(first.error)} at offset ${first.offset})`,
      );
    }
    return value;
  },

  empty(eol) {
    return `{}${eol}`;
  },

  set(text, path, value) {
    return applyEdits(text, modify(text, path, value, { formattingOptions: formatting(text) }));
  },

  remove(text, path) {
    return applyEdits(text, modify(text, path, undefined, { formattingOptions: formatting(text) }));
  },

  // `modify` re-formats the sibling entries when it inserts into an array, so entries are spliced
  // here from the parse tree's offsets (spike S1's jpAppend and jpRemoveAt).
  append(text, path, value) {
    const node = arrayNode(text, path);
    const eol = detectEol(text);
    const unit = indentUnit(text);
    const last = node.children?.at(-1);
    if (last === undefined) {
      const open = indentOfLine(text, node.offset);
      const pad = `${open}${unit}`;
      const body = `[${eol}${pad}${pretty(value, unit, pad, eol)}${eol}${open}]`;
      return text.slice(0, node.offset) + body + text.slice(node.offset + node.length);
    }
    const at = last.offset + last.length;
    if (!startsLine(text, last.offset)) {
      return `${text.slice(0, at)}, ${JSON.stringify(value)}${text.slice(at)}`;
    }
    const pad = indentOfLine(text, last.offset);
    return `${text.slice(0, at)},${eol}${pad}${pretty(value, unit, pad, eol)}${text.slice(at)}`;
  },

  removeAt(text, path, index) {
    const node = arrayNode(text, path);
    const children = node.children ?? [];
    const entry = children[index];
    if (entry === undefined) throw new Error(`there is no entry ${index} at ${path.join('/')}`);
    if (children.length === 1) {
      return `${text.slice(0, node.offset)}[]${text.slice(node.offset + node.length)}`;
    }
    const previous = children[index - 1];
    const following = children[index + 1];
    if (previous !== undefined) {
      return (
        text.slice(0, previous.offset + previous.length) + text.slice(entry.offset + entry.length)
      );
    }
    if (following === undefined) throw new Error('unreachable: an array of two has a second entry');
    return text.slice(0, entry.offset) + text.slice(following.offset);
  },
};
