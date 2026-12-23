# harnessed

Set up a repository for high-quality AI-assisted work.

A **harness** is a versioned package, per stack, that writes into a repository (or into one package of a
monorepo) what makes AI-assisted work there good: instructions (`AGENTS.md`), agents, skills and
commands, hooks, real quality checks, a starter, custom scripts and release setup. The result lives in
git, so the team and any tool see it.

`harnessed` is the engine that validates, applies, updates (with a three-way merge) and removes
harnesses. The design is in [docs/plan.md](docs/plan.md); the research it rests on is in
[docs/research.md](docs/research.md).

```sh
npx @yeyo11/harnessed --help
npx @yeyo11/harnessed apply public/react-vite --dry-run
```

Requires Node.js 22 or later. The package is `@yeyo11/harnessed`; the command is `harnessed`.

## What a harness is

A harness is a directory in a library (a git repository):

```
harnesses/react-vite/
  harness.json          the manifest: id, version, stacks, parameters, dependencies, files and modes
  permissions.json      everything it can execute or widen, declared
  files/root/           files written at the repository root
  files/package/        files written into one package of a monorepo
  intent/               neutral instructions, rules, skills, agents, commands and hooks
  evals/                eval cases
```

It is pure data: no install hooks, no code the engine runs on its own. Whatever executes is a file
it writes or an item it declares, and each of those is shown to you first. The JSON Schemas are in
[`schema/`](schema/): `harness.schema.json`, `permissions.schema.json` and `index.schema.json`.

Instructions are written to `AGENTS.md` and skills follow the open Agent Skills format. Per-tool
**adapters** turn the neutral intent into each tool's files. Version 1 has `agents-md` and
`claude-code` (a thin `CLAUDE.md` importing `@AGENTS.md`, plus `.claude/` hooks, agents, commands and
settings). A thing a tool cannot express is a warning in the plan, never silently dropped.

## The ownership modes

Every file a harness writes has one mode. It decides what `apply`, `update`, `remove` and `status`
do with it, and so how far the harness may touch what your team has edited.

| Mode | What the harness owns | On update |
| --- | --- | --- |
| `owned` | The whole file | Replaced if unchanged since it was written; otherwise a three-way merge, and a conflict stops the update |
| `section` | One marked block inside a file your team owns (`AGENTS.md`, `.gitignore`) | Three-way merge of the block only; the rest of the file is never read into the merge |
| `extends` | A base config under `.harnessed/<harness>/` plus a stub your team owns that extends it | The base is updated like `owned`; the stub is never touched |
| `seed` | Nothing, once written (starter sources, a first test) | Never touched |
| `keys` | Listed keys of a structured file several harnesses share (`package.json`, `.claude/settings.json`, TOML, YAML) | Per key, three-way on the value; the file's other bytes, comments and order stay as they are |

Parameters are filled with `{{h:name}}`. There are no conditionals inside files: whole files and parts
carry a declarative `when`.

## Commands

```
harnessed apply <namespace>/<harness>[@version]   Apply a harness to the repository or one package
harnessed update [<harness>]                      Update applied harnesses with a three-way merge
harnessed update --pr [<harness>]                 Open or refresh one pull request per harness with an update
harnessed remove <harness>                        Remove an applied harness
harnessed status                                  Show applied harnesses, drift and available updates
harnessed new <harness>[@version] <dir>           Create a project from a starter harness
harnessed init <harness>[@version]                Create a project from a starter in the current empty directory
harnessed validate <dir>                          Check a harness directory against the format
harnessed library add <address>                   Add a library (an https:// or ssh:// address, or a path)
harnessed library list | remove <namespace>       Show or drop the configured libraries
harnessed library index [dir]                     Write index.json for a library you own (from its tags)
```

`harnessed --help` lists every option. The ones you will use most:

| Option | Meaning |
| --- | --- |
| `--target <path>` | The workspace package to apply to or remove from (default: the root). Targets come from the workspace definition: pnpm, npm, yarn, bun, Cargo or Go |
| `--param <name=value>` | An answer to a harness parameter |
| `--dry-run`, `--diff` | Show the plan, or the full diff, and stop |
| `--accept <id=sha256>` | Accept one executable item by its id and the hash shown |
| `--decline <id>` | Leave one executable item out, with what only exists for it, and write the rest |
| `--resolve <x=answer>` | Answer a conflict or a decision on a second run |
| `--here` | Write into the working tree instead of a new branch |
| `--fetch`, `--check` | `status`: look for newer versions; exit with 1 on drift of executable content or a revoked version (for CI) |

**Nothing is written into your checkout by surprise.** `apply`, `update` and `remove` build a branch
in a temporary worktree, make one commit and show the diff. An update with any conflict writes
nothing and leaves the lock untouched; you resolve conflicts as explicit inputs to a second run.
`--here` is the opt-in to write in place.

### The lockfile

`harnessed.lock.json` at the repository root records every application: the source's full commit SHA
and the hash of every rendered base. Bases are re-rendered from the pinned SHA and checked against
those hashes, so they are never stored in the repository, and an update always has a base to merge
against.

### Libraries

A library is a git repository with an `index.json` generated by its CI. Versions are pinned by commit
SHA, offered only after a **7-day wait** (a library you own may lower it with `--wait-days`), and can
be revoked through the index: `apply` refuses a revoked version and `status` reports an applied one.

```sh
harnessed library add https://github.com/yeyo11/harnessed-library
harnessed apply public/react-vite
```

### Update pull requests

`harnessed update --pr` opens or refreshes one pull request (GitHub) or merge request (GitLab) per
applied harness that has a newer version past its library's wait. The bot never pushes executable
content: when an update has an executable item or a script, a conflict, or a stopped base check, the
pull request is a draft with an empty commit and a body that shows what would change; you finish it
in Claudio or with `harnessed update <id> --to <version>`.

The token comes from `HARNESSED_TOKEN`, else `GITHUB_TOKEN` or `GITLAB_TOKEN`, and is used for the
host's API only; branches are pushed with git's own credentials.

- **GitHub:** copy [`action/workflow/harnessed-updates.yml`](action/workflow/harnessed-updates.yml) to
  `.github/workflows/`. Settings → Actions → General must allow "Allow GitHub Actions to create and
  approve pull requests". Pull requests opened with the repository's own token do not start other
  workflows; pass a GitHub App's token to `actions/checkout` and to the action for that.
- **GitLab:** include [`templates/gitlab-ci/harnessed-updates.yml`](templates/gitlab-ci/harnessed-updates.yml),
  add a pipeline schedule with `HARNESSED_UPDATES=true`, and set a masked, protected
  `HARNESSED_GITLAB_TOKEN` project access token (`api` and `write_repository`, Developer role).
  GitLab's job token cannot open merge requests.

Both files carry a `RELEASE_VERSION` placeholder: set it to an exact release of `@yeyo11/harnessed`.
Ranges are refused.

## Security model

The engine writes files that run: hooks run in every Claude Code session, CI workflows run on every
push, scripts and `create-*` CLIs run at apply. The only gate between a harness author and your
machine is the apply step, so it is built to be strict.

- **Executable items are consented one by one.** Hook scripts and `hooks` settings, workflows and git
  hooks, `package.json` scripts, files with the executable bit or a `#!` line, `permissions.allow`
  entries, added or changed dependencies, and every `scripts` and `create` entry each get an id and a
  sha256 of their exact content. The engine refuses to write or run one whose hash you did not
  accept. In a terminal it shows each item and asks; without one it needs `--accept <id>=<sha256>`
  or `--decline <id>` per item. There is no "accept all" flag, and `--yes` never covers an
  executable item: an item with no answer stops the operation, since silence is not consent.
- **What you decline is left out, and the rest is written.** A declined item is not written or
  run, nor is what only exists for it: a declined hook takes its script with it, and a declined
  script takes the hook entry that runs it. The plan is made again without them, so the diff and
  the plan's hash are what will be written. Declining `create` stops `new`. The lockfile remembers
  each decline with the hash of what you declined: `status` does not report it as drift, and an
  update asks again only when that content changes.
- **`permissions.json` is enforced.** Validation computes what a harness really writes and fails if an
  executable item is not declared, or a workflow asks for more `permissions` than listed. Actions in
  workflows must be pinned by commit SHA. An update that adds or changes an entry needs consent again.
- **Scripts and `create` run without a shell**, in the temporary worktree, with a timeout, captured
  output and an environment with no credentials. Lockfiles are refreshed without running dependency
  code where the package manager allows it.
- **Hidden text is refused.** Every text file of a harness, every rendered output and every answer is
  refused if it holds zero-width, bidirectional-control, tag or other format characters. Instruction
  files also fail validation on an external `@` import, a URL to fetch and run, or an undeclared
  install command. The adapters refuse settings keys that would widen an agent's powers.
- **Pinned, waited, revocable.** A harness is pinned by full commit SHA, a new version waits 7 days
  before it is offered, and a revoked one is refused.
- **Update pull requests are text-safe.** Anything from a harness, a library or the repository is
  written into the pull request only inside code spans and fences that it cannot close, with
  invisible characters written out.
- **The engine never talks to an agent.** It writes the vendors' documented files and nothing else.

The security review is in [docs/security-review-1.md](docs/security-review-1.md). To report a
vulnerability, open a private security advisory on the repository.

## Development

Requires Node.js 22 or later and pnpm.

```sh
pnpm install
pnpm lint        # Biome
pnpm typecheck   # tsc, strict
pnpm test        # Vitest
pnpm build       # tsc to dist/
```

Releases are published from GitHub Actions with npm Trusted Publishing and provenance; see
[docs/releasing.md](docs/releasing.md).

## Licence

Apache-2.0
