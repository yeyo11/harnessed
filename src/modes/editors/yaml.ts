/**
 * YAML through the `yaml` Document API (spike S1): comments, anchors, order and blank lines stay.
 * Known losses, both whitespace: the gap before a trailing comment shrinks to one space, and a file
 * that mixes indentation widths is written with one.
 */

import {
  type Document,
  isScalar,
  parseAllDocuments,
  parseDocument,
  type ToStringOptions,
} from 'yaml';
import { detectEol } from './text.js';
import type { Editor, Path } from './types.js';

function load(text: string): Document {
  const all = parseAllDocuments(text, { logLevel: 'silent', prettyErrors: false });
  if (Array.isArray(all) && all.length > 1) {
    throw new Error('it holds several YAML documents, which keys mode does not edit');
  }
  const doc = parseDocument(text, { logLevel: 'silent', prettyErrors: false });
  const [first] = doc.errors;
  if (first !== undefined) throw new Error(`it is not valid YAML (${first.message})`);
  return doc;
}

function options(text: string): ToStringOptions {
  const indent = /^( +)\S/m.exec(text)?.[1]?.length ?? 2;
  // A block sequence at the same column as its key means the file does not indent sequences.
  const indentSeq = !/^( *)[^\s#-][^\n]*:[ \t]*(#[^\n]*)?\r?\n\1- /m.test(text);
  return { lineWidth: 0, flowCollectionPadding: false, indent, indentSeq };
}

/** The library writes LF and always ends with one; give the file its own line ends back. */
function write(doc: Document, original: string): string {
  let out = doc.toString(options(original));
  if (original !== '' && !original.endsWith('\n') && out.endsWith('\n')) out = out.slice(0, -1);
  return detectEol(original) === '\r\n' ? out.replaceAll('\n', '\r\n') : out;
}

function edit(text: string, change: (doc: Document) => void): string {
  const doc = load(text);
  change(doc);
  return write(doc, text);
}

export const yamlEditor: Editor = {
  parse(text) {
    return load(text).toJS({ maxAliasCount: 1000 });
  },

  empty() {
    return '';
  },

  set(text, path, value) {
    return edit(text, (doc) => {
      // Changing a scalar in place keeps its quotes and its trailing comment; a new node would not.
      const node: unknown = doc.getIn(path, true);
      const primitive = value === null || typeof value !== 'object';
      if (primitive && isScalar(node) && typeof node.value === typeof value) node.value = value;
      else doc.setIn(path, doc.createNode(value));
    });
  },

  remove(text, path) {
    return edit(text, (doc) => doc.deleteIn(path));
  },

  append(text, path: Path, value) {
    return edit(text, (doc) => doc.addIn(path, doc.createNode(value)));
  },

  removeAt(text, path, index) {
    return edit(text, (doc) => doc.deleteIn([...path, index]));
  },
};
