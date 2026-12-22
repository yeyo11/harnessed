// Spike S1 harness. Install the candidates in a scratch directory, copy this file there and run
// `node spike.mjs`. It prints one JSON line per (format, library, case): did the edit change only
// the lines it had to, and what else moved.
import * as jp from 'jsonc-parser';
import * as cj from 'comment-json';
import YAML from 'yaml';
import * as tp from '@decimalturn/toml-patch';
import * as tpOld from 'toml-patch';

const out = [];
const rec = (format, lib, name, ok, note = '') => out.push({ format, lib, name, ok, note });

// Lines of `a` missing from `b` and vice versa: the collateral damage of an edit.
function collateral(before, after, expectedChangedLines) {
  const A = before.split('\n');
  const B = after.split('\n');
  const sa = new Set(A);
  const sb = new Set(B);
  const removed = A.filter((l) => !sb.has(l));
  const added = B.filter((l) => !sa.has(l));
  return { removed, added, extra: Math.max(0, removed.length + added.length - expectedChangedLines) };
}

// ---------- JSON / JSONC ----------
const jsonc = `{
  // project scripts
  "name": "demo", // trailing
  "scripts": {
    "build": "tsc",
    /* keep me */
    "test": "node --test"
  },
  "hooks": {
    "PostToolUse": [
      { "matcher": "Edit", "hooks": [{ "type": "command", "command": "a.sh" }] }
    ]
  },
  "files": ["dist"],
  "z": 1
}
`;
const fmt = (n) => ({ insertSpaces: true, tabSize: n, eol: '\n' });

function jpSet(text, path, value, opts = fmt(2)) {
  return jp.applyEdits(text, jp.modify(text, path, value, { formattingOptions: opts }));
}
function cjSet(text, path, value, remove = false) {
  const o = cj.parse(text);
  let t = o;
  for (const k of path.slice(0, -1)) t = t[k] ??= {};
  const last = path.at(-1);
  if (remove) delete t[last];
  else t[last] = value;
  return `${cj.stringify(o, null, 2)}\n`;
}

const jsonCases = [
  ['set new nested key', ['scripts', 'lint'], 'biome check', 3],
  ['change existing key', ['scripts', 'build'], 'tsup', 2],
  ['delete key', ['scripts', 'test'], undefined, 3],
  ['create missing parents', ['a', 'b', 'c'], 1, 7],
];
for (const [name, path, val, exp] of jsonCases) {
  const r1 = jpSet(jsonc, path, val);
  const c1 = collateral(jsonc, r1, exp);
  rec('jsonc', 'jsonc-parser', name, c1.extra === 0 && r1 !== jsonc, `extra=${c1.extra} +${c1.added.length} -${c1.removed.length} ${JSON.stringify([...c1.removed, ...c1.added])}`);
  const r2 = cjSet(jsonc, path, val, val === undefined);
  const c2 = collateral(jsonc, r2, exp);
  rec('jsonc', 'comment-json', name, c2.extra === 0, `extra=${c2.extra} +${c2.added.length} -${c2.removed.length}`);
}
// Array entry by value: append, then remove the deep-equal entry; the file must come back identical.
// jsonc-parser reformats the whole array when given formattingOptions, and without them it inserts
// compact JSON on the same line. So array entries are edited with our own offsets from parseTree.
function arrayNode(text, path) {
  return jp.findNodeAtLocation(jp.parseTree(text), path);
}
function jpAppend(text, path, value, indent) {
  const arr = arrayNode(text, path);
  const last = arr.children.at(-1);
  const depth = path.length + 1;
  const pad = indent.repeat(depth);
  const pretty = JSON.stringify(value, null, indent).replace(/\n/g, `\n${pad}`);
  const at = last ? last.offset + last.length : arr.offset + 1;
  const content = last ? `,\n${pad}${pretty}` : `\n${pad}${pretty}\n${indent.repeat(depth - 1)}`;
  return text.slice(0, at) + content + text.slice(at);
}
function jpRemoveAt(text, path, i) {
  const kids = arrayNode(text, path).children;
  const n = kids[i];
  if (kids.length === 1) {
    const arr = arrayNode(text, path);
    return `${text.slice(0, arr.offset)}[]${text.slice(arr.offset + arr.length)}`;
  }
  const [from, to] = i > 0 ? [kids[i - 1].offset + kids[i - 1].length, n.offset + n.length] : [n.offset, kids[1].offset];
  return text.slice(0, from) + text.slice(to);
}
{
  const entry = { matcher: 'Bash', hooks: [{ type: 'command', command: 'b.sh' }] };
  const viaFormat = jp.applyEdits(jsonc, jp.modify(jsonc, ['hooks', 'PostToolUse', -1], entry, { formattingOptions: fmt(2) }));
  const cf = collateral(jsonc, viaFormat, 1 + 11);
  rec('jsonc', 'jsonc-parser (formattingOptions)', 'array append touches only the new entry', cf.extra === 0, `extra=${cf.extra}: it reformats the sibling entries`);
  const t = jpAppend(jsonc, ['hooks', 'PostToolUse'], entry, '  ');
  const c = collateral(jsonc, t, 12);
  rec('jsonc', 'jsonc-parser + own array offsets', 'array append touches only the new entry', c.extra === 0, `extra=${c.extra} -${JSON.stringify(c.removed)}`);
  const idx = jp.parse(t).hooks.PostToolUse.findIndex((e) => JSON.stringify(e) === JSON.stringify(entry));
  const t2 = jpRemoveAt(t, ['hooks', 'PostToolUse'], idx);
  rec('jsonc', 'jsonc-parser + own array offsets', 'array append then remove by value', t2 === jsonc, t2 === jsonc ? 'byte-identical round trip' : `round trip differs: ${JSON.stringify(collateral(jsonc, t2, 0))}`);
  const o = cj.parse(jsonc);
  o.hooks.PostToolUse.push(entry);
  const i2 = o.hooks.PostToolUse.findIndex((e) => JSON.stringify(e) === JSON.stringify(entry));
  o.hooks.PostToolUse.splice(i2, 1);
  const r = `${cj.stringify(o, null, 2)}\n`;
  rec('jsonc', 'comment-json', 'array append then remove by value', r === jsonc, r === jsonc ? 'byte-identical round trip' : 'round trip differs (rewrites the file)');
}
{
  // Which comment goes with a deleted key? Delete the first key of a group whose next key has a comment above it.
  const src = '{\n  "a": 1,\n  // about b\n  "b": 2,\n  // about c\n  "c": 3\n}\n';
  const after = jp.applyEdits(src, jp.modify(src, ['b'], undefined, {}));
  rec('jsonc', 'jsonc-parser', 'delete middle key: comment above it goes, the next key keeps its own', after === '{\n  "a": 1,\n  // about c\n  "c": 3\n}\n', JSON.stringify(after));
}
for (const [label, src, o] of [
  ['tab indent', jsonc.replace(/^( +)/gm, (m) => '\t'.repeat(m.length / 2)), { insertSpaces: false, tabSize: 1, eol: '\n' }],
  ['4-space indent', jsonc.replace(/^( +)/gm, (m) => m + m), fmt(4)],
  ['CRLF', jsonc.replace(/\n/g, '\r\n'), { insertSpaces: true, tabSize: 2, eol: '\r\n' }],
  ['no final newline', jsonc.trimEnd(), fmt(2)],
]) {
  const r = jpSet(src, ['scripts', 'lint'], 'x', o);
  const c = collateral(src, r, 3);
  rec('jsonc', 'jsonc-parser', `format kept: ${label}`, c.extra === 0, `extra=${c.extra}`);
  const rc = cjSet(src, ['scripts', 'lint'], 'x');
  const cc = collateral(src, rc, 3);
  rec('jsonc', 'comment-json', `format kept: ${label}`, cc.extra === 0, `extra=${cc.extra}`);
}

// ---------- YAML ----------
const yml = `# CI config
name: ci # trailing
on:
  push:
    branches: [main]

jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      # checkout first
      - uses: actions/checkout@abc
      - run: pnpm install
  # lint job below
  lint:
    runs-on: ubuntu-latest
`;
// The caller (the engine) detects the indent; the editor does not.
const yopts = (src) => ({ lineWidth: 0, flowCollectionPadding: false, indent: src.match(/^( +)\S/m)?.[1].length ?? 2 });
const yamlOps = [
  ['set new nested key', (d) => d.setIn(['jobs', 'build', 'timeout-minutes'], 10), 1],
  ['change existing key', (d) => d.setIn(['jobs', 'build', 'runs-on'], 'macos-latest'), 2],
  ['delete key', (d) => d.deleteIn(['jobs', 'lint']), 3],
  ['create missing parents', (d) => d.setIn(['a', 'b', 'c'], 1), 3],
  ['array append', (d) => d.addIn(['jobs', 'build', 'steps'], d.createNode({ run: 'pnpm test' })), 1],
];
for (const [name, fn, exp] of yamlOps) {
  const d = YAML.parseDocument(yml);
  fn(d);
  const r = d.toString(yopts(yml));
  const c = collateral(yml, r, exp);
  rec('yaml', 'yaml (Document)', name, c.extra === 0, `extra=${c.extra} +${JSON.stringify(c.added)} -${JSON.stringify(c.removed)}`);
}
{
  const src = 'a: 1   # three spaces\nb:\n  - x    # more\n';
  const d = YAML.parseDocument(src);
  d.setIn(['c'], 2);
  rec('yaml', 'yaml (Document)', 'spacing before a trailing comment kept', d.toString().includes('a: 1   # three'), JSON.stringify(d.toString()));
}
{
  const d = YAML.parseDocument(yml);
  d.addIn(['jobs', 'build', 'steps'], d.createNode({ run: 'pnpm test' }));
  const steps = d.getIn(['jobs', 'build', 'steps']);
  const i = steps.items.findIndex((n) => JSON.stringify(n.toJSON()) === JSON.stringify({ run: 'pnpm test' }));
  d.deleteIn(['jobs', 'build', 'steps', i]);
  rec('yaml', 'yaml (Document)', 'array append then remove by value', d.toString(yopts(yml)) === yml, d.toString(yopts(yml)) === yml ? 'byte-identical round trip' : 'round trip differs');
}
for (const [label, src] of [
  ['4-space indent', yml.replace(/^( +)/gm, (m) => m + m)],
  ['CRLF', yml.replace(/\n/g, '\r\n')],
  ['no final newline', yml.trimEnd()],
  ['document start marker', `---\n${yml}`],
]) {
  const d = YAML.parseDocument(src);
  d.setIn(['jobs', 'build', 'timeout-minutes'], 10);
  const r = d.toString(yopts(src));
  const restored = src.includes('\r\n') ? r.replace(/\n/g, '\r\n') : r;
  const c = collateral(src, restored, 1);
  rec('yaml', 'yaml (Document)', `format kept: ${label}${src.includes('\r') ? ' (editor emits LF, engine converts back)' : ''}`, c.extra === 0, `extra=${c.extra} ${JSON.stringify(c.added)}`);
}

// ---------- TOML ----------
const toml = `# Cargo manifest
[package]
name = "demo"   # trailing
version = "0.1.0"

# lints for everyone
[workspace.lints.rust]
unsafe_code = "forbid"

[workspace.lints.clippy]
all = "warn"   # keep

[dependencies]
serde = { version = "1", features = ["derive"] }
`;
function tpSet(lib, text, path, value, remove = false) {
  const o = lib.parse(text);
  let t = o;
  for (const k of path.slice(0, -1)) t = t[k] ??= {};
  if (remove) delete t[path.at(-1)];
  else t[path.at(-1)] = value;
  return lib.patch(text, o);
}
const tomlLibs = [
  ['@decimalturn/toml-patch', tp],
  ['toml-patch 0.2', tpOld],
];
const tomlCases = [
  ['set new nested key', ['workspace', 'lints', 'clippy', 'pedantic'], 'warn', 1],
  ['change existing key', ['workspace', 'lints', 'rust', 'unsafe_code'], 'deny', 2],
  ['delete key', ['workspace', 'lints', 'rust', 'unsafe_code'], undefined, 1],
  ['create missing table', ['profile', 'release', 'lto'], true, 3],
];
for (const [name, path, val, exp] of tomlCases) {
  for (const [lname, lib] of tomlLibs) {
    try {
      const r = tpSet(lib, toml, path, val, val === undefined);
      const c = collateral(toml, r, exp);
      rec('toml', lname, name, c.extra === 0, `extra=${c.extra} +${JSON.stringify(c.added)} -${JSON.stringify(c.removed)}`);
    } catch (e) {
      rec('toml', lname, name, false, `throws: ${e.message}`);
    }
  }
}
for (const [lname, lib] of tomlLibs) {
  try {
    const src = `tags = ["a", "b"]\n${toml}`;
    const o = lib.parse(src);
    o.tags.push('c');
    const r = lib.patch(src, o);
    const o2 = lib.parse(r);
    o2.tags = o2.tags.filter((x) => x !== 'c');
    const r2 = lib.patch(r, o2);
    rec('toml', lname, 'array append then remove by value', r2 === src, r2 === src ? 'byte-identical round trip' : JSON.stringify(r2.slice(-60)));
  } catch (e) {
    rec('toml', lname, 'array append then remove by value', false, `throws: ${e.message}`);
  }
}
for (const [label, src] of [
  ['CRLF', toml.replace(/\n/g, '\r\n')],
  ['no final newline', toml.trimEnd()],
]) {
  for (const [lname, lib] of tomlLibs) {
    try {
      const r = tpSet(lib, src, ['workspace', 'lints', 'clippy', 'pedantic'], 'warn');
      const c = collateral(src.replace(/\r/g, ''), r.replace(/\r/g, ''), 1);
      rec('toml', lname, `format kept: ${label}`, c.extra === 0 && (!src.includes('\r') || r.includes('\r\n')), `extra=${c.extra}`);
    } catch (e) {
      rec('toml', lname, `format kept: ${label}`, false, `throws: ${e.message}`);
    }
  }
}
for (const [lname, lib] of tomlLibs) {
  const r = tpSet(lib, toml, ['workspace', 'lints', 'rust', 'unsafe_code'], 'forbid');
  rec('toml', lname, 'set same value is a no-op', r === toml, r === toml ? 'identical' : 'bytes changed');
}

// ---------- Speed: 2000-key file, one set, mean of 20 runs ----------
function time(fn) {
  const t = performance.now();
  for (let i = 0; i < 20; i++) fn();
  return +((performance.now() - t) / 20).toFixed(2);
}
const bigJson = `{\n${Array.from({ length: 2000 }, (_, i) => `  "k${i}": "v${i}"`).join(',\n')}\n}\n`;
const bigYaml = Array.from({ length: 2000 }, (_, i) => `k${i}: v${i}\n`).join('');
const bigToml = Array.from({ length: 2000 }, (_, i) => `k${i} = "v${i}"\n`).join('');
const speed = {
  'jsonc-parser': time(() => jpSet(bigJson, ['k5'], 'x')),
  'comment-json': time(() => cjSet(bigJson, ['k5'], 'x')),
  yaml: time(() => {
    const d = YAML.parseDocument(bigYaml);
    d.setIn(['k5'], 'x');
    d.toString();
  }),
  '@decimalturn/toml-patch': time(() => tpSet(tp, bigToml, ['k5'], 'x')),
};
for (const r of out) console.log(JSON.stringify(r));
console.log(JSON.stringify({ speedMsPer2000Keys: speed }));
