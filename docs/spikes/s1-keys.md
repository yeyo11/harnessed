# Spike S1: editing JSON, YAML and TOML in place for the `keys` mode

Question (plan section 14): is there a format-preserving editor for JSON/JSONC, YAML and TOML that
keeps comments and order on set and delete? If TOML has none good enough, `keys` in TOML is limited
to whole tables.

**Answer: yes for all three. `keys` works on single keys in TOML too, so the plan's fallback is not
needed.**

| Format | Library | Version (checked 2026-12-22) | Licence | Runtime deps |
| --- | --- | --- | --- | --- |
| JSON, JSONC | `jsonc-parser` | 3.3.1 | MIT | 0 |
| YAML | `yaml` | 2.9.1 | ISC | 0 |
| TOML | `@decimalturn/toml-patch` | 3.3.6 | MIT | 0 |

The three work on strings, not files: `edit(text, ops) -> text`. Each needs a thin adapter of about
30 lines in E3 (below), and the engine, not the library, must handle the caveats listed per format.

## How it was measured

`docs/spikes/s1-keys/spike.mjs` (48 cases) plus two probe scripts, `probe-yaml.mjs` and `probe-toml.mjs`
(YAML with anchors, block scalars and flow maps; TOML with dotted keys, `[[arrays of tables]]`,
literals and dates). They run against small fixtures written inline: a
`package.json`-like JSONC file with `//` and `/* */` comments and an inline array entry, a GitHub
Actions-like YAML file, and a `Cargo.toml`-like file. For each edit it compares the file line by
line before and after and counts the **collateral lines**: lines that changed although the edit did
not need them. Zero is a pass. Libraries were installed with pnpm in a scratch directory, outside
this repository (this spike adds no dependency to it).

To repeat: install the five candidates in an empty directory, copy `spike.mjs` there, `node spike.mjs`.

## Results

Cases per format: set a new nested key, change a key, delete a key, create missing parents, append
an array entry then remove it by value (the file must come back **byte-identical**), keep the
indentation (tabs, 4 spaces, CRLF, no final newline) and set an unchanged value (no-op).

### JSON and JSONC

| Case | `jsonc-parser` 3.3.1 | `comment-json` 5.0.0 |
| --- | --- | --- |
| Set, change, create parents | 0 collateral lines (the one extra line is the comma on the previous key) | 14 to 18 lines rewritten |
| Delete a key | The key and the comment directly above it go; the next key keeps its own comment; commas fixed | 15 lines rewritten |
| Tab, 4-space, CRLF, no final newline | 0 collateral lines in all four | 15 to 40 lines rewritten |
| Array append then remove by value | Byte-identical, **with the array offsets computed by us** (below) | Not identical (rewrites the file) |
| Time for one set in a 2000-key file | 1.2 ms | 5.9 ms |

- **`jsonc-parser` is the choice.** It edits text with offsets (`modify` returns edits, `applyEdits`
  applies them), so everything outside the edit is untouched by construction. 0 dependencies.
- `comment-json` keeps the comments but re-serialises the whole file with one indentation, so every
  line the team formatted differently moves. Rejected; it also drags in `esprima` and `array-timsort`.
- **Array entries:** `modify` with `formattingOptions` reformats the sibling entries of the array it
  inserts into (7 collateral lines in the fixture: the inline `{ "matcher": ... }` entry was
  expanded), and without `formattingOptions` it inserts compact JSON on the same line. Neither is
  acceptable for `.claude/settings.json` hooks. The spike's `jpAppend` and `jpRemoveAt` (20 lines,
  from `parseTree` offsets) append `,\n<indent><pretty value>` after the last element and remove
  `, <element>` or the first element with the following comma. Append then remove returned the
  original file byte for byte. E3 should take these two functions from `spike.mjs`.
- **Objects** can use `modify` with `formattingOptions` as is: new keys land on their own line with
  the right indent and only the previous key gains a comma.
- **Caveats for E3:** pass the indentation (`insertSpaces`, `tabSize`) and the line ending detected
  from the file, because `jsonc-parser` does not detect them; `modify` with `undefined` deletes;
  setting a key to the value it already has still rewrites that value's text, so the engine compares
  values first and skips an unchanged key. The comment above a deleted key is deleted with it
  (it describes the key); the comment above its neighbour stays.

### YAML

`yaml` (the `Document` API: `parseDocument`, `setIn`, `deleteIn`, `addIn`, `toString`) keeps comments
(including comment-only lines and the one above a deleted key's neighbour), key order, anchors and
aliases (`<<: *base`), block scalars (`|`), quoting style of untouched scalars, flow maps and
sequences, document start markers and blank lines. Results with the options below:

| Case | Result |
| --- | --- |
| Set, change, create parents, array append, delete a key | 0 collateral lines |
| Array append then remove by index | Byte-identical |
| 4-space indent file, no final newline, `---` start marker | 0 collateral lines |
| CRLF file | Output has LF; converting every `\n` back to `\r\n` gives 0 collateral lines |
| Time for one set in a 2000-key file (parse, set, write) | 61 ms |

Two losses, both whitespace, found by comparing a no-op round trip:

1. **Spaces before a trailing comment collapse to one** (`a: 1   # x` becomes `a: 1 # x`). The library
   stores the comment text without the gap. This touches lines the edit did not need. It is the only
   difference between a file and its no-op round trip in the fixtures.
2. **One indentation for the whole file.** A file that mixes 2 and 4 spaces is re-indented to one
   value. Files that use one indentation are unaffected.

Options the engine must pass: `lineWidth: 0` (no folding of long strings), `flowCollectionPadding:
false` (otherwise `[main]` becomes `[ main ]`), and `indent` detected from the file (the first
indented line's width). Change an existing scalar through the node (`doc.getIn(path, true).value =
...`) to keep its quote style where it matters; `setIn` on a quoted scalar also kept the quotes in
the fixtures.

Decision: accept the two losses for `keys` in YAML and say so in the docs: an edit to a YAML file by
the engine may normalise the gap before trailing comments. Mitigation if it matters later: apply the
edit to the document, then write back only if the *parsed values* of everything outside the edited
paths are unchanged (the engine already needs this check as a safety net for every format, see
"What the next task must know"). A text-splicing YAML editor was not looked for: none of the
alternatives found is as maintained or as spec-complete, and the loss is cosmetic.

### TOML

| Case | `@decimalturn/toml-patch` 3.3.6 | `toml-patch` 0.2.3 (the original) |
| --- | --- | --- |
| Set a new key in `[a.b.c]` | 1 added line, 0 collateral | Throws: "Could not find node at path" |
| Change a key | 1 line changed, 0 collateral | Throws (same) |
| Delete a key | 1 line removed; a comment glued above the key goes with it | Removed a comment above the key |
| Create a missing table | `[profile]` + `release = { lto = true }`, 0 collateral | Rewrote the file's first comment line |
| Append then remove an array item | Byte-identical | Byte-identical |
| CRLF, no final newline | 0 collateral | Throws |
| Set an unchanged value | Byte-identical | Byte-identical |
| Time for one set in a 2000-key file | 26 ms | not measured (fails the cases above) |

Probes on a harder file (literal strings, `1_000_000`, `0xDEAD_BEEF`, an offset date-time, dotted
keys, a multi-line string, a multi-line array with trailing comments, an inline table with irregular
spaces, `[[bin]]` twice, a quoted table key `[target.'cfg(unix)'.dependencies]`): the **no-op patch was
byte-identical**, and each of these edits changed only the lines it needed: add a key to a table,
change an inline table value (the trailing `# keep` comment stayed), append and remove an entry of a
multi-line array, change a key inside the second `[[bin]]`, append a `[[bin]]`, delete a whole table.

- **Choice: `@decimalturn/toml-patch`.** MIT, 0 dependencies, TOML 1.1, a fork of the original that is
  actively maintained (last release 2026-12-14) and tested against `toml-test`. It is not a CST
  editor: you `parse`, change the object and call `patch(text, object)`, and it diffs the object
  against the document and rewrites only what differs.
- **Caveats for E3:**
  - Deleting the last key of a nested table through the object leaves an empty parent object, and
    the library then writes an empty `[table]` header (seen with `dotted.key.here`). The adapter
    must delete the emptied parents itself, up to the first one that has other content.
  - New keys go at the end of their table; there is no placement control. That is acceptable for
    `keys` (the lock records the base value, not the position).
  - `patch` takes the whole object, so the adapter parses, sets or deletes by JSON Pointer in the
    object and calls `patch`. Numbers that do not fit a JS number (integers over 2^53) and dates
    need the library's `integersAsBigInt` and its date classes; the harness TOML values in v1 are
    strings, booleans, small integers and tables, so the default is enough. E3 tests one round trip
    of each.
  - A bare `patch` call that changes nothing returns the text unchanged, so the "current = new:
    nothing" rule of 1.2 needs no special case.
- **Not adopted:** `@ltd/j-toml` (LGPL-3.0: a copyleft licence in an Apache-2.0 engine's dependency
  tree is not worth the question) and `@shopify/toml-patch` 0.3.0 (a WebAssembly build of Rust's
  `toml_edit`, so likely the most faithful, but the package declares no licence, ships a 265 KB
  binary; revisit only if `toml-patch` fails on a real
  `Cargo.toml` in E3's fixtures). `smol-toml` parses and writes TOML but drops comments, so it is a
  parser, not an editor.

## What the next task (E3) must know

1. **Dependencies (three, all 0-dependency, all pure JavaScript):** `jsonc-parser` 3.3.1,
   `yaml` 2.9.1, `@decimalturn/toml-patch` 3.3.6, pinned exactly. `docs/plan.md` records why.
2. **Interface per format:** `get(text, pointer)`, `set(text, pointer, value)`, `remove(text,
   pointer)`, `appendToArray(text, pointer, value)`, `removeFromArrayByValue(text, pointer, value)`,
   each text in, text out. The adapters detect indentation and line ending from the file.
3. **Line endings:** `jsonc-parser` and `@decimalturn/toml-patch` keep the file's; `yaml` emits LF,
   so the YAML adapter converts back when the original had CRLF.
4. **Safety net for every format (cheap, recommended):** after an edit, parse the old and the new
   text and check that, outside the edited pointer, the values are deep-equal. A bug or an odd file
   then stops the apply with a plain error instead of writing a corrupted file. A file that does not
   parse is an error before any edit.
5. **Pointers:** the libraries take key paths; JSON Pointer is converted by the adapter
   (`~0`/`~1` unescaped). For TOML and YAML, array entries are addressed by value, never by index
   in the lock.
6. **Known cosmetic loss, YAML only:** spaces before a trailing comment collapse to one, and a file
   with mixed indentation is re-indented to one width. Say so in the README's `keys` section.
7. **Not measured:** Windows-1252 or BOM-prefixed files (strip and restore a BOM in the adapter),
   YAML multi-document files (the `yaml` library supports them through `parseAllDocuments`; `keys`
   in v1 should refuse them with a plain error), and files over 1 MB.
