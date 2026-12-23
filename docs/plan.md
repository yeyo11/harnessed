---
created_at: 2026-12-22T12:00:00Z
updated_at: 2026-12-23T12:00:00Z
tags:
    - plan
    - harnesses
    - harnessed
    - instructions
    - security
    - monorepo
    - design-system
---
# Plan: harnesses, set up a repository for high-quality AI-assisted work

**Status, 2026-12-22: designed, not built.** The owner's decisions of 2026-12-22 are the frame; this
plan settles everything they leave open. The research behind it (prior art, Claude Code's mechanisms
checked on 2026-12-22 against CLI 2.1.353, the incidents, the evidence on quality) is the report
`/tmp/harness-research.md`; the parts this plan depends on are quoted where they matter, so the
report is not needed to build it.

A **harness** is a versioned package, per stack, that writes into a repository (or into one package
of a monorepo) what makes AI-assisted work there good: instructions and rules, agents, skills and
commands, hooks, real quality checks (linter configs such as Biome, a strict `tsconfig`, tests, CI
workflows, local gates), a starter (a project from zero, including the stack's `create-*` CLI),
custom scripts, and changelog and release setup. The result lives in git, so the team and any tool
see it, with or without Claudio.

## The owner's decisions (2026-12-22)

- **Scope of a harness:** everything listed above, per stack (TanStack Start, React, NestJS, Rust,
  Go…), monorepo-aware (a root part and per-package parts).
- **Applying writes into the repository.**
- **No vendor lock-in.** The format is neutral and ours: a data package in git with a manifest and a
  permissions manifest. Instructions go to `AGENTS.md`, skills follow the open Agent Skills format,
  and per-tool **adapters** generate each tool's files. v1 adapters: `agents-md` (common) and
  `claude-code` (a thin `CLAUDE.md` importing `@AGENTS.md`, and `.claude/` hooks, agents, commands,
  settings). Cursor, Copilot and others later, without touching any harness.
- **The engine is its own open-source project**: npm package `@yeyo11/harnessed` (the unscoped name
  is taken), command `harnessed`, GitHub repo `yeyo11/harnessed`, with `apply`, `update` (three-way
  merge against a stored base, as copier does), `remove`, `status`, and `init`/`new` from a starter,
  and a lockfile in the repository. Claudio depends on it and adds the UI: library browsing, stack
  detection and recommendations, a diff before applying (Claudio's `DiffView`), consent item by item
  for anything executable, and measuring whether a harness helps.
- **Libraries:** a public one on GitHub under yeyo11 (`yeyo11/harnessed-library`), publishing by pull
  request, reviewed by the owner or maintainers, with CI that validates and runs evals; private ones
  are any git repository a team owns. Both supported.
- **v1 may** touch CI workflows and dependencies, create projects from zero (running `create-*` CLIs)
  and run custom scripts, always shown first and confirmed item by item.

## What this plan decides, in short

| # | Decision |
| --- | --- |
| D1 | A harness is a directory with `harness.json` (manifest), `permissions.json` and a `files/` tree; pure data, no install hooks. Executable things are files it writes or items it declares, never code the engine runs on its own |
| D2 | Five ownership modes per file: `owned`, `section`, `extends`, `seed`, plus `keys` for structured files several harnesses share |
| D3 | Logic-less templating with one token form, `{{h:name}}`. No conditionals inside files; whole files and parts may carry a declarative `when` |
| D4 | Composition by `requires` (semver ranges), soft `after`, `conflicts`, a topological order and cycle errors. Two harnesses on one path is an error unless the modes make the claims disjoint |
| D5 | `harnessed.lock.json` at the repository root records every application with the source's full commit SHA and the hash of every rendered base; bases are re-rendered from the pinned SHA and checked against those hashes, never stored in the repository |
| D6 | Apply, update and remove never write into the person's checkout: they build a branch in a temporary worktree, one commit, and show the diff. An update with any conflict writes nothing and leaves the lock untouched; conflicts are resolved as explicit inputs to a second run |
| D7 | Monorepo targets come from the workspace definition (pnpm, npm, yarn, bun, Cargo, Go); a harness has a `root` part and a `package` part, and the root part is applied once however many packages use it |
| D8 | Adapters turn a neutral *intent* (instructions, rules, skills, agents, commands, hooks, permissions) into files with modes; what a tool cannot express is a warning in the plan, never dropped silently |
| D9 | Consent is bound to content: every executable item has a sha256, the engine refuses to run or write an executable item whose hash the caller did not accept, and Claudio's apply screen is the consent point because a headless CLI trusts the folder |
| D10 | Libraries are git repositories with a CI-generated `index.json`; versions are pinned by commit SHA, offered after a 7-day wait, and revocable through the index |
| D11 | Quality is measured against a no-harness baseline on the same tasks, with deterministic gates as the main signal and cost and steps beside it; nothing is promoted on stars |
| D12 | Claudio's project templates stay Claudio configuration and *suggest* harnesses; a harness never changes Claudio's project settings |
| D13 | The one rule holds: the engine never talks to an agent; it writes the vendors' documented files. Claudio reaches Claude Code only through rows already in [cli-surfaces.md](../cli-surfaces.md) (measuring reuses the instruction evals) |

## 1. The harness format

A harness is a directory in a library repository:

```
harnesses/react-vite/
  harness.json          the manifest
  permissions.json      everything it can execute or widen, declared
  README.md             for people browsing the library (not written anywhere)
  files/
    root/               the root part's tree, paths relative to the repository root
    package/            the package part's tree, paths relative to the package
  intent/
    instructions/*.md   neutral instruction sections (adapters place them)
    rules/*.md          path-scoped rules (front matter: paths)
    skills/<name>/      Agent Skills directories (SKILL.md and its files)
    agents/*.md         neutral agent definitions
    commands/*.md       prompt commands
    hooks/*.sh          hook scripts the hooks in the manifest call
  evals/*.json          eval cases (section 9)
  fixtures/             optional sample repositories the library's CI applies the harness to
```

`files/` is written as it is (after templating); `intent/` goes through the adapters (section 5).

### 1.1 `harness.json`

| Field | Type | Meaning |
| --- | --- | --- |
| `schema` | `1` | Format version; the engine refuses a higher one |
| `id` | `"<namespace>/<name>"` | `public/react-vite`, `acme/nestjs`. Lower-case, `[a-z0-9-]` |
| `version` | semver | The harness's own version; the library tags `<name>@<version>` |
| `summary`, `description` | text | English |
| `stacks` | string[] | Tags for browsing: `react`, `vite`, `typescript` |
| `engines` | `{ "harnessed": range, "claude-code"?: range }` | Engine range required; a tool range is advice the plan shows |
| `detect` | detector list | Section 7 |
| `scope` | `"root" \| "package" \| "both"` | Which parts exist |
| `params` | `{ name: ParamSpec }` | Section 1.3 |
| `requires`, `after`, `conflicts`, `overrides` | lists of ids (with ranges in `requires`) | Section 1.4 |
| `files` | `{ root?: FileEntry[], package?: FileEntry[] }` | Every file of `files/<part>/`, with its mode, per part like `checks` and `dependencies`; a file not listed is an error at validate |
| `intent` | per part: `{ instructions, rules, skills, agents, commands, hooks, permissions }` | What the adapters receive for each part, as harness paths (`intent/rules/tests.md`); hooks are neutral events `{ event, script, blocking, globs?, when? }` (section 5) |
| `checks` | `{ lint?, typecheck?, test?, build?, format? }` per part | The deterministic gates the harness sets up, as commands; Claudio offers them as the project's verification commands |
| `dependencies` | per part, per manager | `{ "npm": { "dev": { "@biomejs/biome": "2.3.4" } }, "cargo": {...}, "go": {...} }`: exact versions, no ranges in v1 |
| `scripts` | `ScriptEntry[]` | Custom scripts with `when: apply \| update \| remove`, each an executable item |
| `create` | `CreateEntry` | Starter only: the `create-*` command with a pinned version (section 4.5) |
| `release` | optional | Which release tool the harness configures (`release-please`, `changesets`, `cargo-release`, `goreleaser`) and the keys it owns |

`FileEntry` is `{ path, mode, template?: boolean, when?: Predicate, executable?: true, section?,
keys?, stub? }`. `path` is the destination relative to the part's root; `template: true` runs the
renderer over it (default false: bytes copied as they are). `executable` is computed by the engine
(section 6.2) and may only be declared to make it stricter, so the schema accepts only `true`.
`section` (required for mode `section`, refused otherwise) is the name after `#` in the markers;
`keys` (required for mode `keys`) lists the owned JSON Pointers, whose values the harness's copy of
the file holds; `stub` (mode `extends` only) names a file of the part's tree seeded at `path` as the
team's stub. The JSON Schemas are `schema/harness.schema.json`, `schema/permissions.schema.json` and
`schema/index.schema.json`.

### 1.2 Ownership modes

Every written thing has one mode. The mode decides what apply, update, remove and status do with it.

| Mode | What the harness owns | Apply | Update | Remove | Typical files |
| --- | --- | --- | --- | --- | --- |
| `owned` | The whole file | Write it; if the path exists with other content, ask (section 4.1) | Unchanged since base → replace. Edited → three-way merge (base, current, new); a conflict stops the update. Deleted by the team → stays deleted, reported | Delete if unchanged; edited → kept and reported | Hook scripts, a vendored skill, the base config an `extends` stub points at |
| `section` | One marked block inside a file the team owns | Insert the block (file created if absent) | Three-way merge of the block's content only; the rest of the file is never read into the merge. Both markers gone → deleted by the team, stays deleted. One marker gone or duplicated → stop | Remove the block if unchanged; edited → kept with its markers, reported | `AGENTS.md`, `CLAUDE.md`, `.gitignore`, `README` badges |
| `extends` | A base config (an `owned` file under `.harnessed/<harness>/`) plus a stub the team owns that extends it | Write the base; seed the stub if absent; if the team's config exists, propose adding the base to its `extends` as a `keys` item | Update the base like `owned`; never touch the stub | Delete the base if unchanged, and remove the `extends` entry only if it is the one the harness added | `biome.json` (`extends`), `tsconfig.json` (`extends`), `eslint.config.*` (an import line, as a `section`) |
| `seed` | Nothing after it is written | Write if the path is absent; present → kept, reported | Never touched. A path the new version adds is seeded if absent | Kept (the team's). `--seeds` deletes those still unchanged | Starter sources, `src/main.tsx`, a first test, `CHANGELOG.md` |
| `keys` | Listed key paths (JSON Pointer) in a structured file | Set each key; an existing different value → ask | Per key, three-way on the value: current = base → set new; current = new → nothing; else conflict. Array entries are owned by value (deep-equal to the base entry) | Remove each key or entry whose value still equals the base; edited → kept, reported | `package.json` (`scripts`, `devDependencies`), `.claude/settings.json` (`hooks`, `permissions.deny`), `release-please-config.json` (`packages[path]`), `Cargo.toml` (`[workspace.lints]`) |

`keys` is a fifth mode the owner's list implies: several harnesses share `package.json` and
`.claude/settings.json`, and neither `section` (JSON has no comments) nor `extends` (neither file
extends) covers them. It edits in place, keeping the file's other bytes, comments, order and
indentation (spike S1, `docs/spikes/s1-keys.md`, picked the editor per format). Runtime
dependencies it adds, pinned exactly, each pure JavaScript with no dependencies of its own:
`jsonc-parser` (JSON and JSONC: edits by text offsets, so nothing outside the edit moves),
`yaml` (YAML: the `Document` API keeps comments, anchors and order; it collapses the spaces before a
trailing comment and uses one indentation for the file), `@decimalturn/toml-patch` (TOML: patches
only what differs, single keys included, so `keys` in TOML needs no whole-table limit).

**Section markers** use the file's comment syntax and carry the harness, the section and nothing
else (versions would make every update touch the marker lines):

```markdown
<!-- harnessed:begin public/react-vite#instructions -->
…
<!-- harnessed:end public/react-vite#instructions -->
```

`#` comments for YAML, TOML, shell and `.gitignore`; `//` for JS and TS. A format with no comments
(JSON) cannot hold a section: validate refuses it.

### 1.3 Variables, and no conditionals inside files

- **Parameters** are typed with a small JSON Schema subset: `string` (with `pattern`, `maxLength`,
  and `enum` for a closed list), `boolean`, `integer` (with `minimum`, `maximum`); each with
  `default` and an English `description`. Names are `[a-zA-Z][a-zA-Z0-9]*` and may not be a
  built-in's. Answers are
  recorded in the lock and reused by `update`.
- **Built-ins** the engine fills: `project.name`, `package.name`, `package.path`, `package.rootRel`
  (the path from the package back to the root), `pm` (`pnpm`, `npm`, `yarn`, `bun`), `pm.run`
  (`pnpm`, `npm run`…), `pm.exec`.
- **One token form, `{{h:name}}`**, replaced only in files marked `template: true`. Anything else
  passes through untouched, so `${{ github.ref }}` in a workflow and `{{ }}` in Handlebars or JSX are
  safe. No filters, no expressions, no loops, no sections. An unknown name is an error at validate.
- **No conditionals inside files.** A file whose content depends on an answer is two files with two
  `when` predicates. Conditionals make the rendered base depend on the renderer's semantics (the
  cause of Copier #1170, non-reproducible bases) and turn a data package into a program.
- **`when` on files, parts and items** is a declarative predicate, no expressions:
  `{ "param": "ci", "equals": "github" }`, `{ "detected": "biome" }`, `{ "pm": "pnpm" }`, and `all`,
  `any`, `not` over those.
- Rendered output and every answer go through the hidden-text check (section 6.4) before anything is
  written: a parameter must not be a way to smuggle invisible text in.

### 1.4 Dependencies, composition order and conflicts

- `requires: [{ id, range }]` pulls another harness in (the person sees it in the plan and can
  refuse the whole apply). `after: [id]` is a soft order: if both are applied, this one comes later.
  `conflicts: [id]` refuses the pair. `overrides: [id]` lets this harness take a claim the other
  makes (below).
- The engine sorts the set topologically (requires and after), ties broken by id; a cycle is an
  error naming the cycle (the dev container Features model).
- **Claims.** Every `owned`, `seed` and `extends` path, every `section` id and every `keys` pointer is
  a claim. Two harnesses claiming the same path with `owned`/`seed`, or the same `keys` pointer, is
  an error at plan time, unless the later one declares `overrides` of the earlier; then the earlier
  one's claim is dropped from its application and the lock says so. Two `section`s in one file, and
  `keys` on disjoint pointers in one file, are not conflicts: they are written in composition order.
- **Instruction budget.** The plan sums the lines every adapter writes into each instruction file
  (the team's existing text included) and warns past 200 lines per file, the vendor's guidance; the
  library's CI refuses a harness whose instruction sections exceed 60 lines in all. Contradictions
  between harnesses are a review concern in the library, not something v1 detects (spike S3 checks
  whether `/doctor prompt-audit` can run headless; if it can, Claudio adds it as an optional check).

## 2. The lockfile

`harnessed.lock.json` at the repository root, committed, written by the engine only, with sorted
keys and arrays so a diff shows what changed and two branches rarely conflict on it. No timestamps
and no people in it: who consented to what is Claudio's record (section 8.4), not the repository's.

```json
{
  "lockVersion": 1,
  "renderer": 1,
  "applications": [
    {
      "harness": "public/react-vite",
      "version": "1.2.0",
      "part": "package",
      "target": "apps/web",
      "source": {
        "library": "https://github.com/yeyo11/harnessed-library",
        "path": "harnesses/react-vite",
        "commit": "<40-char sha>",
        "tree": "<git tree sha of the harness directory>"
      },
      "params": { "testRunner": "vitest" },
      "adapters": { "agents-md": "1.0.0", "claude-code": "1.0.0" },
      "files": [
        { "path": "apps/web/.claude/hooks/harnessed/react-vite/format.sh", "mode": "owned", "base": "sha256:…", "executable": true }
      ],
      "sections": [ { "file": "apps/web/AGENTS.md", "id": "public/react-vite#instructions", "base": "sha256:…" } ],
      "keys": [ { "file": "apps/web/package.json", "pointer": "/scripts/lint", "base": "sha256:…" } ],
      "seeds": [ { "path": "apps/web/src/App.test.tsx", "written": "sha256:…" } ],
      "exec": [ { "id": "script:postapply-format", "hash": "sha256:…" } ],
      "declined": [ { "id": "dependency:apps/web/package.json#/devDependencies/vitest", "hash": "sha256:…" } ]
    }
  ],
  "roots": [ { "harness": "public/react-vite", "for": ["apps/web", "apps/admin"] } ]
}
```

- **Bases are re-rendered, never stored.** The base of a file is the harness at `source.commit`,
  rendered with `params` by renderer `renderer`, through the adapters at the recorded versions. The
  engine re-renders it, checks the sha256 against `base`, and stops the update if it differs or the
  commit cannot be fetched (it offers a two-way "adopt" instead: section 4.1). Rendered bases are
  cached content-addressed under the engine's cache directory, so a second update needs no network.
  This keeps the repository free of a second copy of every file, keeps the base exact (the hash is
  the proof) and fails closed when it is not.
- The renderer and the adapters are versioned; a change to either that alters output bumps its
  version, and the engine keeps the old versions able to re-render old bases.
- `roots` counts which package applications share a root part, so the root part is removed with the
  last one.
- `declined` lists the executable items the person declined (section 6.3), each with the hash of the
  content declined; a script left out only because its hook was declined says so (`onlyFor`). The
  re-rendered base leaves them out the same way, so its hashes still match what was written.
- A lock with a higher `lockVersion` is refused, never rewritten.

## 3. Monorepo targeting

### 3.1 Detecting the workspace

| Ecosystem | Read | Members |
| --- | --- | --- |
| pnpm | `pnpm-workspace.yaml` `packages` (globs, `!` exclusions) | Directories with a `package.json` |
| npm, bun | root `package.json` `workspaces` (array) | Same |
| yarn | root `package.json` `workspaces` (array, or `{ packages }`) | Same |
| Cargo | root `Cargo.toml` `[workspace]` `members` and `exclude` (globs) | Directories with a `Cargo.toml` |
| Go | `go.work` `use` directives | Directories with a `go.mod` |

The package manager is read from `packageManager` in `package.json`, then from the lockfile present
(`pnpm-lock.yaml`, `package-lock.json`, `yarn.lock`, `bun.lock`). Nx and Turborepo add no members of
their own (they read the managers' workspaces); `nx.json` and `turbo.json` are detector facts a
monorepo harness can use. A repository with no workspace has one target, the root, which is then
both root and package.

**A workspace that lists `.`.** `pnpm-workspace.yaml` `packages: ['.']` (the single app TanStack Start
creates), `workspaces: ["."]`, Cargo `members = ["."]` and a `go.work` `use .` name the root as a
member. The same rule holds for every ecosystem: a workspace whose only member is `.` is one package, so
the root target takes both parts (a harness's scripts and dependencies land in the root `package.json`);
a workspace that lists `.` among others treats it as both the root and a member, and the root target
takes both parts there too. `.` is a member only when it holds the ecosystem's manifest (a Cargo virtual
manifest has no package) and no `!.` removes it; `./`, `./.` and `{.,apps/*}` count as `.`. A workspace
that does not list `.` leaves the root with the root part only.

### 3.2 Root part and package part

- **Root part:** what exists once per repository: CI workflows, release setup, the root
  `AGENTS.md`/`CLAUDE.md` sections, the root `.claude/settings.json` keys, shared lint bases, git
  hooks or local gates.
- **Package part:** the package's `AGENTS.md` and `CLAUDE.md`, its nested `.claude/skills`,
  `.claude/rules` with package-relative `paths:`, its config stubs, its `package.json` scripts and
  dependencies, its starter files.
- Applying a harness to two packages applies its root part once and records both in `roots`.
- **Hooks of a package part go to the root settings.** Claude Code reads project settings only at
  the root it was started in, while a subdirectory's `CLAUDE.md`, rules and skills load on demand.
  So the `claude-code` adapter lifts a package hook into the root `.claude/settings.json` and wraps
  its command in a guard that runs only when the edited path is inside the package (spike S2
  verifies the on-demand loading this relies on against the current CLI).
- **CI in v1 is the root part's.** A monorepo's workflows run workspace-wide scripts
  (`pnpm -r lint`, `cargo clippy --workspace`, `go vet ./...` over `go.work`); per-package jobs
  contributed by package parts are left out of v1.

## 4. Apply, update, remove, status, new

### 4.1 Common rules

- **Never silent, never in the person's checkout.** Every operation that writes computes a **plan**
  first (pure: rendered files, the diff per file, executable items, warnings, conflicts), then, when
  confirmed, creates a temporary git worktree at `HEAD`, writes there, makes one commit on a new
  branch `harnessed/<op>-<name>-<short sha>` (`chore(harness): apply public/react-vite 1.2.0` and so
  on), removes the worktree and prints the branch and the diff stat. The person merges it or opens a
  pull request. `--dry-run` stops after the plan. `--here` writes into the current working tree
  instead (for a project `new` just created, or by choice), still after showing the plan.
- **The engine's own git runs no repository code:** `-c core.hooksPath=/dev/null` on worktree add
  and commit, `--no-textconv --no-ext-diff` on every diff (as Claudio already does,
  [security-model.md](../security-model.md#what-a-repository-can-make-claudio-run)), and
  `git merge-file`, which runs no merge drivers. The repository's own gates run later, explicitly.
- **Atomic.** A plan with an unresolved conflict writes nothing and leaves the lock untouched. The
  person resolves each conflict as an input (`ours`, `theirs`, or a file with the merged text) and
  runs the operation again: `harnessed update --resolve apps/web/AGENTS.md=ours`. Claudio's screen
  does the same with buttons. This is the lesson of Copier #2954 and cruft: a failed hunk never
  advances the record.
- **The merge touches only claimed paths.** Diffs are computed per claimed file, never over the
  index, so a large repository cannot push the patch past a limit and lose edits (Copier #2954).
- **Adopting into an existing repository** is the common case. A path the harness wants to own that
  already exists with other content is a two-way decision in the plan: `skip` (default: the file
  stays the team's and the claim is dropped), `replace`, or `adopt` (the team's file becomes the
  current version and the harness's the base, so the next update merges). For `keys`, an existing
  different value is the same decision per key.
- **Local edits are never lost.** No mode writes over a change the team made without a three-way
  merge, and a merge that cannot be made stops.

### 4.2 `apply`

`harnessed apply <library>/<harness>[@version] [--target apps/web] [--param k=v]`: resolves the
version (section 6.5), the `requires` closure and the order; renders; runs the adapters; builds the
plan; asks (or reads the caller's consent, section 6.3); writes; runs the dependency lockfile refresh
and `when: apply` scripts that were consented, in the worktree; commits; records the lock entry.

### 4.3 `update`

`harnessed update [<harness>] [--to version]`: re-renders the base from the lock (checked by hash),
renders the new version with the recorded answers (new parameters take their default or are asked),
then per claim applies the mode's rule (section 1.2). Executable items whose hash changed, and new
ones, need consent again; unchanged ones do not. An item declined earlier with the same content is
left out again without asking; one whose content changed is asked again (section 6.3). Deleted
claims (in the old version, not in the new) are removed by the `remove` rules. The lock entry is
replaced only when the whole plan wrote.

### 4.4 `remove` and `status`

- `harnessed remove <harness> [--target]`: the remove column of section 1.2; `when: remove`
  scripts with consent; the lock entry goes; what was kept because the team edited it is listed in
  the commit message and the output, and is the team's from then on.
- `harnessed status [--fetch]`: read only. Per application: up to date; an update available (only
  versions past the wait, section 6.5); drift per claim (edited, deleted, markers broken); revoked;
  **executable content changed since apply** (a hook script edited by hand is shown as a warning,
  because Claudio's consent covered the old content). `--check` exits non-zero on drift of executable
  items or a revoked harness, for CI. What the person declined was never written, so it is not
  drift.

### 4.5 `new` and `init`, from a starter

- `harnessed new <harness> <dir>` creates `<dir>` (refused if it exists and is not empty), runs the
  harness's `create` entry there, then applies the harness with `--here`, then `git init` and a first
  commit if the `create` step made no repository. `harnessed init <harness>` does the same in the
  current empty directory. A caller without a terminal answers in two calls: `create` first, then
  `--resume` with the apply's answers (what JSON settled, section 15).
- `create` is `{ command: ["pnpm", "dlx", "@tanstack/cli@0.73.3", "create", "{{h:project.name}}", …],
  network: true }`: an argv (no shell), a **pinned** version (the library refuses `@latest` and
  ranges), non-interactive flags (spike S4 found them per stack: `docs/spikes/s4-starters.md`), and the
  files it is expected to produce (`expects: ["package.json"]`), checked after it runs. It is always
  an executable item. Spike S4 findings that change the design: npm CLIs run as `pnpm dlx <pkg>@<exact>`
  (not `pnpm create`); `cargo new` and `go mod init` have no version to pin, so their `create` carries a
  requirement on the tool instead; the pnpm monorepo has no CLI and is not a starter (its files are
  seeded); `create` must not install (`--no-install`, `--skip-install`, `--no-immediate`) so the
  engine's install step makes the one lockfile; and the CLI's own files (`AGENTS.md` from Nest,
  `pnpm-workspace.yaml` from TanStack) merge with the harness's, they are not overwritten.

## 5. Adapters

An adapter turns the neutral intent into files with modes; the engine then treats them like any
`files/` entry. Adapters are part of the engine, versioned, and deterministic.

```ts
interface Adapter {
  id: 'agents-md' | 'claude-code';   // later: 'cursor', 'copilot', …
  version: string;
  /** Returns the files and keys to write for one part at one target, and what it could not express. */
  render(intent: Intent, ctx: { part: 'root' | 'package'; target: string; rootRel: string }): {
    files: FileWrite[];              // path, mode, content
    keys: KeyWrite[];                // file, pointer, value
    warnings: { item: string; reason: string }[];
  };
}
```

**The intent** is the vendor-neutral vocabulary: instruction sections; path-scoped rules (`paths`
globs); skills (Agent Skills directories, portable front matter only: `name`, `description`,
`license`, `compatibility`, `metadata`, `allowed-tools`); agents (`name`, `description`, prompt,
`tools` hint, `tier: deep | standard | fast` instead of a model id); commands (a prompt with
arguments); hooks as neutral events (`after-edit` with globs, `before-stop`, `session-start`,
`before-shell`) each with a script from `intent/hooks/` and a `blocking` flag; and permissions
(`deny` command patterns; `allow` only for named commands, never wildcards).

| Intent | `agents-md` | `claude-code` |
| --- | --- | --- |
| Instructions | A `section` in `AGENTS.md` at the target | A `section` in `CLAUDE.md` holding `@AGENTS.md` (created if absent; a team's existing `CLAUDE.md` gets the section added) plus Claude-only lines, if any |
| Path-scoped rules | A "When working on `<glob>`" subsection in the target's `AGENTS.md` | `.claude/rules/harnessed-<name>.md` with `paths:` (`owned`) |
| Skills | Not written: no cross-tool skills location was verified on 2026-12-22 | `.claude/skills/<name>/` (`owned`) |
| Agents | Not written | `.claude/agents/<name>.md` (`owned`); `tier` → `opus`/`sonnet`/`haiku` |
| Commands | Not written | `.claude/commands/<name>.md` (`owned`) |
| Hooks | Not written; a warning says the gate only runs in CI and local gates | `.claude/hooks/harnessed/<harness>/<script>` (`owned`, executable) and entries in `.claude/settings.json` `hooks.<Event>` (`keys`, by value): `after-edit` → `PostToolUse` on `Edit\|Write`, `before-stop` → `Stop` (exit 2 blocks), `session-start` → `SessionStart`, `before-shell` → `PreToolUse` on `Bash` |
| Permissions | Not written | `.claude/settings.json` `permissions.deny` and narrow `permissions.allow` (`keys`) |

- Every file and key an adapter writes is a claim like any other (section 1.4).
- An intent an adapter cannot express is a **warning in the plan**, so the person knows a gate exists
  only in CI for that tool. Nothing is dropped silently.
- The `claude-code` adapter never writes `env`, `apiKeyHelper`, `permissions.defaultMode`,
  `enableAllProjectMcpServers`, `enabledMcpjsonServers`, `.mcp.json`, `enabledPlugins` or
  `extraKnownMarketplaces` in v1: the first ones are the keys of past CVEs (a repository leaking the
  API key or starting servers before trust), and MCP servers and plugins are left out of v1
  (section 12). The engine refuses them even if a harness's `files/` tries to write them.
- If a person set Claude Code to read both `CLAUDE.md` and `AGENTS.md`
  (`claude-md-and-agents-md`), the import loads `AGENTS.md` twice; the adapter's documentation says
  so, and nothing in the repository can change that user setting.
- A new adapter (Cursor, Copilot) is a new engine release: harnesses do not change, and an `update`
  with `--adapters +cursor` adds its files to existing applications.

## 6. Security

The engine writes files that run: hooks run in every Claude Code session, CI workflows run on every
push, scripts and `create-*` CLIs run at apply. **Claude Code in `-p` and SDK sessions treats the
folder as trusted, so committed hooks run in Claudio's chats with no trust dialog**, and accepting
the interactive trust dialog starts everything a repository declares ("TrustFall"). The only gate
between a harness author and the person's machine is the apply step.

### 6.1 The permissions manifest

`permissions.json` lists everything the harness can execute or widen, per part:

```json
{
  "hooks":   [{ "event": "before-stop", "script": "intent/hooks/typecheck.sh", "why": "Block the end of a turn while tsc fails" }],
  "scripts": [{ "id": "postapply-format", "command": ["pnpm", "exec", "biome", "format", "--write", "."], "when": "apply" }],
  "create":  { "command": ["pnpm", "create", "@tanstack/start@1.x.y"], "network": true },
  "dependencies": { "npm": ["@biomejs/biome@2.3.4", "vitest@3.2.1"] },
  "ci": [{ "file": ".github/workflows/ci.yml", "permissions": { "contents": "read" }, "secrets": [], "actions": ["actions/checkout@<sha>"] }],
  "packageScripts": ["lint", "typecheck", "test"],
  "settings": ["/hooks/Stop", "/permissions/deny"],
  "network": ["registry.npmjs.org"]
}
```

- **Enforced, not informational.** Validate (in the library's CI and in every plan) computes the
  executable items from what the harness really writes and fails if one is not declared, or if a
  declared CI workflow asks for more `permissions` than listed. Third-party actions must be pinned
  by commit SHA.
- **Diffed on update.** An update that adds or changes an entry shows it as new and needs consent.

### 6.2 What counts as executable

A rendered item is executable when it is: a hook script or a `hooks` key in tool settings; a file
under `.github/workflows/`, `.githooks/`, `.husky/`, or a `lefthook.yml`/`.pre-commit-config.yaml`;
a `package.json` `scripts` key or any lifecycle script name; a file with the executable bit or a
`#!` line; a `Makefile`, `justfile` or `build.rs`; a `permissions.allow` entry; a dependency added or
changed; a `scripts` or `create` entry. Everything else is text.

### 6.3 Consent

- Every executable item has an id and a sha256 of its exact content (the file's bytes, the key's
  value, the argv). A plan has a hash over all of them.
- **The engine refuses to write or run an executable item whose hash the caller did not accept.**
  In a terminal, `harnessed` shows each item with its content and asks one by one ("no" declines
  it). Non-interactive, it needs `--accept <id>=<sha256>` or `--decline <id>` per item (as `claude
  plugin install --accept-command <sha256>` does); there is no "accept all" flag, and an item
  neither accepted nor declined stops the operation: silence is never consent. Text-only items need
  only the plan confirmation.
- **Claudio's apply screen is the consent point** (section 10.3): the person sees each item, its
  content and its `why`, and accepts or declines it on its own; Claudio passes exactly those hashes
  and the declined ids. A declined item is not written, and neither is what only exists for it (a
  declined hook leaves its script out too, a declined script the hook entry that runs it); every
  other item is kept, and the plan and its hash are made again over what will really be written. A
  declined `create` stops `new`. The lock records each decline with the hash of the content
  declined, so `status` does not call it drift and an update asks again only when it changes
  (what DECLINE settled, section 15).
- Scripts and `create` run in the temporary worktree, with argv (no shell), a timeout, output
  captured and shown, and an environment with no credentials: in Claudio through `childEnv`
  ([security-model.md](../security-model.md#what-a-child-process-inherits)), in the engine through
  the same rule as an injected `exec` function. Dependency lockfiles are refreshed without running
  dependency code where the manager allows it (`pnpm install --lockfile-only`, `npm install
  --package-lock-only`, `cargo generate-lockfile`, `go mod tidy`); where it does not, the install is
  an executable item with lifecycle scripts disabled.

### 6.4 Hidden text and instruction checks

Every text file of a harness, every rendered output and every answer is refused if it contains
zero-width characters (U+200B–U+200F, U+2060–U+2064, U+FEFF), bidirectional controls (U+202A–U+202E,
U+2066–U+2069), tag characters (U+E0000–U+E007F) or other format characters (Unicode category Cf),
except U+200D inside an emoji sequence. The checks run at validate (library CI), at plan time and at
apply, because review in a pull request does not show them (Rules File Backdoor, GlassWorm).
Instruction files also fail validate when they contain an external `@` import, a URL to fetch and
run, or a command to install something not declared in the manifest.

### 6.5 Pinning, the wait, and revocation

- Applications pin the library's **full commit SHA** and the harness directory's tree SHA; a moved
  tag or a force-push cannot change an applied harness, and an update is a new pin.
- **A version is offered only 7 days after it was published** (the merge time CI records in the
  index). Every attack in the research was live for hours (chalk ~2 h, Nx ~5 h, a trojanized editor
  extension ~11 h); 7 days covers them with room. `--to <version>` can still name a newer one, with
  a warning; Claudio shows it as "new, waiting N days" and offers it only through an explicit action.
  Whether a team's own private library keeps the wait is Q2.
- **Revocation.** The index carries `revoked: [{ id, versions | commits, reason, advisory }]`.
  `apply` refuses a revoked version; `status` and Claudio show an applied revoked one as bad with the
  reason, and offer `remove` or an update. Claudio re-reads the indexes of the libraries in use once
  a day.
- The engine is published from GitHub Actions with npm Trusted Publishing and provenance; Claudio
  pins it to an exact version in its own lockfile, and Renovate-style updates of it go through
  Claudio's normal review.

## 7. Stack detection and recommendations

`detect` in the manifest is a list of declarative facts, all of which must hold, per target:

```json
"detect": [
  { "file": "package.json" },
  { "dependency": "react" },
  { "not": { "dependency": "@tanstack/react-start" } },
  { "not": { "file": "nest-cli.json" } }
]
```

Facts: `file` (exists, glob), `dependency` (npm, any dependency kind; `cargo`, `go` module), and
`workspace` (`pnpm`, `cargo`, `go`…). The engine returns, per target, the matching harnesses with the
facts that matched, and notes what is already present that a harness would set up (a `biome.json`,
an existing `AGENTS.md`, a CI workflow), so the plan can say "kept yours" in advance. Claudio shows
the matches as recommendations with their evidence; no model is involved, so a recommendation is
reproducible and costs nothing.

## 8. Libraries

### 8.1 Layout and index

```
harnessed-library/
  harnesses/<name>/            one harness per directory (section 1)
  index.json                   generated by CI on merge, never edited by hand
  CODEOWNERS                   a maintainer per harness directory
  .github/workflows/           validate, fixtures, index
```

`index.json`: `{ schema, library: { name, namespace }, harnesses: [{ id, path, summary, stacks,
detect, maintainers, versions: [{ version, commit, tree, publishedAt, engines, adapters, evalReport? }] }],
revoked: [...] }`. The namespace of the public library is `public`; a private library declares its
own, and two libraries with one namespace cannot both be configured. A private library may skip CI:
`harnessed library index` builds the index locally from its tree.

### 8.2 The public library's review flow

1. A pull request changes one harness directory (CI refuses more than one; a new version must bump
   `version`).
2. CI runs `harnessed validate` (schema, claims, permissions completeness, hidden text, instruction
   budget, pinned `create` and actions), applies the harness to each fixture with `--here`, and runs
   the harness's own `checks` on the result (the starter must lint, typecheck, test and build).
3. The eval report (section 9) is attached as `evals/report.json`, produced by a maintainer through
   Claudio, and CI checks it names the harness's current tree SHA (Q3).
4. The owner or the directory's maintainer reviews and merges (squash). CI on `main` regenerates
   `index.json`, records `publishedAt`, and tags `<name>@<version>`.
5. Revocation is a pull request to `index.json`'s `revoked` list, the only hand edit CI allows.

### 8.3 Private libraries

Any git URL the person's own git can fetch (SSH keys or credential helpers; the engine never asks for
a credential and never stores one, as Claude Code does for private marketplaces). The same format and
index. Claudio lists configured libraries in Settings; adding one fetches its index and shows its
namespace.

### 8.4 Where Claudio keeps what

| What | Where | Why |
| --- | --- | --- |
| Configured libraries (URL, namespace, wait) | `harness-libraries.json` in the data dir | A settings-shaped document |
| Fetched indexes and rendered bases | `<data>/harnessed/cache/`, content-addressed | Derived, disposable |
| Applications | `harnessed.lock.json` in the repository | The repository is the source of truth; Claudio does not copy it |
| Consents (who accepted which item hash, for which plan, when) | SQLite table `harness_consents`, rows, with a migration in `packages/core/src/db.ts` | An accumulating record two processes may write |
| Measurements | The existing eval runs' tables, with the harness ref as a variant (section 9) | Already rows |

## 9. Measuring whether a harness helps

The evidence says context files help little on average (developer-written `AGENTS.md`: +2.4 points,
not significant; generated ones slightly harmful; cost +20–23 %), help clearly when they carry facts
the model cannot know, and that deterministic gates (a linter that rejects bad edits) do help. So:

- **Deterministic gates are the main signal.** A harness's eval cases are tasks on a fixture (or the
  person's project at a pinned commit) whose success is the harness's own `checks` passing after the
  agent's change, plus the case's expectations in Claudio's existing format (tools, commands, files).
  No model judge in v1.
- **Two arms, same tasks:** the base commit without the harness, and the harness branch. Claudio's
  instruction evals gain a variant kind "git ref", so the arms run through the engine that already
  exists ([evals.md](../evals.md)): one housekeeping chat per sample in a detached worktree,
  `--max-budget-usd` per sample, the CLI surface already listed in [cli-surfaces.md](../cli-surfaces.md).
- **Reported beside success:** cost (the CLI's `total_cost_usd`), steps (tool calls), turns, how
  often a blocking hook fired and how often the agent recovered after it, and the instruction lines
  and tokens the harness adds. pass@k over at least 5 samples per case per arm; differences under the
  noise are shown as "no measurable difference", never as a win.
- **In the library:** a version enters the reviewed tier and earns "measured" on its card only with a
  report that shows no regression in gate success against the baseline. Stars do not exist.
- **In a project:** "Measure" on an applied harness runs the harness's cases (or the project's own
  evals) on both arms with the person's consent to the cost ceiling. Before and after rates of
  orchestration verification failures are shown as an observation, labelled as not controlled.

## 10. Claudio

### 10.1 What Claudio adds over the engine

Library browsing; detection per workspace package and recommendations; the plan shown with
`DiffView` and the permissions beside it; consent item by item; the branch created in a Claudio
worktree, then merged locally or opened as a change request through the project's code host
([code-hosts.md](../code-hosts.md)); status and update notices; the harness's `checks` offered as the
project's verification commands (the person confirms; never automatic); measuring; and the starter
in the new-project wizard.

Claudio imports `@yeyo11/harnessed` as a library (no shell-out): `detect`, `plan`, `execute`,
`status`, `libraries`. `execute(plan, { planHash, consents, declined, resolutions, exec })` recomputes the plan,
refuses if its hash differs from the one the person saw, and uses Claudio's `exec` (with `childEnv`,
process tracking and the time limits). A new core service `HarnessService` in
`packages/core/src/harnesses/` wraps it.

### 10.2 The contract

Types in `packages/shared/src/types.ts`, a "harnesses" section: `HarnessLibrary`,
`HarnessSummary` (from an index entry), `HarnessDetection` (target, matches, evidence),
`HarnessApplication` (from the lock, with status per claim), `HarnessPlan` (files with mode and
unified diff text, executable items with id, kind, content, hash and `why`, warnings, conflicts,
`planHash`), `HarnessConsent`, `HarnessResolution`, `HarnessOperationResult` (branch, commit, kept
items). Then `pnpm --filter @claudio/api openapi:schemas`.

| Method | Route | What |
| --- | --- | --- |
| GET | `/harness-libraries` | Configured libraries |
| PUT | `/harness-libraries` | Replace the list (person only) |
| GET | `/harnesses` | Browse: every library's harnesses, filter by stack and text |
| GET | `/harnesses/:library/:name` | One harness: versions, README, permissions, eval report |
| GET | `/projects/:id/harnesses` | Applications from the lock, status, detection and recommendations per target |
| POST | `/projects/:id/harnesses/plan` | `{ op, harness, version?, target?, params?, resolutions? }` → `HarnessPlan` |
| POST | `/projects/:id/harnesses/execute` | `{ planHash, consents, resolutions }` → `HarnessOperationResult` (person only) |
| POST | `/projects/new-from-starter` | Starter: the `new` flow inside the wizard (person only) |

Every write route is of the `person` class: a chat's token gets `403`, as for evals and lessons
([security-model.md](../security-model.md#chat-tokens)); a new section "Harnesses" in
`security-model.md` says so. Each route gets a summary and tag in `apps/api/src/openapi/routes.ts`
and a row in [rest-api.md](../rest-api.md).

### 10.3 Screens

| Screen | Where | Design round with references first? |
| --- | --- | --- |
| **Harness tab of a project** | A tab `?view=harness` on the project page, beside Recursos, for any project that is a git repository; no module switch. A tree: the root and each workspace package, its applied harnesses with status (up to date, update after the wait, drift, revoked), its recommendations with evidence, and the actions Apply, Update, Remove, Measure | **Yes**: a new screen with a per-package tree and statuses |
| **Apply review** (plan, diff, consent) | Full page from any Apply/Update/Remove. Left: the files list with mode badges (`FileMap`); centre: `DiffView` per file from the plan's unified text; a list of executable items, each with its content, `why` and an accept control from `packages/ui/src/components/controls`; conflicts with Keep mine / Take the harness's / Edit; the one primary action "Create branch" | **Yes**: per-item consent of executable content is a new pattern, and the most important screen of the plan |
| **Library** | `/harnesses`, reached from Settings → Extensions (a "Harnesses" row) and from the Harness tab; cards by stack with "measured" and maintainers, a detail with versions, permissions and README | **Yes**: a new browsing page |
| **Libraries setting** | Settings → Extensions → Harnesses: the list of libraries, add by URL, the wait | No: a settings row in the existing pattern |
| **Starter in the new-project wizard** | "Where" gains "From a starter"; picking one shows its params and its `create` command for consent; the template step stays (Claudio's configuration) | Light: extend the `NuevoProyecto` reference; a round only if the owner asks |
| **Measure results** | The existing evals run view with the two arms as variants | No |
| **Resources tab** | Files an application owns show "from public/react-vite 1.2.0"; editing them stays allowed and the note says the next update merges | No |

Every screen follows [design-system.md](../design-system.md): tokens only, dark first and both
themes, status colours with words (ok up to date, warn update waiting or drift, bad revoked or a
failed operation), mono only for paths, ids, hashes and commands, the gradient on the one primary
action ("Create branch"), and `en`/`es` parity through i18n with the glossary (the Spanish name of the
tab is the glossary's call in the design round). Before building the three marked screens, the owner
runs a design round with references (`design-with-references`), and the result is added to
`docs/design-system/reference/`.

### 10.4 Templates, Resources, the assistant

- **Project templates suggest harnesses.** `software` and `library` show, in the wizard's summary
  (import) and in the empty Harness tab, the detected recommendations; a template never writes files,
  a harness never changes Claudio's modules, team or board.
- **Resources** read the lock to badge owned files (above). The project assistant does not propose
  harnesses in v1: recommendations are deterministic.

## 11. The one rule

- The engine never talks to an agent. It writes files each vendor documents as its interface
  (`AGENTS.md`; Claude Code's `CLAUDE.md` with `@` imports, `.claude/rules` with `paths:`,
  `.claude/skills`, `.claude/agents`, `.claude/commands`, `.claude/settings.json` hooks and
  permissions), and runs git and the stacks' own CLIs.
- Claudio reaches Claude Code only to measure, through the instruction evals' existing row in
  [cli-surfaces.md](../cli-surfaces.md). A new row "Harness files" records which documented files
  the `claude-code` adapter writes, with the CLI version they were checked against (spike S2), and
  the CLI canary gains a check that a written rule and a written hook load on the current CLI.
- No `claude plugin` command is used in v1 (plugins are left out, section 12).

## 12. Left out of v1

- MCP servers (`.mcp.json`) and Claude Code plugins (`enabledPlugins`, marketplaces, vendored
  `@skills-dir` plugins): the highest-risk keys after hooks, and plugins need a per-clone install.
- Adapters other than `agents-md` and `claude-code`.
- Per-package CI jobs; Windows for hook scripts (POSIX `sh` only).
- Lessons proposed upstream to a team's harness; the assistant proposing harnesses; a model judge in
  measurements; contradiction detection between harnesses beyond spike S3.
- Signed indexes (Sigstore) and a hosted index; ranges in `dependencies`.
- The mesh carrying private libraries between devices.

## 13. The first harnesses

| Harness | Scope | What it carries |
| --- | --- | --- |
| `public/monorepo-pnpm` | root | Root `AGENTS.md`/`CLAUDE.md` section (layout, commands, how packages relate), Biome base (`extends`), base `tsconfig` (strict, `noUncheckedIndexedAccess`), CI workflow (install, lint, typecheck, test, build workspace-wide; actions pinned by SHA), release-please manifest mode (`keys` per package path), a `before-stop` typecheck hook, `.gitignore` section |
| `public/tanstack-start` | both | Starter (`create` pinned), instructions on server functions, routing and loaders that the model may not know, Vitest, Biome and `tsconfig` stubs, `checks`, a skill for adding a route |
| `public/react-vite` | both | Starter via `create-vite` (pinned, React + TS), instructions, Vitest and Testing Library, Biome, `tsconfig` strict, an `after-edit` format hook, `checks` |
| `public/nestjs` | both | Starter via the Nest CLI (pinned), instructions (modules, DI, DTO validation), Jest or Vitest per param, Biome, `checks`, a skill for adding a module with tests |
| `public/rust` | both, Cargo workspace aware | Starter via `cargo new`, `[workspace.lints]` (`keys`), `clippy.toml`, `rustfmt.toml`, CI (fmt, clippy `-D warnings`, test), an `after-edit` `cargo fmt` hook, `checks` |
| `public/go` | both, `go.work` aware | Starter via `go mod init`, `golangci-lint` config, CI (vet, lint, test with `-race`), an `after-edit` `gofmt` hook, `checks` |

Each carries at most 60 lines of instructions in all, only facts the model lacks or project
commands (the evidence's recommendation), and eval cases where its gates decide success.

## 14. Spikes (before the build)

| Spike | Question | Model |
| --- | --- | --- |
| S1 | A format-preserving editor for JSON/JSONC, YAML and TOML that keeps comments and order on set and delete; if TOML has none good enough, `keys` in TOML is limited to whole tables the harness owns | sonnet. **Done:** `jsonc-parser`, `yaml`, `@decimalturn/toml-patch`; no TOML limit needed; see `docs/spikes/s1-keys.md` |
| S2 | On the current CLI: `CLAUDE.md` with `@AGENTS.md` loads `AGENTS.md`; a package's `CLAUDE.md`, `.claude/rules` and `.claude/skills` load on demand; project settings hooks are read only from the start directory; a package-guarded `PostToolUse` hook gets the edited path | sonnet |
| S3 | Can `/doctor prompt-audit` run in `-p` and give a parseable result? | haiku |
| S4 | Pinned, non-interactive starter commands for TanStack Start, `create-vite`, Nest CLI, `cargo new`, `go mod init`; their output files | sonnet |

## 15. Tasks

Two machines ([the orchestrator's rule](#machines)): this PC is nearly out of disk, so everything
that installs dependencies, builds, runs `create-*` CLIs or the e2e suite runs on **PC-Rati**. This PC
takes the spikes that only need the CLI, reviews and the design round. Ownership lists are disjoint;
merges go one at a time.

### Machines

- **Prerequisite P0 (owner, 10 min):** Node 22, pnpm, Rust (cargo, clippy, rustfmt), Go and
  golangci-lint on the PATH of PC-Rati's Claudio; create the empty repositories `yeyo11/harnessed`
  and `yeyo11/harnessed-library`, and an npm Trusted Publisher for `@yeyo11/harnessed`.

### Engine (`yeyo11/harnessed`, PC-Rati)

| Task | What | Owns | Model | Done when |
| --- | --- | --- | --- | --- |
| E1 | Format and validate | `src/format/**`, `src/validate/**`, `schema/*.json`, their tests | opus | Manifest, permissions and index JSON Schemas; `validate` refuses: undeclared files, unknown placeholders, sections in JSON, every hidden-text range of 6.4, undeclared executables, instruction sections over budget, unpinned `create` or actions; each refusal has a test |
| E2 | Renderer, detection, workspaces | `src/render/**`, `src/detect/**`, `src/workspace/**`, tests | sonnet | `{{h:…}}` only, `when` predicates, built-ins; members for pnpm, npm, yarn (both forms), bun, Cargo (members and exclude) and `go.work` on fixtures; detection returns evidence |
| E3 | Modes, merge, lock | `src/modes/**`, `src/merge/**`, `src/lock/**`, tests | opus | Each mode's apply, update and remove rules of 1.2 with a test per cell; three-way merge through `git merge-file`; keys by value for arrays; base re-render checked by hash, mismatch stops; lock written sorted; a property test: no sequence of local edits and updates loses a local line without a reported conflict |
| E4 | Operations and git | `src/ops/**`, `src/git/**`, `src/cli/**`, tests | opus | `apply`, `update`, `remove`, `status`, `new`, `init`, `--dry-run`, `--here`, `--resolve`; temporary worktree and branch, one commit, hooks path nulled, no textconv; a conflict writes nothing and leaves the lock byte-identical (tested); composition order, cycles and claim conflicts |
| E5 | Consent and execution | `src/consent/**`, `src/exec/**`, tests | opus | Item hashes and plan hash; refusal of any executable without an accepted hash (tested per kind of 6.2); argv only, timeout, scrubbed env, injectable `exec`; lockfile-only refresh per manager |
| E6 | Adapters | `src/adapters/**`, tests | opus | `agents-md` and `claude-code` per the table of section 5, warnings for what is not expressed, forbidden settings keys refused, package hooks lifted with a path guard; golden-file tests |
| E7 | Libraries | `src/library/**`, tests | sonnet | Fetch by git with the person's credentials, cache, index read and `library index`, 7-day wait from `publishedAt`, revocation, namespaces unique |
| E8 | Release and docs | `README.md`, `docs/**`, `.github/workflows/**`, `package.json` | sonnet | Trusted Publishing with provenance; README with the format, the modes, the CLI, the security model; `npx @yeyo11/harnessed --help` works from the published package |
| E9 | Update pull requests (owner, 2026-12-22) | `src/update-pr/**`, `action/**` (a reusable GitHub Action), `templates/gitlab-ci/**`, their tests | opus | `harnessed update --pr` renders the update on a branch and opens or refreshes one pull or merge request per harness through the code host's API (GitHub, GitLab), with the diff, the changelog and the permission changes in its body; a conflict opens it as a draft saying which hunks; executable changes are never applied by the bot: the PR says they wait for a person's consent in Claudio or `harnessed update` locally; the 7-day wait applies; a scheduled workflow file a harness may install (with consent, like any CI change) runs it with the repository's own token |

#### What E1 settled (2026-12-22)

- **Stack.** Node >= 22, pnpm, ESM, TypeScript strict (TypeScript 7.1, `noUncheckedIndexedAccess`,
  `exactOptionalPropertyTypes`, no `any`), Biome for lint and format, **Vitest** for tests
  (co-located `src/**/*.test.ts`; test helpers under `test-support/` directories, left out of the
  build), and **`tsc`** for the build (`tsconfig.build.json` to `dist/`). `pnpm lint`,
  `pnpm typecheck`, `pnpm test`, `pnpm build`. The CLI entry is `src/cli/index.ts` (help only; E4
  owns the commands); the library entry is `src/index.ts`.
- **Runtime dependencies**, each audited and kept to one job:
  - `ajv` (8.x, JSON Schema 2020-12): validates `harness.json`, `permissions.json` and `index.json`
    against the schemas in `schema/`, which ship in the package. Writing a validator for the subset
    the schemas use would be more code to audit than the dependency.
  - `yaml` (2.x, no dependencies of its own): parses CI workflows to check their `permissions`,
    secrets and `uses:` pins (section 6.1), and YAML values for hidden text written as escapes.
    Spike S1 may choose it for format-preserving YAML edits as well.
- **`permissions.json`** gains two categories the example did not show: `allow` (the commands the
  intent's `permissions.allow` lists) and `files` (`{ path, why }` for any other written file that
  runs: git hooks, a Makefile, a justfile, `build.rs`, a `#!` line or the executable bit, and
  scripts inside skills, by harness path). `why` is required on `hooks` and `files`.
- **Validate's rules where the plan left the detail open**, all with tests:
  - The instruction budget counts every line (blank ones too) of the instruction sections plus the
    bodies of rules (front matter excluded), because the `agents-md` adapter writes rules into
    `AGENTS.md` too.
  - `package.*` built-ins are refused in the root part, which serves every package at once.
  - A placeholder in a file without `template: true` is a warning; malformed `{{h:` is an error.
  - A workflow must set `permissions` (at the top or on every job); `read-all`/`write-all`,
    `secrets: inherit` and reading the whole `secrets` context are refused; `GITHUB_TOKEN` needs no
    declaration (its power is `permissions`). Actions and reusable workflows are pinned by a full
    commit SHA, container images by digest, and declared exactly as used.
  - `create` and scripts: an argv whose program is a shell is refused; a package runner (`npx`,
    `bunx`, `npm create|init|exec`, `pnpm create|dlx`, `yarn create|dlx`, `bun create|x`) must
    name an exact version; any other program with `network: true` is refused, since its pinning
    cannot be checked.
  - Hidden text: tag characters are refused even inside emoji flag sequences (only U+200D between
    emoji is excepted); JSON and YAML files are also scanned after parsing, so escapes do not hide
    characters; file names are scanned. A file is text when it is UTF-8 without NUL bytes; only
    `owned` or `seed` files with a binary extension may be binary.
  - Symbolic links, paths with `..`, `.git` or `.harnessed/` (the engine's), and files outside the
    format are refused. The settings keys of section 5 and `.mcp.json` are refused when a harness's
    `files/` writes them (E6 refuses them in the adapters).
  - Instruction files fail on an external `@` import (absolute, `~/`, `../`, or a URL; code spans
    and blocks excluded), a fetch-and-run command, or an install command for a package the manifest
    does not declare (pip, gem, brew and system managers always, since they cannot be declared).
  - The harness's copy of a `keys` file must be plain JSON or YAML. TOML values are not parsed
    until S1 picks a parser, so a `Cargo.toml` `keys` entry is checked by crate name only.
- **API for the next tasks:** `validateHarness(source)`, `validateHarnessDir(dir)`,
  `validateIndex(data)`, `findHiddenText(text)` (for rendered output and answers at plan and apply),
  `scanPlaceholders`/`BUILT_INS` (for the renderer), `commentSyntaxFor`/`sectionMarkers` (for
  sections), `executableFileKind`, `FORBIDDEN_SETTINGS_POINTERS` and `LIFECYCLE_SCRIPTS` (for
  consent and the adapters), and the types of `src/format/types.ts`.

#### What E2 settled (2026-12-22)

No new runtime dependency: `yaml` (already there) reads `pnpm-workspace.yaml`, and the rest is code
in the package.

- **Reading a repository.** Detection and workspaces read through `RepoReader` (`readText`, `list`,
  `kindOf`), with `fsReader(dir)` and `memoryReader(files)`. The disk reader never follows a symbolic
  link, at any depth of a path, and reads only UTF-8 text under 2 MiB, so a link cannot make a
  workspace member or a manifest come from outside the repository. Paths are forward-slash, `.` is
  the root.
- **Globs** (`*`, `**`, `?`, `[set]`, `{a,b}`) are a small matcher in `src/workspace/glob.ts`, because
  `fs.glob` and `path.matchesGlob` are still experimental in Node 22. A wildcard does not match
  names starting with `.` and does not enter `node_modules`.
- **TOML.** `Cargo.toml` is read by a small scanner (`src/workspace/toml.ts`): `[workspace]`
  `members`/`exclude`, `[package] name`, and dependency names in `[dependencies]`,
  `[dev-dependencies]`, `[build-dependencies]`, `[workspace.dependencies]` and `target.*` tables. It
  is not a TOML parser; S1's choice can replace it without changing the callers.
- **Workspaces.** A definition exists only when it declares member patterns: a
  `pnpm-workspace.yaml` that holds settings only (this repository's own) is not a workspace, one
  directory is not a monorepo. pnpm reads only its own file; `package.json` `workspaces` is read for
  npm, yarn and bun (named by the package manager, `npm` when unknown) and ignored under pnpm. A
  member is a directory that matches a pattern and holds the ecosystem's manifest (`package.json`,
  `Cargo.toml`, `go.mod`); `!` entries exclude; Cargo's `exclude` is a path prefix. The root is always a
  target: part `root`, plus `package` when the repository has no workspace or a definition lists `.`
  (section 3.1: a workspace of `.` alone is one package; `.` among others is root and member, and
  appears in the definition's members as `.`, never as a second target). This applies to pnpm, npm,
  yarn, bun, Cargo and `go.work` alike; Cargo needs a `[package]` there. A directory two ecosystems list
  is one target. Cargo's implicit path-dependency members, and a root `[package]` that Cargo makes a
  member by itself, are not followed: only an explicit `.` counts.
- **Package manager:** `packageManager`, then lockfiles in the order pnpm, npm, yarn, bun
  (`bun.lockb` too), then a `pnpm-workspace.yaml`; otherwise unknown, and `{{h:pm}}`, `{{h:pm.run}}`
  and `{{h:pm.exec}}` are errors, never a guess. Commands: `pnpm` / `pnpm exec`, `npm run` /
  `npm exec --`, `yarn` / `yarn exec`, `bun run` / `bunx`.
- **Renderer** (`RENDERER_VERSION = 1`). `renderPart(source, manifest, env)` renders one part at one
  target: files (with the executable bit, the hash, the stub of an `extends` entry at its own path)
  and the intent with its placeholders filled and its hooks' `when` decided. It is pure and
  collects every issue; a render with any issue must not be written. Single pass: an answer that
  contains `{{h:` is not expanded again. File paths are not templated. Rendered output, template or
  not, goes through the hidden-text check, so a parameter cannot bring invisible text in.
- **Answers** (`resolveParams`): checked against the spec with the same rules validate uses for
  defaults; an answer for an undeclared name (a built-in's too) is an error; a string answer may not
  contain control characters (a line break would let an answer add lines to a workflow or an
  instruction file) nor hidden text. The result says which parameters took their default.
- **`when`.** A parameter or a `detected` name that does not exist is an error, not false. The
  `detected` vocabulary the plan left open is `DETECTED_FACTS` (`biome`, `eslint`, `prettier`,
  `typescript`, `vitest`, `jest`, `react`, `vite`, `nextjs`, `tanstack-start`, `nestjs`, `tailwind`,
  `husky`, `lefthook`, `pre-commit`, `github-actions`, `agents-md`, `claude-md`, `claude-settings`,
  `release-please`, `changesets`, `nx`, `turbo`, `rustfmt`, `clippy`, `golangci-lint`); a fact holds
  at the target or at the repository root.
- **Detection.** `detect` facts are evaluated per target, in the target's directory (`workspace`
  facts are about the repository); every fact is evaluated so the evidence shows the ones that
  failed too; a dependency fact without `ecosystem` is npm; a harness with no `detect` is never
  recommended. A recommendation carries the parts that apply at the target, its evidence and the
  `existing` files it would write into or beside, for "kept yours" in the plan.
- **For the next tasks.** E3 gets `RenderedFile` (`mode`, `bytes`, `hash`, `destination`, `stub`);
  E4 builds the environment (`createEnv`, with `projectName` and `pm` from the workspace) and
  composes `detectWorkspace`, `detectedFacts` and `renderPart`; E6 gets `RenderedIntent`. Validate
  does not yet check `detected` names against `DETECTED_FACTS`.

#### What E3 settled (2026-12-22)

- **Where it lives.** `src/modes/` plans one application (`planApply`, `planUpdate`, `planRemove`)
  over **claims**: rendered content already placed at repository paths (`owned`, `seed`, `section`,
  `keys`, `extends`; E4 builds them from the renderer and the adapters). A plan reads files through
  a `read` function and never writes; it returns `writes` (before and after per file), `outcomes`
  (plain English, `attention` on what the person must read), `decisions`, `conflicts` and the lock
  `record`. **Atomic:** with any conflict or a base mismatch, `writes` is empty and there is no
  `record`; `preview` still holds the would-be changes for the diff. Claims sharing a file compose
  in order. `src/merge/` is `git merge-file --stdout` in a fresh temporary directory, with system
  and global git config off (no drivers, no repository code, deterministic markers); `src/lock/`
  reads, checks and writes the lock.
- **Resolutions** are one map from claim id to `ours`, `theirs`, `adopt` or `{ content }`, with
  `skip` = `ours` and `replace` = `theirs` for the apply decisions of section 4.1. Claim ids: the
  path for whole files (the base path for `extends`), `<file>#<harness>#<section>` for sections,
  `<file>#<pointer>` for keys, `<config>#/extends` for the extends link. `adopt` answers only an
  apply decision, never a conflict.
- **Base check.** `verifyBase` compares the re-rendered old claims with the lock's hashes, both the
  hashes and the set of claims; any difference stops update and remove (`stop.reason:
  "base-mismatch"`). Hashes: sha256 of the bytes (whole files), of the block with LF line ends and a
  final one (sections), of the canonical JSON of the value with sorted keys (keys).
- **`keys` update rule, made explicit:** current = new → nothing; new = base → the team's value
  stays (a key the team deleted stays deleted); current = base → set new; anything else is a
  conflict carrying the three values. The table's two rules alone would call every team edit of a
  key the harness did not change a conflict. **Arrays** are owned entry by entry: entries the new
  version drops are removed by value, entries it adds are appended, the team's entries are never
  touched, and an owned entry the team already had at apply is recorded as `shared` and left by
  remove. A parent that is not an object, or a file that does not parse, is a conflict only `ours`
  settles.
- **`section` placement:** a new block goes at the end of the file after one blank line; remove
  takes that blank line too, so apply then remove gives the file back byte for byte (when it ended
  with a line end). The file's line ends and byte order mark are kept. Broken markers stop the
  update; `ours` gives the section up (the claim is dropped), or a merged file that holds the block
  once settles it.
- **`extends` layout:** the base goes to `<target>/.harnessed/<harness id>/<path>` (`extendsLayout`)
  and the config's `extends` names it relatively (`./.harnessed/…`). A config the team already has
  gets the entry added (a decision defaulting to add, since it only adds a list entry and the plan
  shows it); a string `extends` becomes a list. Remove takes out the entry the engine added (in a
  seeded config too, unless `--seeds` deletes it unchanged), never another.
- **The lock** gains, beyond section 2's example: `created` on sections (the application created
  the file, so removing the last block deletes it when empty) and on keys (the shallowest container
  the application created; remove prunes emptied containers up to it, and deletes the file when it
  is `''`), `shared` on keys, `stub` and `link` on `extends` file records, and `dropped: [{ claim,
  reason: skipped | overridden, by? }]` (a claim kept by the person at apply stays the team's on
  every update; E4 writes the `overridden` ones). Keys are sorted alphabetically at every level,
  arrays by identity (applications by harness, part, target; files by path; keys by file and
  pointer…), two-space indentation, final newline. Unknown fields and short SHAs are refused.
- **Editors** (spike S1's choices) go through one safety net: the edited text is parsed again and
  must equal the old values with exactly the intended change, or nothing is written. New TOML
  tables on a key's path are written as `[a.b]` sections (the library's default made them inline),
  the value's own tables stay inline. YAML with several documents is refused; a YAML scalar changed
  in place keeps its quotes and trailing comment.
- **Dev dependency** `fast-check` (pinned) for the property test of section 15: random sequences of
  team edits, harness releases and answers over `owned`, `section` and `keys` (arrays included);
  after every clean update no team line, value or entry is gone, no line the team deleted is back,
  and team text around a block is byte-identical; a conflict writes nothing. The test also fails if
  its runs never merge, conflict or resolve, and a lossy merge or a lossy key rule makes it fail
  with a shrunk counterexample (checked by hand).

#### What E4 settled (2026-12-22)

No new dependency. `src/git/` runs git, `src/ops/` plans and runs operations, `src/cli/` is the
command line.

- **Git.** Every call passes `-c core.hooksPath=/dev/null -c core.fsmonitor=false` (the monitor
  names a program too) and drops the `GIT_*` variables a calling hook may have set (`GIT_DIR`,
  `GIT_INDEX_FILE`…), keeping only identity and config-location ones; every diff passes
  `--no-textconv --no-ext-diff`; commits add `--no-verify`. The worktree is added **detached** at
  `HEAD`; the branch is created only when the commit is made, so a plan that is not written leaves
  no branch. A taken branch name gets `-2`, `-3`. A repository with no commit is refused unless
  `--here`. Harness files of a library are read from git objects (`ls-tree`, `cat-file --batch`),
  never from a checkout; a submodule in a harness is refused, a link is recorded for validate.
- **Planning is done in the worktree** (or the person's directory with `--here`), so what is read
  is exactly what is written onto; `--dry-run` plans there and removes it. The plan is one
  `OperationPlan`: the steps (one per application, in composition order), net writes with the lock
  as one of them, outcomes, decisions, conflicts, stops, warnings, executable items, scripts, the
  lock before and after, and `planHash`. Later steps read what earlier ones write. Any step that is
  not ok empties `writes`; then the lock is not touched (tested byte for byte, in a worktree and
  with `--here`).
- **Paths through symbolic links** are refused for reading and writing, and paths into `.git`, so a
  link committed to a repository cannot make the engine read or write outside it.
- **Targets and parts.** `--target` must be a workspace target. At the root: the parts the root
  target has (`root`, plus `package` without a workspace); a package-only harness at the root of a
  workspace is refused with the list of packages. At a package: its root part at `.` and its
  package part there; a root-only harness with `--target` is refused. A root part already applied
  at the same version is shared (the package is added to `roots`); at another version the apply is
  refused until it is updated. Remove takes the package application, and the root part with the
  last user.
- **Composition.** The `requires` closure resolves each range against the provider's versions
  (highest match); a requirement already applied must satisfy its range. `conflicts` are checked
  both ways within the set and against the applied ids. The order is Kahn's over `requires` and
  `after`, smallest ready id first; a cycle names its members. Ranges are npm's syntax, read by
  `src/ops/semver.ts` (no dependency).
- **Claim collisions** (section 1.4): a whole file (`owned`, `seed`, an `extends` base) collides
  with any other claim on that path; `keys` collide when one pointer is the other or under it;
  sections and an `extends` config shared by two harnesses do not. Against the lock and earlier
  steps, a collision is an error unless the later harness `overrides` the earlier: the earlier
  application's record loses the claim and gains `dropped: overridden, by`, and when the file or
  value is still the earlier harness's base the new claim replaces it by default (otherwise it is
  a decision). On update, claims the lock says were overridden are not applied again.
- **Claims from a render.** `files/` entries become claims at repository paths; a `keys` entry's
  values are read from the harness's copy with the destination's parser; `extends` uses
  `extendsLayout` and seeds the `stub` file's bytes at the config's path. `dependencies` become
  `keys` on `<part base>/package.json` (`/dependencies`, `/devDependencies`) and `Cargo.toml`
  (`/dependencies`, `/dev-dependencies`); Go dependencies are a warning (go.mod is not structured).
- **Seams for E5, E6 and E7.** `HarnessProvider` (`versions`, `resolve`, `load(pin)`),
  `Adapter.render(intent, { harness, part, target, base, rootRel })` returning **repository-relative**
  files (`owned`, `seed`, `section`) and keys, and `Exec(argv, cwd, timeoutMs)`. `gitLibrary(dir)`
  is a provider over a library clone on this machine (`harnesses/<name>`, tags `<name>@<version>`,
  every resolved version validated, `load` checking the pinned tree SHA); the CLI takes `--library
  <dir>` or the lock's `source.library` when it is a local directory. `DEFAULT_ADAPTERS` in
  `src/ops/adapters.ts` is empty until E6 registers its adapters. `spawnExec` (argv, stdin closed,
  kill on timeout, a reduced environment) stands in until E5's runner.
- **Executable items** (`src/ops/items.ts`, the operations' side of E5's consent): ids
  `file:<path>`, `section:<file>#<id>` (a section in a workflow, git-hook or build file),
  `key:<file>#<pointer>` (settings `/hooks`, `/permissions/allow`, `package.json` scripts and
  dependency groups, Cargo dependency tables, whether the pointer is under or above them),
  `script:<id>`, `create`. Hashes: the bytes, the block, the canonical JSON of the value, the
  canonical JSON of the argv. The lock's `exec` records every item the application holds, so an
  update asks only for items whose hash changed and `status` knows what is executable. **The
  operation is refused whole** when any item lacks its accepted hash (fail closed); plan 6.3's
  "a refused item is not written, the rest is" is left to E5 (done by DECLINE: an item must be
  accepted or declined, and a declined one is left out).
- **`--resolve`** answers by claim id or by path (a path answers every claim in that file), with
  `@<file>` for merged content; an answer that matched nothing is a warning.
- **Update** re-renders the base from the pin and verifies it (E3); a base that cannot be loaded or
  rendered stops with a pointer to `--adopt`, which plans the update as an apply over the current
  files (files equal to the new version are claimed, others are decisions). Answers recorded in the
  lock are reused; answers to parameters the new version dropped are discarded with a warning.
  **Gap:** the lock records the answers but not the built-ins (`project.name`, `pm`, `package.*`)
  nor the `detected` facts a render used, so a base re-rendered after one of them changed does not
  match its hash and the update stops (then `--adopt`). Recording them needs a lock field (E3's
  format); until then the stop is the safe failure.
- **Status** checks whole files and sections by hash, keys by the canonical hash, array keys entry
  by entry against the re-rendered base when the provider can load it (otherwise `unchecked`);
  `--check` fails on an executable item that is edited, has broken markers or cannot be checked.
  `--fetch` compares with the provider's latest version (the 7-day wait and revocation are E7's).
- **`new` / `init`** (section 4.5, departure): `create` runs with its working directory an empty
  staging directory beside the destination; if it leaves exactly one directory named after the
  project (`create-vite <name>`, `cargo new <name>`, `nest new <name>`), that is the project,
  otherwise what it wrote is (`go mod init`); the result is moved into the destination. So S4's
  argv run as they are, and a starter cannot write where the engine would then take as the project.
  `expects` is checked before the move. The package manager for `{{h:pm}}` is `--pm`, else the
  new project's own, else the manager that ran `create` (`pnpm dlx …`). The first commit is made
  only when the harness was applied and `create` made no repository.
- **Commit and branch:** `chore(harness): <op> …` with the kept items and the warnings in the body;
  `harnessed/<op>-<name>-<short HEAD>`. With `--here` nothing is committed.
- **CLI.** Exit 0 on success and dry runs, 1 when the operation is refused or not written, 2 on
  usage errors. Without a terminal, every executable item needs `--accept <id>=<sha256>` (the
  refusal prints the lines to copy after the items are shown) and the plan needs `--yes`; in a
  terminal each item is asked on its own, then the plan. `--diff` prints the unified diffs (made by
  `git diff --no-index` on temporary files). `validate <dir>` is wired to E1's validator.
- **Not done here:** an applied harness's own `conflicts` and `requires` are not re-read when
  another one is applied or removed (removing a harness others require is not refused); the
  dependency lockfile refresh after writing (E5's per-manager command) is not run yet.

#### What E5 settled (2026-12-22)

No new dependency. `src/consent/` finds the executable items and checks consent; `src/exec/` runs
commands.

- **Items come from what the plan writes, not from what the harness says it writes.** The input
  is E3's `FileChange` list (each file before and after; several applications' changes to one file
  are read as one, first `before` to last `after`) plus the commands the operation runs. So a
  merge, a resolution the person typed and an adapter's output are covered alike, and only what
  changes is an item: an update asks again for changed and new items only, as section 4.3 wants,
  without reading the lock. A deleted executable is not an item.
- **Kinds** (6.2, plus three the list implies): whole files by path and content
  (`executableFileKind`, plus anything under `.claude/hooks/` as `hook-script` and anything under
  `.github/actions/` as `ci-workflow`, since a workflow runs a local action); in `package.json`
  each changed `scripts` member (`lifecycle-script` for `LIFECYCLE_SCRIPTS`), each changed member
  of `dependencies`, `devDependencies`, `optionalDependencies`, `peerDependencies`, `overrides`,
  `resolutions`, `pnpm.overrides`, and `packageManager`, `trustedDependencies`,
  `pnpm.onlyBuiltDependencies`, `pnpm.patchedDependencies` whole; in tool settings each changed
  `hooks.<Event>` (the event's whole array), each new `permissions.allow` entry, and `statusLine`,
  `otelHeadersHelper`, `awsAuthRefresh`, `awsCredentialExport` (Claude Code runs those commands
  too); in `Cargo.toml` each changed crate of the dependency tables (`target.<cfg>.*` included),
  `[patch.*]`, `[replace]` and `package.build`; in `go.mod` each changed `require`, `replace`,
  `tool` and `toolchain`; and the commands: `script:<id>`, `create`, `install:<target>`. A
  structured file that does not parse is one item, shown whole; a `before` that does not parse
  counts as empty.
- **Ids and hashes.** `file:<path>`; `<kind>:<file>#<pointer>` for values (as E3's claim ids);
  `allow-rule:<file>#<rule>`. The hash is sha256 of the file's bytes, of the canonical JSON of the
  value (the lock's `hashValue`), or of the argv's JSON. Every check computes the hash again from
  the item's content; an item whose `hash` field does not match is refused. **Plan hash:** sha256
  over every item's id and hash, every file change (path, before and after content hash and
  executable bit, text files included) and a caller `context` (operation, harness, version), so
  any byte that differs from what the person saw changes it.
- **Linked items.** A settings hook whose command names a script the plan writes (by its path from
  the repository or from the settings' directory) is linked to it both ways: refusing one refuses
  the other, so no hook runs a missing script. E6 must name the script's path in the hook command.
- **The gates.** `guardWrites(changes, consents)` is the last call before writing: it refuses what
  the engine never writes (`.mcp.json`, the forbidden settings keys when a plan adds or changes
  them; a key the team already had is left alone), then any item not accepted with its current
  hash, and returns the items for the lock's `exec`. `runItem` and `runRefresh` refuse a command
  item before starting it. `--accept <id>=<sha256>` splits at the last `=`; one id with two hashes
  is refused; there is no wildcard.
- **A refused item is left out** by `dropRefused(claims, refused, { base })`: a file item, or any
  item in a file written whole or by section, leaves out every claim on that file; an item inside
  a `keys` value leaves out the claim, or trims only the member or array entry when the claim owns
  a parent; a claim emptied this way is left out. In an update (`base` given) what is left out
  keeps its previous version instead of being removed. E4 plans again with the result. (DECLINE
  joins it through `leaveOut`, which drops the "previous version" rule: see what DECLINE settled.)
- **Running.** `Exec` is `(command) => Promise<result>`, injectable; `checkCommand` runs before
  any `Exec`, injected or not: a non-empty argv of strings without NUL, never a shell as the
  program, an absolute directory, a timeout from 1 ms to an hour (default 10 minutes). The
  engine's `nodeExec` spawns without a shell, stdin closed (a question gets end-of-file, not a
  hang), output capped at 1 MiB per stream, in its own process group so a timeout (SIGTERM, then
  SIGKILL after 2 s) stops the children too. Its environment is an **allowlist**: paths, locale,
  temp dirs, toolchain homes, CA file paths, proxies without a user or password, and `NO_COLOR=1`;
  everything else (tokens, `SSH_AUTH_SOCK`, `NODE_OPTIONS`, `npm_config_*`) stays out. An injected
  `Exec` gets only the variables the engine adds and must build its own credential-free base.
- **Lockfile refresh per manager:** `pnpm install --lockfile-only --ignore-scripts
  --ignore-pnpmfile --no-frozen-lockfile`; `npm install --package-lock-only --ignore-scripts
  --no-audit --no-fund`; `bun install --lockfile-only --ignore-scripts`; Yarn 2+ `yarn install
  --mode=update-lockfile` with scripts off; **Yarn 1 (or an unknown Yarn)** has no lockfile-only
  mode, so it is `yarn install --ignore-scripts`, an `install` item that needs consent; Cargo
  `cargo generate-lockfile` only when there is no `Cargo.lock`, and **`cargo update --workspace`**
  when there is one (`generate-lockfile` would rebuild it with the newest version of every crate,
  changing the team's pins); `go mod tidy` with `GOTOOLCHAIN=local`, so a `toolchain` line cannot
  make go download and run another toolchain.

#### What E6 settled (2026-12-22)

No new dependency: `yaml` writes agent front matter, `jsonc-parser` reads settings files.

- **Shape.** `src/adapters/`: an adapter is `{ id, version, render(intent, ctx) }` with `intent` the
  renderer's `RenderedIntent` and `ctx = { harness, part, target }` (the harness id names markers and
  directories; `rootRel` is not needed, hooks use `$CLAUDE_PROJECT_DIR`). It returns E3's claims
  directly, `writes: [{ claim, from }]` (`from`: the intent items behind it), plus `warnings` and
  `issues`; a result with any issue must not be written. `renderAdapters(intent, ctx, adapters)`
  runs the versions a lock names (`CURRENT_ADAPTERS` = both at `1.0.0`; `adapterFor(id, version)`),
  `agents-md` first, refuses an unknown adapter or version, `claude-code` without `agents-md` (whose
  file it imports), and two intent items landing on one path.
- **Sections.** One per part and file: `<harness>#instructions` for the package part and
  `<harness>#root-instructions` for the root part, so a repository without a workspace (both parts
  at `.`) holds both. `AGENTS.md` gets the instructions, then each rule as `## When working on
  \`<glob>\`` and its body (a rule without `paths` is plain text). `CLAUDE.md` gets `@AGENTS.md`
  when the part has instructions or rules; the format has no Claude-only vocabulary, so nothing else.
- **Paths, a change from section 5's table.** Rules go to
  `<target>/.claude/rules/harnessed/<harness id>/<part>/<name>.md` and hook scripts to
  `<target>/.claude/hooks/harnessed/<harness id>/<part>/<script>` (rules are found recursively): the
  full id keeps two namespaces apart and the part keeps the two parts at one root apart. Skills,
  agents and commands go to `<target>/.claude/skills/<name>/`, `agents/<name>.md`,
  `commands/<name>.md`, since their names are what the person types.
- **Hooks.** One entry per hook in the root `.claude/settings.json` at `/hooks/<Event>` (an array,
  `keys` by value). The command is POSIX `sh`: it needs `$CLAUDE_PROJECT_DIR`, runs the script from
  the target's directory, and makes `blocking` exact (any failure exits 2 when blocking, 1
  otherwise). An `after-edit` command is guarded: it reads `tool_input.file_path` from the JSON
  input, runs only for a file inside the target that matches `globs` (translated to `grep -E`), and
  passes the target-relative path as `$1`; the JSON still reaches the script on stdin. A path the
  guard cannot read (an escape in it) is skipped. Globs on another event are refused; a blocking
  `session-start` is a warning (Claude Code cannot block it); a package's non-edit hook is a warning
  (it runs in every session of the repository, from the package).
- **Permissions** are lifted to the root settings like hooks, for the same reason, with a warning.
  A rule is Claude Code's form (`Read(./.env)`) or a bare command (`Bash(<command>)`). `allow` takes
  only `Bash(<one command>)`, with no `*` and no shell syntax (`; & | < > $` backquote, backslash).
- **Front matter** is checked against the neutral vocabulary and anything else is refused: rules
  `paths`; skills the portable fields (`name` = the directory, `description` required, every
  `allowed-tools` entry checked like `allow`, no wildcard); agents `name` (= the file),
  `description` (required), `tools`, `tier` (`deep`/`standard`/`fast` → `opus`/`sonnet`/`haiku`);
  commands `description`, `argument-hint`. A `.claude-plugin` directory inside a skill is refused
  (it would load as a plugin with its own hooks).
- **Forbidden writes, wider than section 5.** `forbiddenWriteIssues(claims)` refuses, over any
  claims: `.mcp.json`; any `.claude-plugin` path; in `.claude/settings*.json`, section 5's keys plus
  `/statusLine`, `/awsAuthRefresh`, `/awsCredentialExport`, `/otelHeadersHelper` (each runs a
  command, as `apiKeyHelper` does) and `/permissions/additionalDirectories` (widens reach), found
  through a `keys` value, a parent pointer or a whole file (a settings file it cannot read is
  refused); and `hooks`, `mcpServers`, `permissionMode` in the front matter of `.claude/agents`,
  `skills` or `commands` markdown. `renderAdapters` runs it on its own output.
- **For the next tasks.** E4 runs `forbiddenWriteIssues` over every claim of an application,
  `files/` included; treats array-valued `keys` claims on one pointer (`/hooks/<Event>`,
  `/permissions/deny|allow`) from several applications as shared by entry, not as a claim conflict
  (the root and package parts, every package, every harness write there); shows the warnings in the
  plan; and computes the 200-line budget per instruction file. Spike S2 checks that nested
  `.claude/agents` and `.claude/commands` load on demand, that nested rules' `paths` are
  package-relative, and that several sections importing `@AGENTS.md` load it once. Validate does not
  yet check the front matter rules nor the wider settings list; SEC should review both.

#### What SEC settled (2026-12-22)

The review is [security-review-1.md](security-review-1.md): twelve findings, each fixed with a test.
No new dependency. What changes the design above:

- **E4, E5 and E6 are joined.** The plan's executable items are E5's, read from the plan's real
  writes and the scripts' argvs (ids such as `package-script:package.json#/scripts/lint`); the
  operation calls `guardWrites` right before writing, recomputing them from `consentInput`, never
  from `plan.items`; `forbiddenWrites` stops the plan early. Consent no longer reads the lock (E4's
  "the lock already accepted this hash"): only what changes is asked for, by construction. The
  lock's `exec` still records the executable claims, for `status`. E6's adapters are registered and
  are the default of `PlanOptions.adapters` (the intent was silently dropped before); an adapter
  issue refuses the application. `forbiddenWriteIssues` runs over every claim of an application,
  `files/` included. `spawnExec` is E5's `nodeExec`; every script passes `checkCommand` first. Not
  joined yet: E5's `dropRefused` (a refused item still stops the whole operation, E4's departure;
  joined by DECLINE) and the lockfile refresh after writing.
- **Section 6.2 grows.** Executable besides the plan's list: a file a hook, a settings helper, an
  allow rule or a skill's `allowed-tools` names (`sh scripts/check.sh`), each new `allowed-tools`
  entry of `.claude/{skills,commands,agents}` markdown (an `allow-rule`), and `tool-config` files
  that make a tool run code on its own (`.yarnrc.yml`, `.npmrc`, `.pnpmfile.cjs`, `bunfig.toml`,
  `.cargo/config.toml`, `rust-toolchain.toml`, `.yarn/{plugins,releases,sdks}/`,
  `.vscode/tasks.json`, `.devcontainer/`, `.envrc`, `mise.toml`), plus `pnpm-workspace.yaml`'s
  build and resolution settings.
- **Section 5's refused keys grow** to one list in `src/format/executables.ts`
  (`REFUSED_SETTINGS_POINTERS`), used by validate, consent and the adapters: E6's five plus
  `gcpAuthRefresh`, `fileSuggestion`, `subagentStatusLine`, `proxyAuthHelper`, `processWrapper`,
  `policyHelper` (commands in the settings schema of Claude Code 2.1.327). A settings file or front
  matter the engine cannot read is refused, not shown as one item.
- **Paths are compared without case** (macOS and Windows open `.Claude/settings.json` as
  `.claude/settings.json`), and the engine refuses, at validate and on every read and write: `.git`
  at any depth in any case, a trailing dot or space, `:`, a backslash, `~<digit>` short names,
  control and hidden characters.
- **Section 6.4 grows** to every default-ignorable code point (variation selectors, Hangul fillers,
  the combining grapheme joiner), with one U+FE0E or U+FE0F allowed right after a character that has
  an emoji presentation; escapes are scanned after parsing in JSON with comments, TOML and markdown
  front matter too.
- **What scripts write.** Before the commit, changes beyond the plan are read: a refused write stops
  the commit, other executable content is listed in `OperationResult.unreviewed`, the commit message
  and the CLI's output. Not checked with `--here`.

#### What E7 settled (2026-12-22)

No new dependency: git does the fetching, and E1's `validateIndex` checks the index. `src/library/`
holds it; the operations' own `gitLibrary(dir)` stays for `--library <dir>`.

- **Fetch.** A library is any address the person's own git can fetch, so their SSH agent and
  credential helpers answer, and the engine never asks for, stores or accepts a credential (an
  address with a password is refused; `GIT_TERMINAL_PROMPT=0`, and `ssh -o BatchMode=yes` unless the
  person set `GIT_SSH_COMMAND`). Accepted: `https://`, `ssh://`, `file://`, `user@host:path`, an
  absolute path. Refused: `http://` and `git://` (nothing authenticates the library), `ext::` and
  any remote helper, an address starting with `-`, whitespace, relative paths. The fetch brings the
  default branch (`refs/harnessed/head`) and the tags into a **bare repository in the cache**,
  `<cache>/libraries/<sha256 of the normalised address>.git`, with `transfer.fsckObjects`; nothing is
  checked out, so nothing of the library runs. Git's object store is the content-addressed cache:
  a commit once fetched needs no network, so re-rendering a pinned base after the library is gone
  works (tested). Departure from section 2: rendered bases are not cached separately; re-rendering
  from the cached objects is cheap and cannot disagree with the pin.
- **The index is read from the library's default branch** and validated (`validateIndex`); a library
  without a committed `index.json` is refused with the command that makes it. A version is read at
  the **indexed commit**, validated, and its tree must equal the index's `tree` and its manifest
  the indexed `version`, so an index cannot hand over content it does not name. `harnessed library
  index [dir] [--namespace n --name n] [--maintainer who]` builds it locally from git objects: every
  directory of `harnesses/`, each `<name>@<version>` tag a version (and `HEAD` when its version is
  untagged), `publishedAt` the tagged commit's time in UTC, `maintainers` from `CODEOWNERS` (last
  matching rule; a harness it does not cover needs `--maintainer`), `adapters` the engine's current
  ones, revocations carried over from the file it replaces. Deterministic, so a regenerated index
  differs only by what changed. It leaves `evalReport` out: its format belongs to the library's CI
  (Q3).
- **The wait** counts from `publishedAt`: `waitDays` per library (default 7, 0 to 365; Q2). A version
  is `offered`, `waiting` or `revoked` (`VersionInfo`). `versions(id)`, and so `update` and `status
  --fetch` and a `requires` range, see only the offered ones; `resolve(id)` takes the latest offered
  one and, when none is, says which version is offered from which day; `apply id@1.2.0` of a waiting
  version works with a warning (section 6.5's `--to`). **`update` never goes back on its own:** when
  the latest offered version is older than the applied one (the person took a waiting version
  earlier), it stops and says so (a guard added in `src/ops/plan.ts`).
- **Revocation** is by version or by commit. A revoked version is refused by name, never offered, and
  `HarnessProvider` gained an optional `revocation(id, version, commit)`: `status` shows an applied
  revoked one as `REVOKED: <reason> (<advisory>)` with the advice to remove or update, and
  `status --check` fails on it (with the executable drift).
- **Namespaces.** A configured library carries the namespace its index declared when it was added.
  Two libraries with one namespace, or one address twice, are refused when the list is read, written
  or turned into a provider; a library whose index later says another namespace is refused; and
  **`public` belongs to `https://github.com/yeyo11/harnessed-library` alone** (an index claiming it
  from another address is refused). A harness id goes to the library of its namespace, so no
  `--library` is needed.
- **Offline.** `mode: 'online'` fetches each library once, the first time its index is needed;
  `'cached'` never touches the network and says when nothing was fetched. The CLI is online except
  with `--offline`, and `status` reads the cache unless `--fetch` or `--check` is given (a CI check
  must see today's revocations).
- **The lock names no place to fetch from** (SEC's note): `source.library` is only matched against
  the person's configured addresses (`librariesProvider.load`), so a repository cannot make the
  engine fetch from a place it chose. The old fallback to a local directory the lock named is gone;
  `--library <dir>` is passed again on `update` and `remove`. Claudio passes its own list
  (`harness-libraries.json`) to `librariesProvider(settings, options)`; the CLI's list is
  `libraries.json` in `$HARNESSED_CONFIG_DIR`, `$XDG_CONFIG_HOME/harnessed` or `~/.config/harnessed`
  (cache: `$HARNESSED_CACHE_DIR`, `$XDG_CACHE_HOME/harnessed` or `~/.cache/harnessed`), with
  `harnessed library add | list | remove`. Nothing is configured by default, so a first run never
  contacts the public library unasked.
- **Not done here:** the 7-day wait does not apply to `--library <dir>` (no index); signed indexes
  stay out of v1 (section 12); `status` does not yet show waiting versions ("new, waiting N days",
  Claudio's `LibraryProvider.versionInfos` has what it needs).

#### What E9 settled (2026-12-22)

No new dependency: Node's own `fetch` talks to the code hosts, and git pushes. `src/update-pr/`
holds the bot, `action/` the GitHub Action and the workflow a harness installs, and
`templates/gitlab-ci/` the GitLab job.

- **One pull request per harness**, on the branch `harnessed/update/<namespace>/<name>`, into the
  base branch, whose tip on the remote must be `HEAD` (so a pull request never carries unpushed
  commits). The version is the latest the provider **offers**: with the configured libraries,
  only past the wait and never revoked. `update --pr` refuses `--library <dir>` (no index, so no
  wait), `--offline`, `--to`, `--accept`, `--resolve`, `--param`, `--here`, `--adopt` and `--yes`.
- **Two kinds of pull request.** An update whose plan holds **no executable item and no script** is
  written by `runOperation` with an **empty consent** (its gate refuses anything executable a second
  time) and pushed: a ready pull request that is the update, lock included. **Every other update is
  a notice**: executable items or scripts (`consent`), a conflict (`conflict`), a stopped base check
  (`stopped`). A notice is a draft whose branch holds one **empty commit** on `HEAD`; its body shows
  the would-be diff, each executable item with its id, hash and content, the conflicted hunks with
  their lines, and the command that finishes it (`harnessed update <id> --to <v>`, or Claudio).
  Departure from the task's wording ("renders the update on a branch"): a branch that carried part
  of an update would break the lock's rule that a base re-renders from its pin (D5), and one that
  carried the executable part would run it: pushed workflows run on `push`, and hooks run for
  anyone who checks the branch out. So the bot pushes no hook, workflow, script or dependency
  change, ever. (GitHub refuses workflow changes pushed with the repository's token anyway.) A
  notice closes itself once the lock holds the version, on the next run.
- **Refresh, Renovate's way.** The body starts with a marker (`harness`, `to`, `kind`, and the
  plan's hash) and ends with the commit the bot pushed. A run rebuilds the branch only when the
  body would change (the plan hash changes with any byte the update writes, so a change on the
  base to a file the update touches rebuilds it; a change elsewhere does not), pushes with
  `--force-with-lease` on the tip it saw, and edits the title, body and draft state. A branch
  someone else pushed to is left alone; a pull request a person closed is not opened again for
  that version; a pull request no update needs (the applied version caught up, the new one was
  revoked, the harness was removed) is closed with a comment and its branch deleted.
- **Hosts.** GitHub's REST API (GraphQL only to switch draft and ready; a plan without drafts gets
  a plain pull request whose body still says it waits) and GitLab's v4 API (`Draft:` in the title).
  Pull requests from forks are never read or touched. Host, repository and API address come from
  `--host`, `--repo`, `--api-url`, then GitHub Actions' and GitLab CI's variables, then a
  github.com or gitlab.com remote. **The token is read from the environment only**
  (`HARNESSED_TOKEN`, else `GITHUB_TOKEN` or `GITLAB_TOKEN`) and is used for the API alone;
  branches are pushed with git's own credentials (`--remote`, default `origin`).
- **What the body may hold.** Text from a harness, a library or the repository appears only in
  code spans and fences longer than any backtick run in it, with invisible characters written out
  (`<U+202E>`) and a space before a line starting with `/` (GitLab quick actions), so it cannot
  mention people, link issues, hide text or run a command. The diff gives way first to fit the
  host's limit (60 000 characters on GitHub, 200 000 on GitLab). The changelog is the library's
  commits to the harness directory between the two pins (`git log` in the cached library);
  permission changes are `permissions.json` diffed entry by entry.
- **CI.** `action/action.yml` is a composite action: setup-node, then `action/run.sh`, which adds
  the libraries the workflow names (`<address> [wait days]` per line) to a config in the runner's
  temporary directory and runs `harnessed update --pr` through `npm exec
  --package=@yeyo11/harnessed@<exact version>`, with install scripts off. Inputs reach the script as variables only. `action/workflow/harnessed-updates.yml`
  is the weekly workflow a harness ships at `.github/workflows/` (an executable item like any
  workflow), with `contents: write` and `pull-requests: write`. Its `RELEASE_COMMIT_SHA` and
  `RELEASE_VERSION` are filled in at release; validate refuses the file until they are.
  `templates/gitlab-ci/harnessed-updates.yml` runs on a pipeline schedule with a project access
  token (`HARNESSED_GITLAB_TOKEN`; GitLab's job token cannot open merge requests), which reaches
  only the push address and the API variable.
- **Small additions in E4's files:** `--pr`, `--host`, `--repo`, `--api-url`, `--base`, `--remote` in
  `src/cli/options.ts`; the `update --pr` route, help lines, and `env`/`fetch` on `Io` (for tests)
  in `src/cli/main.ts`; `src/index.ts` exports the module for Claudio.
- **Not done here:** the action's setup-node and checkout SHAs (v4.4.0, v4.2.2) were written from
  memory without network and must be checked at release, and the GitLab image is a tag, not a
  digest; a pull request with no drafts on its plan is refreshed on every run; the bot does not
  label, assign or request reviewers; a stopped update that *throws* (a base that cannot be
  rendered at all) is reported as failed rather than opened as a notice.

#### What E8 settled (2026-12-22)

- **Release.** `.github/workflows/release.yml` publishes on a `v<version>` tag with npm Trusted
  Publishing (OpenID Connect, no stored token) and `--provenance`, in a job bound to a GitHub
  environment named `npm` so the owner can require approval. It refuses a tag that differs from
  `package.json`'s version or is not on `main`, and a npm older than 11.5.1 (Node 24 ships a newer
  one). A pre-release tag goes to the `next` dist-tag. It does not publish until the owner does the
  setup in `docs/releasing.md`; nothing was published or pushed.
- **CI.** `.github/workflows/ci.yml` runs lint, type check, tests and build on Node 22 and 24, then
  packs the package and runs `harnessed --help` from the tarball with `npm exec`, which is what
  `npx @yeyo11/harnessed --help` does. Run locally from a packed tarball it printed the help and the
  version. pnpm is installed with `npm install --global pnpm@12.30.1` rather than a third-party
  action (one SHA less to trust); `packageManager` is not set in `package.json` because pnpm 12
  then wants the lockfile rewritten.
- **`package.json`:** `publishConfig` (`access: public`, `provenance: true`) and `keywords`.
- **Departure, outside the task's files:** `biome.json` now excludes `docs/spikes`, whose
  `.mjs` files failed `pnpm lint` since S1 and would have kept CI red. They are throwaway spike code
  and are not shipped.
- **Not done, owner's:** the npm package, the trusted publisher, the `npm` environment and tag
  protection (`docs/releasing.md`, step by step); confirming the checkout and setup-node SHAs
  (written without network); filling `RELEASE_COMMIT_SHA`/`RELEASE_VERSION` and pinning the GitLab
  image by digest, which need a published release.

#### What DECLINE settled (2026-12-23)

Claudio's integration found that any item without an accepted hash stopped the whole operation, so
a person could not refuse one hook and keep the rest. No new dependency. Files: `src/consent/`
(`leaveOut`, the gate), `src/ops/` (planning, execution, `new`, status), `src/lock/`, `src/cli/`.

- **The caller passes accepted hashes and declined ids.** Library: `PlanOptions.declined` and
  `Consent.declined` (sets of item ids); CLI: `--decline <id>`, repeatable, besides `--accept`. In a
  terminal "no" to an item declines it. An item neither accepted nor declined stops the operation
  as before (silence is never consent); one both accepted and declined is refused.
- **Leaving out is done on claims, from ids alone** (`leaveOut(claims, ids)`), so the same ids give
  the same claims whether rendered now or re-rendered from the pin as an update's base: a `file:`
  id leaves out every claim on that file, a value id the `keys` claim that owns it (or only the
  member or array entry, when the claim owns a parent: one dependency of a group, one allow rule),
  and a declined file also takes out the hook entries and allow rules in tool settings that name
  it (by the path from the settings' root or the repository's, as E5 links hooks). A hook claim
  emptied that way is left out.
- **Planning goes in rounds.** Each round plans with the declined ids left out and reads the items
  from what it writes; a declined item still present is added and the plan made again (at most 8
  rounds). A declined hook takes with it each linked script that no hook still written runs
  (`only-for`). The last round holds no declined item, so its items, writes and `planHash` are
  exactly what will be written. `OperationPlan.declined` lists what was left out and why
  (`declined`, `declined-earlier`, `only-for`), and `declineRequest` the ids the caller asked for.
  `runOperation` plans again when `confirm` returns a consent that declines more, and calls
  `confirm` with the new plan; `guardWrites(input, consents, declined)` refuses any declined id
  still among the writes, accepted or not.
- **The lock** gains `declined: [{ id, hash, onlyFor? }]` per application: every declined item that
  left something of its claims out, and its harness's declined scripts. The base of an update or a
  remove, and the base `status` compares against, is re-rendered with those ids left out, so its
  hashes match what was written and nothing declined is drift. On update an item recorded with the
  same hash is left out again without asking (`declined-earlier`); a changed one is asked again. A
  script recorded with `onlyFor` follows its hook: left out while the hook stays declined, asked
  again with it.
- **`new`:** a declined `create` returns `created: false, reason: 'declined'` before anything runs.
- **Departure from E5's `dropRefused` in updates:** what is declined in an update is not kept "at
  its previous version". A base re-rendered from the new pin could not reproduce the old content,
  and the lock stores no content (D5); so the declined new version is left out and the old one
  goes by the remove rules (deleted if the team did not edit it, kept and reported otherwise).
- **Known limit:** declining a hook event in an update fails with a plain refusal when that
  event's array also holds the team's or another harness's hooks: removing the old entry still
  changes the array, so the item cannot leave the plan. The person accepts it instead.
- **Not done here:** Claudio's screen and its `HarnessConsent` need the declined ids; the bot
  (`update --pr`) treats an update whose only executable items were declined earlier as ready,
  since nothing new needs consent.

#### What JSON settled (2026-12-23)

Programs (Claudio, a library's CI, scripts) could not read a plan: `apply --dry-run` printed only
text, and `new` could not be planned before its `create` ran. No new dependency. Files:
`src/cli/json.ts` (the document), `src/cli/main.ts` and `options.ts` (flags, exit codes),
`src/ops/declining.ts`, `src/ops/execute.ts` and `starter.ts`, `schema/output.schema.json`, the
README's "Machine-readable output".

- **One document per run.** `--json` on `apply`, `update`, `remove`, `new` and `init` prints exactly
  one JSON document on stdout (stderr keeps the library warnings) and never asks, even in a
  terminal. Its `schema` field is the format's version, `1`; fields may be added within a version,
  none removed or changed in meaning. `status` is `planned`, `written`, `nothing-to-do`,
  `needs-answers` (with `needs`: items with no answer, and whether the plan is confirmed),
  `blocked` (conflicts or a stop), `declined` (`create` declined) or `error` (`error: { code,
  message }`, codes `usage`, `refused`, `consent`, `plan-changed`, `lock`, `internal`). Usage errors
  are JSON too (`--json` is looked for before the options parse); `--json` on another command, or
  on `update --pr`, is a usage error.
- **The plan** carries `planHash`, each executable item with id, kind, harness, sha256, `why`, the
  content as shown and its **source**: the exact bytes (UTF-8, or base64 when not text), the value
  in canonical JSON (TOML dates and big integers in the tagged form the hash uses) or the argv, so
  a program can check the hash itself; the `links` between items; the writes per file (create,
  modify or delete, hashes before and after, and the claims writing it with their mode and
  outcome; with `--diff` the unified diff); decisions, conflicts (a key's three values, a side
  that is absent left out rather than `null`), stops, scripts, what is already declined, warnings.
  On a real run, `result`: branch, commit and stat (or `here`), the files written, what was left
  out, what was kept, each script's output, `unreviewed`.
- **What declining each item leaves out** (`declining`) is found by planning again with that item
  declined besides those already declined (`declineEffects`, run by `runOperation` with
  `explainDeclines` whenever it returns without writing), and comparing: the items gone (the item,
  a hook's script, the hook entries that run a declined script) and the files then not written or
  written differently (the lock left out, since it always records the decline). It is exactly what
  the engine would do, at the cost of one plan per item, paid only with `--json`. An item whose
  decline the engine refuses (DECLINE's known limit) says `possible: false` with the reason.
- **`--plan-hash <sha256>`** confirms exactly the plan with that hash, as `--yes` does, so the plan
  a program read is the plan written; a plan that differs is refused (`PlanChangedError`, code
  `plan-changed`). It works in text mode too.
- **`new` in two calls, without an accept-all.** The rest of a starter's plan can only be made over
  what `create` writes, so: `new --dry-run` (text or JSON) stops before `create` and shows only its
  item (argv, sha256, the harness `version`, `network`, `expects`) and `next`, the command that runs
  it; before, a dry run of `new` was not honoured. A `new` that ran `create` but whose apply lacks
  an answer or the confirmation exits with **status 3** (a fourth exit code beside E4's 0, 1 and 2),
  printing the plan and in `next` the command that goes on: `new <harness>@<version> <dir>
  --resume`. **`--resume`** skips `create`, refuses to go on without the version `create` ran from
  (a newer version offered between the calls would not match it) or when a file `create` promised
  is missing, then applies with `--here` and makes the first commit as one `new` would. It goes
  through the same code as a first run, so the package manager and project name, and with them the
  items and their hashes, are the same; `apply --here` in the new directory was rejected because
  it reads the package manager and the name its own way and makes no first commit.
- **Library API:** `declineEffects`, `DeclineEffect`, `PlanChangedError`, `StarterCommand`,
  `RunOptions.explainDeclines`, `OperationResult.declineEffects`, `NewOptions.dryRun` and `resume`,
  and the document's types (`OutputDocument`, `PlanJson`…, `OUTPUT_SCHEMA`) from `src/index.ts`.
- **Not done here:** `status --json` and `library --json`; the bot (`update --pr`) does not use the
  document. A program that wants the diff of a blocked plan passes `--diff`; the document does not
  carry whole file contents beyond the items' sources.

Order: E1 → (E2, E3) → (E4, E5, E6) → E7 → E8. After E5 and E6: a security review (opus, fresh
context) of consent, execution, hidden text and the adapters' forbidden keys.

### Library (`yeyo11/harnessed-library`, PC-Rati)

| Task | What | Owns | Model | Done when |
| --- | --- | --- | --- | --- |
| L1 | Skeleton and CI | `.github/**`, `CODEOWNERS`, `README.md`, `CONTRIBUTING.md`, `fixtures/**` | sonnet | PR CI runs validate, fixtures and checks; one harness per PR; `index.json` generated on merge with `publishedAt` and a tag |
| L2–L7 | One harness each: `monorepo-pnpm`, `tanstack-start`, `react-vite`, `nestjs`, `rust`, `go` | `harnesses/<name>/**` | sonnet | Validates; starter builds and passes its `checks` in CI; applies cleanly to its fixture and to a monorepo fixture's package; at most 60 instruction lines; 3+ eval cases decided by gates |
| L8 | Review of L2–L7's instructions | review comments only | opus | Each instruction line is a fact the model lacks or a project command, no README repetition, no contradictions across harnesses |

### Claudio (this repository)

| Task | Machine | What | Owns | Model | Done when |
| --- | --- | --- | --- | --- | --- |
| S2, S3 | this PC | Spikes needing only the CLI | `docs/reports/harness-spikes.md` (new) | sonnet, haiku | Each question answered with the CLI version and evidence |
| D0 | this PC, with the owner | Design round with references for the Harness tab, the apply review and the library | `docs/design-system/reference/*` for those screens | owner + design-with-references | Owner approves the three references |
| C1 | PC-Rati | Contract, core service, routes | `packages/shared/src/types.ts`, `packages/core/src/harnesses/**` (new), `packages/core/src/db.ts`, `packages/core/src/index.ts`, `apps/api/src/routes/harnesses.ts` (new), `apps/api/src/openapi/*`, `docs/rest-api.md`, `docs/harnesses.md` (new), `docs/security-model.md`, `docs/cli-surfaces.md`, `packages/core/src/cli-canary.ts`, their tests | opus | Routes of 10.2 with `person` class tested (`403` for a chat token); `execute` refuses a changed plan hash; consents as rows; libraries as JSON; the branch made in a Claudio worktree; schemas regenerated |
| C2 | PC-Rati | Harness tab and apply review | `apps/web/src/pages/home/harness/**` (new), the project's tabs list, `apps/web/src/lib/api/harnesses.ts` (new), a `harness` locale namespace, its stylesheet, `docs/design-system.md`, `docs/design-system/claudio-ds.css` | sonnet (after D0) | Matches D0's references in both themes and on a phone; every executable item needs its own accept; conflicts resolvable; `/ui-review` passes |
| C3 | PC-Rati | Library page, libraries setting, Resources badges | `apps/web/src/pages/harnesses/**` (new), the Extensions settings group, `apps/web/src/pages/**/resources*` badge only, locale keys | sonnet (after D0) | Browse, filter by stack, detail with permissions and eval report; add a private library by URL; `/ui-review` passes |
| C4 | PC-Rati | Starter in the wizard, template suggestions, checks as verification | `apps/web/src/pages/projects/new*`, `packages/core/src/project-templates.ts` (suggestions only), `docs/projects.md` | sonnet | A project from a starter in the wizard with consent for `create`; recommendations in the summary; offering `checks` as verification commands needs the person's confirm |
| C5 | PC-Rati | Measuring | `packages/core/src/evals/**` (a git-ref variant), `docs/evals.md`, tests | opus | Two arms on the same cases; cost, steps, hook fires beside success; "no measurable difference" under the noise |
| C6 | PC-Rati | The whole path | `e2e/specs/harnesses.spec.mjs` (new), a fixture library repository under `e2e/` | sonnet | Apply with consent to a fixture repo, the branch appears, an update with a local edit merges, an update with a conflict writes nothing; runs through `verify` with `gates: ["e2e"]` |

Order: S1–S4 and D0 first; engine E1–E8 and L1 in parallel with D0; C1 after E4 is published as a
pre-release; C2 and C3 after D0 and C1; C4 and C5 after C1; C6 last; L2–L7 after E6, L8 after
them. Haiku is used only for S3 and mechanical fixture regeneration; fable is not used.

## Risks

- **Executable content in a headless CLI** (section 6): mitigated by enforced manifests, per-item
  consent bound to hashes, forbidden keys and the `status` warning on hand-edited executables; not
  eliminated.
- **Merge correctness**: the property test of E3 and atomic plans; a bug here loses a team's work.
- **No measurable gain**: likely for instructions alone; the plan leans on gates, keeps instructions
  short and shows "no difference" honestly.
- **Staleness**: stack harnesses age with frameworks; the wait, pinned starters and evals in CI catch
  some of it; a harness whose fixtures fail on a scheduled CI run is flagged in the index.
- **Vendor churn** in `.claude/` semantics: adapters are versioned and the canary checks loading.
- **Scope**: composition and `keys` are the largest surface; if E3 slips, v1 ships with one harness
  per target and no `requires`.

## Questions for the owner

| # | Question | Recommended |
| --- | --- | --- |
| Q1 | Licence of `harnessed` and of the library's harnesses | **Answered: Apache-2.0 for both**; the repositories exist (`yeyo11/harnessed`, `yeyo11/harnessed-library`) |
| Q2 | Does a team's own private library keep the 7-day wait? | **Answered:** default 7 days everywhere, with a per-library setting the person may lower to 0 for a library they own |
| Q3 | Where do library evals run, and who pays? | **Answered:** a maintainer runs them through Claudio on PC-Rati and commits the report; CI only checks it matches the tree, so no Anthropic credential lives in CI |
| Q4 | Updates: also as automatic pull requests? | **Answered: yes, Renovate-style, in v1** (task E9), besides Claudio and `harnessed status --check` |

## Related

[[cli-surfaces.md]] · [[security-model.md]] · [[projects.md]] · [[assistant.md]] · [[evals.md]] ·
[[lessons.md]] · [[code-hosts.md]] · [[design-system.md]] · [[plans/instruction-evals.md]] ·
[[plans/account-configuration-and-project-rules.md]] · [[plans/project-ecosystem.md]] ·
[[reports/ecc.md]] · [[plans/project-channel.md]]
