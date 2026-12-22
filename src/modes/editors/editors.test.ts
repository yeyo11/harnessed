import { describe, expect, it } from 'vitest';
import {
  EditError,
  type EditOp,
  editStructured,
  parseStructured,
  pointerPath,
} from './structured.js';

const JSONC = `{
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

const YAML = `# CI config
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
`;

const TOML = `# Cargo manifest
[package]
name = "demo"   # trailing
version = "0.1.0"

# lints for everyone
[workspace.lints.rust]
unsafe_code = "forbid"

[dependencies]
serde = { version = "1", features = ["derive"] }
`;

function changedLines(before: string, after: string): string[] {
  const old = new Set(before.split('\n'));
  return after.split('\n').filter((line) => !old.has(line));
}

const roundTrip = (file: string, text: string, path: string[], value: unknown) => {
  const added = editStructured(file, text, { kind: 'append', path, value });
  const list = parseStructured(file, added) as Record<string, unknown>;
  let node: unknown = list;
  for (const key of path) node = (node as Record<string, unknown>)[key];
  const index = (node as unknown[]).length - 1;
  return { added, removed: editStructured(file, added, { kind: 'removeAt', path, index }) };
};

describe('JSON editor', () => {
  it('sets a new nested key touching only its line and the comma before it', () => {
    const out = editStructured('package.json', JSONC, {
      kind: 'set',
      path: ['scripts', 'lint'],
      value: 'biome check',
    });
    expect(changedLines(JSONC, out)).toEqual([
      '    "test": "node --test",',
      '    "lint": "biome check"',
    ]);
    expect(out).toContain('/* keep me */');
  });

  it('removes a key and keeps every comment of its neighbours', () => {
    const out = editStructured('package.json', JSONC, { kind: 'remove', path: ['z'] });
    expect(out).toContain('// trailing');
    expect(out).toContain('/* keep me */');
    expect(parseStructured('package.json', out)).not.toHaveProperty('z');
  });

  it('appends an array entry and removing it gives the file back byte for byte', () => {
    const entry = { matcher: 'Bash', hooks: [{ type: 'command', command: 'b.sh' }] };
    const { added, removed } = roundTrip('settings.json', JSONC, ['hooks', 'PostToolUse'], entry);
    expect(added).toContain(
      '{ "matcher": "Edit", "hooks": [{ "type": "command", "command": "a.sh" }] }',
    );
    expect(removed).toBe(JSONC);
  });

  it('appends to an inline array on the same line', () => {
    const { added, removed } = roundTrip('package.json', JSONC, ['files'], 'src');
    expect(added).toContain('"files": ["dist", "src"]');
    expect(removed).toBe(JSONC);
  });

  it('appends to an empty array and empties it again', () => {
    const text = '{\n  "deny": []\n}\n';
    const { added, removed } = roundTrip('settings.json', text, ['deny'], 'Bash(rm:*)');
    expect(added).toBe('{\n  "deny": [\n    "Bash(rm:*)"\n  ]\n}\n');
    expect(removed).toBe(text);
  });

  it('keeps tabs, CRLF, a missing final newline and a byte order mark', () => {
    const tabs = '\uFEFF{\r\n\t"a": {\r\n\t\t"b": 1\r\n\t}\r\n}';
    const out = editStructured('x.json', tabs, { kind: 'set', path: ['a', 'c'], value: 2 });
    expect(out).toBe('\uFEFF{\r\n\t"a": {\r\n\t\t"b": 1,\r\n\t\t"c": 2\r\n\t}\r\n}');
  });

  it('creates a document in an empty file', () => {
    const out = editStructured('x.json', '', { kind: 'set', path: ['a', 'b'], value: true });
    expect(parseStructured('x.json', out)).toEqual({ a: { b: true } });
  });

  it('refuses a file that does not parse', () => {
    expect(() => editStructured('x.json', '{ "a": ', { kind: 'remove', path: ['a'] })).toThrow(
      EditError,
    );
  });

  it('refuses to set through a value that is not an object', () => {
    expect(() =>
      editStructured('x.json', '{ "a": 1 }\n', { kind: 'set', path: ['a', 'b'], value: 1 }),
    ).toThrow(/not possible/);
  });
});

describe('YAML editor', () => {
  it('sets, changes and deletes without touching other lines', () => {
    const set = editStructured('ci.yml', YAML, {
      kind: 'set',
      path: ['jobs', 'build', 'timeout-minutes'],
      value: 10,
    });
    expect(changedLines(YAML, set)).toEqual(['    timeout-minutes: 10']);
    const changed = editStructured('ci.yml', YAML, { kind: 'set', path: ['name'], value: 'build' });
    expect(changedLines(YAML, changed)).toEqual(['name: build # trailing']);
  });

  it('appends then removes a sequence entry byte for byte', () => {
    const { removed } = roundTrip('ci.yml', YAML, ['jobs', 'build', 'steps'], { run: 'pnpm test' });
    expect(removed).toBe(YAML);
  });

  it('keeps quotes on a changed string and changes the type of a value cleanly', () => {
    const text = "a: 'x' # quoted\nb: '1'\n";
    expect(editStructured('x.yaml', text, { kind: 'set', path: ['a'], value: 'y' })).toBe(
      "a: 'y' # quoted\nb: '1'\n",
    );
    const typed = editStructured('x.yaml', text, { kind: 'set', path: ['b'], value: 2 });
    expect(parseStructured('x.yaml', typed)).toEqual({ a: 'x', b: 2 });
  });

  it('keeps CRLF, 4-space indentation and a missing final newline', () => {
    const crlf = YAML.replace(/^( +)/gm, (m) => m + m)
      .replaceAll('\n', '\r\n')
      .trimEnd();
    const out = editStructured('ci.yml', crlf, {
      kind: 'set',
      path: ['jobs', 'build', 'timeout-minutes'],
      value: 10,
    });
    // The old last line gains the line end it lacked; nothing else moves.
    expect(changedLines(crlf, out)).toEqual([
      '            - run: pnpm install\r',
      '        timeout-minutes: 10',
    ]);
    expect(out.endsWith('\n')).toBe(false);
  });

  it('keeps sequences at their key column when the file does', () => {
    const text = 'deny:\n- a\n- b\nother: 1\n';
    const out = editStructured('x.yaml', text, { kind: 'append', path: ['deny'], value: 'c' });
    expect(out).toBe('deny:\n- a\n- b\n- c\nother: 1\n');
  });

  it('refuses a file with several documents', () => {
    expect(() => parseStructured('x.yaml', 'a: 1\n---\nb: 2\n')).toThrow(EditError);
  });
});

describe('TOML editor', () => {
  it('adds a key to a table touching only its line', () => {
    const out = editStructured('Cargo.toml', TOML, {
      kind: 'set',
      path: ['workspace', 'lints', 'rust', 'missing_docs'],
      value: 'warn',
    });
    expect(changedLines(TOML, out)).toEqual(['missing_docs = "warn"']);
  });

  it('creates a missing table and removes a key', () => {
    const out = editStructured('Cargo.toml', TOML, {
      kind: 'set',
      path: ['profile', 'release', 'lto'],
      value: true,
    });
    expect(parseStructured('Cargo.toml', out)).toMatchObject({
      profile: { release: { lto: true } },
    });
    const removed = editStructured('Cargo.toml', TOML, {
      kind: 'remove',
      path: ['package', 'version'],
    });
    expect(changedLines(TOML, removed)).toEqual([]);
    expect(removed).toContain('name = "demo"   # trailing');
  });

  it('appends then removes an array entry byte for byte', () => {
    const text = `tags = ["a", "b"]\n${TOML}`;
    const { removed } = roundTrip('Cargo.toml', text, ['tags'], 'c');
    expect(removed).toBe(text);
  });

  it('keeps an empty table the team had when its last key goes', () => {
    const text = '[a]\nb = 1\n';
    const out = editStructured('x.toml', text, { kind: 'remove', path: ['a', 'b'] });
    expect(parseStructured('x.toml', out)).toEqual({ a: {} });
  });

  it('round-trips the kinds of value a harness writes', () => {
    for (const value of ['text', true, 42, { nested: { list: [1, 2] } }]) {
      const out = editStructured('x.toml', '', { kind: 'set', path: ['k'], value });
      expect(parseStructured('x.toml', out)).toEqual({ k: value });
    }
  });
});

describe('the safety net', () => {
  it('passes every kind of edit in every format', () => {
    const ops: [string, string, EditOp][] = [
      ['a.json', '{"a":{"b":[1]}}', { kind: 'append', path: ['a', 'b'], value: 2 }],
      ['a.yaml', 'a:\n  b: [1]\n', { kind: 'removeAt', path: ['a', 'b'], index: 0 }],
      ['a.toml', 'a = { b = [1] }\n', { kind: 'set', path: ['a', 'c'], value: 'x' }],
    ];
    for (const [file, text, op] of ops) expect(() => editStructured(file, text, op)).not.toThrow();
  });

  it('decodes JSON Pointer escapes', () => {
    expect(pointerPath('/packages/apps~1web/a~0b')).toEqual(['packages', 'apps/web', 'a~b']);
  });
});
