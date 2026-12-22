import * as tp from '@decimalturn/toml-patch';

const src = `# top
title = 'literal'
big = 1_000_000
hex = 0xDEAD_BEEF
when = 2026-12-22T10:00:00Z
dotted.key.here = "x"
multi = """
line one
line two"""
arr = [
  "a",   # first
  "b",
]
inline = { a = 1,   b = [1,2,3] }

[workspace.lints.clippy]
all = { level = "warn", priority = -1 }   # keep
pedantic = "allow"

[[bin]]
name = "one"
path = "src/one.rs"

# second binary
[[bin]]
name = "two"

[target.'cfg(unix)'.dependencies]
libc = "0.2"
`;
function edit(fn) {
  const o = tp.parse(src);
  fn(o);
  return tp.patch(src, o);
}
function diff(a, b) {
  const A = a.split('\n');
  const B = b.split('\n');
  const sa = new Set(A);
  const sb = new Set(B);
  return { removed: A.filter((l) => !sb.has(l)), added: B.filter((l) => !sa.has(l)) };
}
const cases = {
  'no-op': () => {},
  'set clippy.nursery': (o) => { o.workspace.lints.clippy.nursery = 'warn'; },
  'change inline table value': (o) => { o.workspace.lints.clippy.all = { level: "deny", priority: -1 }; },
  'delete dotted key': (o) => { delete o.dotted.key.here; },
  'append to multi-line array': (o) => { o.arr.push('c'); },
  'remove from multi-line array': (o) => { o.arr = ['a']; },
  'change array-of-tables entry': (o) => { o.bin[1].name = 'deux'; },
  'delete whole table': (o) => { delete o.target; },
  'append array-of-tables entry': (o) => { o.bin.push({ name: 'three' }); },
};
for (const [name, fn] of Object.entries(cases)) {
  try {
    const r = edit(fn);
    console.log(name, '=>', JSON.stringify(diff(src, r)));
  } catch (e) {
    console.log(name, '=> THROWS', e.message);
  }
}
