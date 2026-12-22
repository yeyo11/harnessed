# Spike S4: pinned, non-interactive starter commands

Question (plan section 14): for each first harness, what is the exact pinned, non-interactive command
that creates a project, how long does it take, which files does it write, and does it ask anything?

Run on 2026-12-22 in `/tmp/s4/*` on Linux with Node 22.24, pnpm 12.29 (`pnpm dlx` fetched 12.30.1),
rustc and cargo 1.100.1, Go 1.27.3. Every command ran with **stdin closed** (`</dev/null`) and under
`timeout 300`: none blocked and none waited for input. Times are each tool's own "Done in" figure
(fetching a CLI cold adds 2-4 s; the pnpm store was warm for dependencies).

## Summary

| Harness | Command (argv, no shell) | Scaffold time | With install | Asks questions? |
| --- | --- | --- | --- | --- |
| TanStack Start | `pnpm dlx @tanstack/cli@0.73.3 create <dir> --framework React --package-manager pnpm --toolchain biome --blank --no-git --no-intent --non-interactive` (add `--no-install` to skip the install) | 0.9 s with `--no-install` | 7.8 s (install and one `vite build`) | No; telemetry is on by default |
| React with Vite | `pnpm dlx create-vite@9.4.2 <dir> --template react-ts --no-immediate --no-interactive --no-eslint --no-devtools` | 0.04 s | install 2.3 s, build 0.1 s | No; with no TTY it also goes non-interactive by itself |
| NestJS | `pnpm dlx @nestjs/cli@12.1.0 new <dir> --package-manager pnpm --skip-install --skip-git --no-interactive --skip-skills --no-observe` | 0.4 s | install 2.1 s; build, test and lint pass | No |
| Rust | `cargo new <dir> --vcs none --edition 2024` | 0.03 s | n/a | No |
| Go | `go mod init <module-path>` (in the existing empty directory) | 0.01 s | n/a | No |
| pnpm monorepo | no CLI exists; `pnpm init --bare --no-init-package-manager` plus a written `pnpm-workspace.yaml` | 0.07 s | `pnpm install` 12 ms | No |

All exit 0 and print plain text.

## 1. TanStack Start

- CLI: `@tanstack/cli@0.73.3` (bin `tanstack`, subcommand `create`). The older names are not the
  way in: `@tanstack/start` is a 1.120 package with no bin, and `@tanstack/create-start` and
  `create-tsrouter-app` are the previous generation. **The plan's example
  `pnpm create @tanstack/start@…` does not apply**; use `pnpm dlx @tanstack/cli@<version> create`.
- Non-interactive flags: `--non-interactive` (or `-y`), `--framework React`, `--package-manager pnpm`,
  `--no-git`, `--no-intent` (TanStack Intent agent-skill mappings), `--toolchain biome` (or
  `--no-toolchain`), `--blank` (one route; no Tailwind, devtools or demo pages), `--no-install`.
  Without `--no-install` it installs with the chosen manager and runs one `vite build` to generate
  `src/routeTree.gen.ts`.
- Pin: the CLI version fixes the templates and the `@tanstack/*` versions it writes
  (`react-router 1.171.0`, `react-start 1.170.1`). `react`, `react-dom`, `vite`, `typescript` and
  Tailwind are written as `^` ranges, so runs on different days can resolve differently unless a
  lockfile is kept (the installing form writes `pnpm-lock.yaml`).
- Files, `--blank --toolchain biome` after install (17): `.cta.json`, `.gitignore`, `.npmrc`,
  `.vscode/settings.json`, `README.md`, `biome.json`, `package.json`, `pnpm-lock.yaml`,
  `pnpm-workspace.yaml`, `src/router.tsx`, `src/routes/__root.tsx`, `src/routes/index.tsx`,
  `src/routeTree.gen.ts`, `src/styles.css`, `tsconfig.json`, `tsr.config.json`, `vite.config.ts`;
  plus ignored `.tanstack/`, `node_modules/`, `dist/`. The default (not blank, no toolchain) writes 18
  files without install, adds `src/components/{Footer,Header,ThemeToggle}.tsx`, `src/routes/about.tsx`,
  and Tailwind and devtools dependencies.
- Scripts: `dev`, `build`, `preview`, `generate-routes` (and `format`, `lint`, `check` with Biome).
  **No `test` script and no typecheck script.** `tsc --noEmit` passes.
- Findings for the harness:
  - The starter does **not** pass its own `biome check` (8 errors: formatting and a missing
    semicolon in `vite.config.ts`, among others). The harness must run `biome check --write` after
    create or ship a Biome config matching the generated style.
  - It writes `pnpm-workspace.yaml` (`packages: [.]` and `allowBuilds`) and `.npmrc`
    (`ignore-workspace-root-check=true`). Inside a pnpm monorepo that makes a nested workspace root;
    a starter in a package directory needs those two files removed.
  - `.cta.json` records the choices; a harness can treat it as `seed`.
  - `TANSTACK_CLI_TELEMETRY_DISABLED=1` turns the anonymous telemetry off.

## 2. React with Vite

- CLI: `create-vite@9.4.2`. Flags: `--template react-ts`; `--no-immediate` (the default installs and
  starts the dev server); `--no-interactive`; `--no-eslint` selects **Oxlint** while `--eslint`
  selects ESLint (React templates only); `--no-devtools`.
- Run bare with no TTY it also scaffolds without asking, but pass every flag: the defaults are the
  CLI's to change.
- Files (18): `.gitignore`, `.oxlintrc.json`, `README.md`, `index.html`, `package.json`,
  `public/favicon.svg`, `public/icons.svg`, `src/App.css`, `src/App.tsx`, `src/index.css`,
  `src/main.tsx`, `src/assets/{hero.png,react.svg,vite.svg}`, `tsconfig.json`, `tsconfig.app.json`,
  `tsconfig.node.json`, `vite.config.ts`.
- Scripts: `dev`, `build` (`tsc -b && vite build`), `lint` (`oxlint`), `preview`. No `test`. After
  `pnpm install`, `pnpm build` and `pnpm lint` pass.
- Pin: every dependency is a `^` range (React 19.3, Vite 8.4, oxlint 1.98; TypeScript `~7.1.2`). No
  lockfile until the first install. It creates no repository.
- Never pass `--overwrite`: it deletes what is in a non-empty directory.

## 3. NestJS

- CLI: `@nestjs/cli@12.1.0`, `nest new`. Flags: `--package-manager pnpm`, `--skip-install`,
  `--skip-git`, `--no-interactive`, `--skip-skills` (no coding-agent skills), `--no-observe` (no
  observability prompt/setup), `--strict` (the default). `--type esm` (default, Vitest) or
  `--type cjs` (Jest: adds `jest.config.ts` and `test/jest-e2e.json`).
- Files (ESM, 17): `.gitattributes`, `.oxlintrc.json`, `.prettierrc`, `AGENTS.md`, `README.md`,
  `nest-cli.json`, `package.json`, `src/app.controller.spec.ts`, `src/app.controller.ts`,
  `src/app.module.ts`, `src/app.service.ts`, `src/main.ts`, `test/app.e2e-spec.ts`,
  `tsconfig.build.json`, `tsconfig.json`, `vitest.config.ts`, `vitest.config.e2e.ts`.
  (`.gitignore` is absent because `--skip-git` skips it too.)
- Scripts: `build`, `start*`, `format` (Prettier), `lint` (`oxlint --type-aware`), `test`
  (`vitest run`), `test:e2e`, `test:cov`. After `pnpm install`, `build`, `test` and `lint` pass.
- Findings for the harness:
  - **The CLI writes its own `AGENTS.md` (about 5 KB of NestJS guidance).** Without the flags above it
    also wrote a `CLAUDE.md` and a `.git` repository (37 files in all) and offers agent skills at
    install. The harness's instructions must merge with that `AGENTS.md` (a `merged` file or a section
    edit), not overwrite it. Keep `--skip-skills` so the harness owns the agent files.
  - Linter Oxlint and formatter Prettier, not Biome. A Biome harness has to remove or replace
    `.oxlintrc.json`, `.prettierrc` and the `lint`/`format` scripts (`keys`), or keep the Nest tools.
  - Dependencies are `^` ranges; `@nestjs/cli` is a devDependency too.

## 4. Rust

- `cargo new <dir> --vcs none --edition 2024` (`--lib` for a library, `--name` when the directory name
  is not a valid crate name). `cargo init` does the same in the current directory.
- There is no package to pin: the version is the **installed toolchain** (1.100.1 here). The harness
  pins what it can: `--edition 2024`, and optionally a `rust-toolchain.toml` from `files/` (`cargo
  new` writes none).
- Files (2): `Cargo.toml` (`edition = "2024"`, empty `[dependencies]`) and `src/main.rs`. With the
  default `--vcs` it also writes `.gitignore` and runs a repository init unless the directory is
  already inside one.
- `cargo build`, `cargo clippy -- -D warnings`, `cargo fmt --check` and `cargo test` pass on it.
- In a workspace, `cargo new crates/b --lib` adds `crates/b` to the root `members` (it edits the
  root `Cargo.toml`, a file the harness may own under `keys`). A package made **inside a workspace
  root's directory but outside its `members`/`exclude`** breaks every cargo command there ("current
  package believes it's in a workspace when it's not"). Create standalone starters outside any
  `[workspace]` root.

## 5. Go

- `go mod init <module-path>` in the existing empty directory. The module path is required for a
  predictable result, so the harness needs a `module` param (for example `example.com/<name>`).
- Pin: the written `go 1.27.3` line is the installed toolchain's; with `GOTOOLCHAIN=auto` (the
  default) a project asking for a newer `go` line makes the command download that toolchain.
- Files (1): `go.mod`. **There is no `main.go`**: the harness seeds one (and a `main_test.go`). With a
  three-line `main.go`, `go build ./...`, `go vet ./...` and `gofmt -l .` pass. `golangci-lint` is on
  this machine's PATH.
- No network at create time.

## 6. pnpm monorepo

No `create-*` CLI for a pnpm workspace is worth pinning: `pnpm init` only writes a `package.json`.

- Plain `pnpm init` pins the **latest** pnpm in `packageManager` and `devEngines` (12.30.1 here, not
  the installed 12.29), so its output depends on the day it runs. `--no-init-package-manager` avoids
  that; `--bare` writes just `{ "type": "module" }`.
- `--dir` must already exist.

Recommendation: the `monorepo-pnpm` harness is **not a starter** and has no `create` entry. `harnessed
new monorepo-pnpm <dir>` seeds `package.json`, `pnpm-workspace.yaml` (`packages: ["packages/*"]`) and
`.gitignore` from `files/` with mode `seed`. If a `create` is wanted anyway, `["pnpm", "init",
"--bare", "--no-init-package-manager"]` with `expects: ["package.json"]` works. Verified: with those
two files and a package made the same way, `pnpm install` and `pnpm -r exec pwd` see the root and the
package.

## What the engine must do with this

1. **`create` argv.** `pnpm dlx <pkg>@<exact> …` for npm CLIs (not `pnpm create`, whose name mapping
   differs per package), plain `cargo new` and `go mod init` for the others. For Cargo and Go the
   "pin" is the toolchain, so `create` needs a version requirement on the tool (`cargo >= x`,
   `go >= y`) instead of a version inside the argv.
2. **Non-interactive.** Close stdin and set `TANSTACK_CLI_TELEMETRY_DISABLED=1`. Keep the full flag
   set above: dropping `--no-intent`, `--skip-skills`, `--no-observe` or `--no-immediate` changes
   what the CLI writes or does even with stdin closed. The slowest run took 8 s with install, so a
   5-minute timeout is generous.
3. **No install inside `create`.** Use `--no-install`, `--skip-install`, `--no-immediate`, so the
   engine's own install step (plan section 6.4) produces the one lockfile. TanStack installs by
   default.
4. **`expects`.** `package.json` (TanStack, Vite, Nest, monorepo), `Cargo.toml`, `go.mod`.
5. **Collisions.** Nest writes `AGENTS.md`; TanStack, Vite and Nest write `README.md` and
   `tsconfig.json`; TanStack writes `pnpm-workspace.yaml` and `.npmrc`. After `create` the harness's
   files merge with what the CLI wrote; they do not overwrite it.
6. **The starter's own checks.** TanStack fails `biome check` as written; Vite and Nest pass their
   own lint; TanStack and Vite have no test script (the harness adds Vitest). Cargo passes all four
   checks; Go needs a seeded `main.go`.
7. **Inside a monorepo** TanStack (nested workspace files) and Cargo (workspace membership) interfere;
   v1 can restrict `new` to a standalone directory.

## Not verified

- A real TTY: none was available, so what each CLI asks interactively is taken from its help and
  from the fact that nothing was asked with stdin closed.
- `pnpm create <name>@<version>` as an alias; `dlx` was used throughout.
- Whether the TanStack CLI needs the network at create time beyond fetching itself (the runs were
  online).
- Other package managers than pnpm, and Windows.
