# Harnesses for Claudio: prior art, pitfalls and a recommended architecture

Research date: 2026-12-22. Local CLI checked: Claude Code 2.1.353 (`claude plugin --help`); docs read
at code.claude.com on the same day (latest release then 2.1.355). Every claim carries a source. Tags:
**[V]** verified in an official doc, changelog or primary source; **[R]** reported by a secondary
source and not re-checked; **[I]** my inference.

What a "harness" means here: a versioned package, per stack, that writes into a repository (or one
workspace package of a monorepo) the instructions, rules, agents, skills, commands, hooks, quality
checks (lint, tsconfig, tests, CI, local gates), starter files, scripts and release setup that make
AI-assisted work there high quality, with minimal setup. The result lives in git, so it works with or
without Claudio.

What Claudio already has that this builds on (from `docs/`):

- Five built-in **project templates** in code (`packages/core/src/project-templates.ts`), which carry
  Claudio configuration (modules, team roles, board), never files in the repo, and are never
  re-applied ([docs/projects.md](claudio/docs/projects.md#templates)).
- **Plugins and marketplaces** per account, reconciled with the CLI's own `claude plugin
  marketplace add / install / update / uninstall` per `CLAUDE_CONFIG_DIR`, never with `-y`
  ([docs/cli-surfaces.md](claudio/docs/cli-surfaces.md), plan
  `account-configuration-and-project-rules.md`, decision D4).
- `claudio-bridge` loaded with `--plugin-dir`.
- **Instruction evals** (`.claude/claudio-evals/*.json`, variants, pass@k, comparison against a
  baseline) ([docs/evals.md](claudio/docs/evals.md)) and **lessons** mined from corrections that
  reach `CLAUDE.md` only through an approved diff ([docs/lessons.md](claudio/docs/lessons.md)).
- The ECC study ([docs/reports/ecc.md](claudio/docs/reports/ecc.md)), which already looked at one big
  community harness.

---

## 1. Claude Code's own mechanisms (the part that matters most)

Claudio's rule: reach the agent only through what the vendor ships for programs. Everything below is
a documented file, flag or subcommand, so a harness can be built entirely on it.

### 1.1 Memory: CLAUDE.md, rules, imports, AGENTS.md

Source: https://code.claude.com/docs/en/memory [V]

- **Load order**, broadest first: managed (`/etc/claude-code/CLAUDE.md` on Linux), user
  (`~/.claude/CLAUDE.md`), project (`./CLAUDE.md` or `./.claude/CLAUDE.md`), local
  (`./CLAUDE.local.md`). Ancestor directories are concatenated at launch, top down.
- **Monorepos:** a subdirectory's `CLAUDE.md` loads **on demand**, once Claude reads, writes or edits a
  file in that subdirectory. There is a "large codebases" guide (https://code.claude.com/docs/en/large-codebases).
  `claudeMdExcludes` (absolute-path globs, merged across settings layers) skips other teams' files.
- **`@path` imports:** relative to the importing file, at most **4 hops**. External imports from
  project files trigger a one-time approval. Imports do **not** reduce context cost.
- **`.claude/rules/**/*.md`:** discovered recursively. Without frontmatter a rule loads at launch. With
  `paths:` globs it loads when a matching file is read, written or edited (not when changed through
  `sed -i`). `paths` is the only field a rule reads. A subdirectory's `.claude/rules` loads on demand.
  Rules arrived in v2.0.64.
- **Size guidance:** "target under 200 lines per CLAUDE.md file. Longer files consume more context and
  reduce adherence" (checked locally in the downloaded page). "If two instructions contradict each
  other, Claude may pick one arbitrarily."
- **`/doctor prompt-audit`** audits CLAUDE.md, CLAUDE.local.md, AGENTS.md, rules, skills, commands,
  subagents and output styles for stale or conflicting instructions.
- **AGENTS.md is read natively since 2.1.277** (changelog: "in a project with no CLAUDE.md, Claude
  Code reads AGENTS.md instead; change it under 'Project instructions' in `/config`"). Default mode
  `claude-md-or-agents-md`: AGENTS.md loads **only if no CLAUDE.md exists** in the directory or
  above. Other modes: `claude-md-and-agents-md`, `claude-md`, `managed-only`; set only from user,
  `--settings` or managed settings. The docs' recommended shared pattern is a `CLAUDE.md` that
  contains `@AGENTS.md` plus Claude-specific lines. `AGENTS.local.md`, `AGENTS.override.md` are not
  read. Release date of 2.1.277: 2026-09-18 (GitHub release). **[I] For a harness: write AGENTS.md as
  the portable source and a thin CLAUDE.md that imports it; don't rely on the project setting, which a
  repo cannot set.**
- **`/init`** reads Cursor and Copilot rules; with `CLAUDE_CODE_NEW_INIT=1` it is interactive and also
  sets up skills and hooks, and reads AGENTS.md, Windsurf, Devin and Cline files. `/import
  codex|gemini|cursor` brings in another tool's instructions, MCP servers, commands, agents and
  skills (https://code.claude.com/docs/en/commands).

### 1.2 Settings scopes

Source: https://code.claude.com/docs/en/settings [V]

- Precedence: managed > `--settings` > `.claude/settings.local.json` > `.claude/settings.json` >
  `~/.claude/settings.json`. Most lists merge; hooks merge across levels.
- `--setting-sources user,project,local` chooses what loads (leaving out `project` also skips project
  rules since 2.1.211). `--settings <file|json>` (max 2 MiB) adds a per-session layer. `--bare` skips
  hooks, skills, agents, MCP, memory and CLAUDE.md discovery. `--safe-mode`, `--restricted` (for eval
  harnesses), `--strict-mcp-config`.

### 1.3 Skills, commands, subagents, output styles

- **Skills** (https://code.claude.com/docs/en/skills) [V]: `SKILL.md` with frontmatter `name`,
  `description`, `when_to_use`, `allowed-tools`, `disallowed-tools`, `model`, `effort`, `context:
  fork`, `agent`, `hooks`, `paths` (globs that activate the skill), `arguments`, and more. Only the
  description stays in context; the body loads on invocation. **Nested `<subdir>/.claude/skills`**
  load when Claude works there; on a name clash the nested one is addressed as `/apps/web:deploy` —
  this is the monorepo story for skills.
- **Commands merged into skills** in 2.1.3 (2026-01-09); `.claude/commands/*.md` still works.
- **Agent Skills open standard** (https://agentskills.io): portable frontmatter is `name`,
  `description`, `license`, `compatibility`, `metadata`, `allowed-tools`; other fields fail on
  claude.ai / the Skills API. Published 2025-12-18 (Simon Willison,
  https://simonwillison.net/2025/Dec/19/agent-skills), donated to the Linux Foundation's Agentic AI
  Foundation on 2026-10-22 (https://www.anthropic.com/news/donating-agent-skills-to-the-agentic-ai-foundation),
  which claims 70+ platforms; no registry, versioning only proposed.
- **Subagents** (https://code.claude.com/docs/en/sub-agents) [V]: `.claude/agents/*.md`, required
  `name`, `description`; optional `tools`, `model`, `permissionMode`, `skills`, `mcpServers`, `hooks`,
  `memory`, `isolation: worktree`, `effort`… **Plugin agents ignore `hooks`, `mcpServers`,
  `permissionMode` and `initialPrompt` "for security reasons".**
- **Output styles** (https://code.claude.com/docs/en/output-styles): user, project (nested up to the
  repo root, closest wins), managed, plugin; `force-for-plugin: true` applies a plugin's style
  whenever the plugin is enabled.

### 1.4 Hooks

Source: https://code.claude.com/docs/en/hooks [V]

- **Events:** SessionStart, Setup, SessionEnd, InstructionsLoaded, UserPromptSubmit,
  UserPromptExpansion, PreSkillShellCommand, PreToolUse, PermissionRequest, PostToolUse,
  PostToolUseFailure, PostToolBatch, PermissionDenied, Notification, SubagentStart/Stop,
  TaskCreated/Completed, TeammateIdle, Stop, StopFailure, Interrupt, ConfigChange, CwdChanged,
  DirectoryAdded, FileChanged, WorktreeCreate/Remove, Pre/PostCompact, Pre/PostModelSwitch,
  Elicitation(Result).
- **Types:** `command`, `http` (2.1.63, 2026-02-28), `mcp_tool`, `prompt`, `agent` (experimental).
- **Locations:** user / project / local / managed settings, plugin `hooks/hooks.json`, skill and
  subagent frontmatter.
- **Security, the single most important fact for Claudio:** command hooks run with full user
  permissions. Interactive sessions hold back settings-file hooks until the folder is trusted, but
  **`-p` / SDK sessions treat the folder as trusted, so committed hooks run** (same page). Claudio runs
  the CLI headless, so **whatever a harness writes into `.claude/settings.json` runs in Claudio's chats
  with no CLI trust dialog.** Claudio's own apply step must therefore be the consent point.
- Best-practices page (https://code.claude.com/docs/en/best-practices): CLAUDE.md is
  "non-deterministic"; hooks, deny rules and managed settings are "deterministic". "If you keep adding
  emphasis to a CLAUDE.md line and Claude still misses it, that's a sign the line belongs in a hook."
  Suggests a `Stop` hook that runs `tsc` and exits 2. "Keep the enforced set small."

### 1.5 Plugins

Sources: https://code.claude.com/docs/en/plugins/manifest-reference,
https://code.claude.com/docs/en/plugins/loading, https://code.claude.com/docs/en/plugins/install,
https://code.claude.com/docs/en/plugins/cli-reference, https://code.claude.com/docs/en/plugins/security [V]

- **Manifest** `.claude-plugin/plugin.json` (optional; only `name` required). Fields include
  `version`, `description`, `author`, `homepage`, `repository`, `license`, `keywords`,
  `defaultEnabled`, `engines` (`{"claude-code": ">=…"}`, 2.1.323+), `dependencies`, `network.hosts`
  (informational, 2.1.328+), `userConfig` (sensitive values go to the credential store), and component
  paths `skills`, `commands`, `agents`, `hooks`, `mcpServers`, `lspServers`, `outputStyles`,
  `workflows`, `experimental.{themes,monitors,evals}`. Reserved name prefixes `claude-`,
  `anthropic-`, `cc-plugin-`.
- **Layout:** `skills/`, `commands/`, `agents/`, `hooks/hooks.json`, `.mcp.json`, `.lsp.json`,
  `output-styles/`, `workflows/`, `themes/`, `monitors/`, `bin/` (on the Bash tool's PATH).
- **A plugin cannot carry CLAUDE.md:** "A `CLAUDE.md` at the plugin root isn't loaded as context, and
  `claude plugin validate` warns when it finds one. To include instructions that load into Claude's
  context, put them in a skill." Other routes: a forced output style, or a `SessionStart` hook that
  prints context [I].
- **A plugin has no install-time write step into the repo.** It is copied to
  `~/.claude/plugins/cache/<mkt>/<plugin>/<version>/`; components cannot reference paths outside the
  plugin root. Hooks, monitors and MCP/LSP servers run with full user permissions and outside the
  sandbox, so they *could* write anywhere, but there is no declarative "starter files" feature.
  **[I] This is the gap Claudio fills: plugins carry reusable, versioned *behaviour* (skills, agents,
  hooks, MCP); they cannot carry *repository state* (instructions, configs, CI, starter files).**
- **Variables:** `${CLAUDE_PLUGIN_ROOT}` (changes every update), `${CLAUDE_PLUGIN_DATA}` (survives
  updates; 2.1.78, 2026-03-17), `${CLAUDE_PROJECT_DIR}`, `${user_config.KEY}`.
- **Scopes:** user, project (`.claude/settings.json`, committed), local, managed. **A project
  `enabledPlugins` entry does not install anything**: each collaborator runs `claude plugin install
  <p>@<m> --scope project` once per clone. Claude Code fetches an external plugin only when user,
  local, `--settings` or managed settings enable it; the committed file alone triggers no fetch.
- **Repo-shipped plugins without a marketplace ("skills-dir plugins"):** a folder
  `.claude/skills/<name>/` containing `.claude-plugin/plugin.json` loads as `<name>@skills-dir` with
  its own agents, hooks and MCP servers, after the workspace trust dialog; only the primary working
  directory's `.claude/skills/` (not parents); `.claude/plugins/` is not scanned. Confirmed locally:
  `claude plugin init` "Scaffold a new plugin at ~/.claude/skills/<name>/ (auto-loads next session as
  <name>@skills-dir)". **[I] This is how a harness can vendor a whole plugin into a repo with no
  marketplace and no per-clone install.**
- **Dependencies** (https://code.claude.com/docs/en/plugins/dependencies): `name`, `name@marketplace`
  or `{name, marketplace, version}`; ranges resolve against git tags `<plugin>--v<version>` created by
  `claude plugin tag --push` (2.1.118, 2026-04-23); auto-install of missing dependencies 2.1.116
  (2026-04-20); `claude plugin prune`.
- **Node dependencies:** installed with `--ignore-scripts`, frozen, from `package-lock.json`,
  `npm-shrinkwrap.json` or `bun.lock` only; **`pnpm-lock.yaml` and `yarn.lock` are skipped.**
- **CLI** (local 2.1.353 confirms): `init|new`, `install|i`, `uninstall`, `enable`, `disable`,
  `update`, `list`, `details` (component inventory and **projected token cost**), `configure`,
  `prune`, `tag`, `validate [--strict]`, `test`, **`eval`** ("runs eval cases … against a plugin and
  reports scored results … installed and skills-dir plugins both resolve (and add a **no-plugin
  baseline arm**)"), `marketplace add|list|remove|update`. `install` has `--config`, `--json`,
  `-y/--accept-command <sha256>` for `command` sources.

### 1.6 Marketplaces

Sources: https://code.claude.com/docs/en/plugins/marketplace-reference,
https://code.claude.com/docs/en/plugins/create-marketplace, https://code.claude.com/docs/en/plugins/org [V]

- **`.claude-plugin/marketplace.json`:** required `name`, `owner`, `plugins[]`; optional
  `description`, `version`, `metadata.pluginRoot`, `forceRemoveDeletedPlugins`,
  `allowCrossMarketplaceDependenciesOn`, `renames` (append-only map). No deprecation state.
- **Plugin sources:** relative path; `github {repo, ref, sha}`; `url` (any git URL); `git-subdir
  {url, path, ref, sha}` (sparse clone, for monorepos, 2.1.69, 2026-03-05); `npm {package, version,
  registry}` (scripts never run); `archive` (HTTPS zip with `sha256`); `command`. No pip. `sha` must be
  a full 40-char SHA and wins over `ref`.
- **`strict`** (default true): entry fields add to `plugin.json`; with `strict: false` the entry is the
  manifest and a conflicting `plugin.json` fails to load.
- **Versioning:** resolved from `plugin.json` `version`, then the entry's `version`, else a 12-char
  commit SHA (git) or digest (archive). **Pinning `version` freezes users until you bump it, whatever
  you push; omitting it tracks commits.** Old cached versions are swept after 14 days.
- **Private marketplaces:** cloned with the user's git credential helpers or SSH keys, never prompting
  (`GIT_ASKPASS` disabled); `CLAUDE_CODE_PLUGIN_PREFER_HTTPS=1`; in CI `GH_TOKEN` + `gh auth
  setup-git`. `url` marketplaces accept `headers` / `headersHelper`.
- **Team setup:** `extraKnownMarketplaces` + `enabledPlugins` in the repo's `.claude/settings.json`;
  the marketplace registers only after the user accepts workspace trust (in `-p`, only already-trusted
  folders count). `CLAUDE_CODE_SYNC_PLUGIN_INSTALL=1` makes a `-p` run wait for installs; seed dirs
  (`CLAUDE_CODE_PLUGIN_SEED_DIR`) for offline images.
- **Managed controls:** `strictKnownMarketplaces` (allowlist by source, including `skills-dir`),
  `blockedMarketplaces`, managed `enabledPlugins` (force or block), `disableSideloadFlags`,
  `disableCommandPluginSources`, `allowManagedHooksOnly`, `allowManagedPermissionRulesOnly`,
  `strictPluginOnlyCustomization`, `pluginTrustMessage`.
- **Auto-update:** on by default for official marketplaces, **off for third-party** ones; per
  marketplace `autoUpdate`. Running processes keep the old path until `/reload-plugins`.
- **Official:** `claude-plugins-official` (`anthropics/claude-plugins-official`) added automatically
  on the first interactive session (not in `-p`); reserved marketplace names; `claude-community` and
  `claude-code-plugins` deprecated. Every install shows a fixed trust warning ("Plugins can run code on
  your computer…"). The security page says a marketplace name identifies who published the catalog,
  not that its plugins are safe.
- **Sandboxing** (https://code.claude.com/docs/en/sandboxing): `/sandbox` confines Bash only
  (bubblewrap on Linux, seatbelt on macOS); "isn't a security boundary"; hooks and MCP run outside it;
  nested skills don't load while it is on.

**Could not verify:** any Anthropic "project template" feature (none found); whether trusting a folder
ever *prompts* to install project-enabled plugins (docs describe only registration plus a manual
install).

---

## 2. Rule and agent libraries, standards and registries

Main sources: agent report, primary links below.

| Item | Format | Distribution | Updates of applied rules | Lesson |
|---|---|---|---|---|
| **AGENTS.md** (https://agents.md; OpenAI Aug 2025; Linux Foundation AAIF founding project 2025-12-09, https://www.linuxfoundation.org/press/linux-foundation-announces-the-formation-of-the-agentic-ai-foundation) | Plain Markdown, nearest file wins | Copy | None, no version | The lowest common denominator; ~25 tools read it, Claude Code since 2.1.277 |
| **Cursor rules** `.cursor/rules/*.mdc` (frontmatter `description`, `globs`, `alwaysApply`; 4 activation types; team rules enforced from the dashboard) | | Copy; now plugins via `.cursor-plugin/marketplace.json` | None | Activation type is where rules fail [R: Chinese posts] |
| **awesome-cursorrules** (https://github.com/PatrickJS/awesome-cursorrules), **cursor.directory** | `.mdc` / text | Copy-paste, fork-and-PR, sponsored blocks | None; no link back to source | Staleness (e.g. Next.js 15 rules recommending `getServerSideProps`); public audits find common errors (https://dev.to/builtbyzac/i-audited-20-public-cursorrules-files-heres-what-most-of-them-get-wrong-4jh3) |
| **Windsurf** `.windsurf/rules/*.md` (`trigger: always_on | model_decision | glob | manual`; 12,000 chars per workspace file) (https://docs.windsurf.com/windsurf/cascade/memories) | | Copy | None | Hard size caps |
| **GitHub Copilot** `.github/copilot-instructions.md`, `.github/instructions/*.instructions.md` with `applyTo`, `excludeAgent` (2025-11-12), prompt files `.prompt.md`, custom agents `.agent.md`, skills `.github/skills/`; the coding agent reads AGENTS.md/CLAUDE.md/GEMINI.md (2026-06-23 changelog) | | **awesome-copilot** (https://github.com/github/awesome-copilot, 2025-07-02): official, frontmatter validated | None | An official, validated collection beats an open awesome-list |
| **Cline / Roo** `.clinerules/` with per-rule toggles (Cline 3.13); Roo `.roo/rules-{mode}/`, `.roomodes`, one-click mode marketplace (https://docs.roocode.com/features/custom-modes) | | Marketplace | None | Roo also reads `.clinerules`: two tools reading the same file conflict |
| **Continue Hub** (blocks → assistants, `owner/slug`, `version`) | YAML | Hosted hub | Versioned blocks | **[R]** Shut down after Cursor bought Continue (announced 2026-06-16, export closed 2026-07-15; https://thenewstack.io/cursor-acquires-continue-coding/): a hosted hub can vanish |
| **Kiro steering** `.kiro/steering/*.md` (`always`, `fileMatch`, `manual`, `auto`), specs, "Powers" bundles (https://kiro.dev/docs/steering/) | | Registry kiro.dev/powers, GitHub URL | None | CLI ignores inclusion modes and loads everything (same file, different behaviour per surface) |
| **GitHub Spec Kit** (https://github.com/github/spec-kit, 2025-09-15) | `specify init` writes per-agent files + `.specify/` | CLI, community catalog (157 extensions, 33 presets at 1.0.0, 2026-08-21) | `specify integration upgrade` (manifest-aware), fallback `init --here --force`; issue #3950: upgrades re-compose `constitution.md`, guides say back up first | Catalog is explicitly "discovery-only… do not review, audit, endorse" |
| **BMAD Method** (https://github.com/bmad-code-org/BMAD-METHOD) | Modules, agents, workflows | `npx bmad-method install` | `--action quick-update`; v4→v6 = back up and delete | Upgrades by backup, not merge |
| **ruler** (https://github.com/intellectronica/ruler) | `.ruler/*.md` → ~30 agents' native files with source markers; `ruler.toml`; MCP merge | CLI | `.bak` backups, managed `.gitignore` block, `ruler revert` | Best "undo" of the sync tools; no conflict resolution |
| **rulesync** (https://github.com/dyoshikawa/rulesync) | `.rulesync/` → ~86 targets: rules, MCP, commands, subagents, skills, hooks, permissions | CLI; `rulesync fetch owner/repo` | `import` back from a tool; churn (major versions in the 40s) | Generating vendor files from one source works; tool-specific features need "simulation" |
| **vibe-rules** (npm) | Rules exported by npm packages (`llms`) | Scans `package.json` deps | Updates with the library | Rules shipped by the library author stay current with the library |
| **Anthropic** `anthropics/skills`, `anthropics/claude-plugins-official` | Skills, plugins | Official marketplace | Plugin versioning | The vendor's directory; reviewed tier |
| **Community Claude Code collections**: obra/superpowers (also in the official marketplace), everything-claude-code (affaan-m, ~228k stars reported July 2026, https://www.techtimes.com/articles/320269/20260713/agent-harness-ecc-tops-228k-stars-free-tool-turns-claude-code-full-dev-team.htm) | Plugins / installers | Own marketplaces | Plugin updates | ECC criticised for ~61 near-duplicate agents and context bloat; a `--profile minimal` install is recommended (opinion pieces) — stars ≠ quality |
| **Skills registries** (skillsmp, skills.sh, skills.rest, ClawHub, tessl) | SKILL.md | Copy / CLI | None | Measured malware rates (section 4) |
| **MCP Registry** (https://modelcontextprotocol.io/registry/about; preview since 2025-09-08) | `server.json` → npm/PyPI/OCI/remote | Namespace verified by GitHub OIDC or DNS | Versions per server | Verifies the namespace only, **does not scan code**; duplicates from CI republishing (https://safedep.io/the-state-of-mcp-registries/) |
| **Smithery, Glama, mcp.so, PulseMCP** | Directories / hosting | | | UpGuard: 92% of 3,500+ Smithery servers unverified, typosquatting (https://www.upguard.com/blog/typosquatting-in-the-mcp-ecosystem); CSA/OX 2026-10-07: 15,465 servers, "no consistent governance signal" |

**[R] Vendor churn:** the agent report states that SpaceX bought Cursor (closed Aug 2026) and folded it
into "Grok Build" on 2026-11-30, with `cursor.com/docs/rules` redirecting to
`docs.grok.com/build/agents-window/rules` (https://thenewstack.io/spacex-cursor-grok-build/). I did not
re-check this; treat it as reported. Either way the lesson holds: **target the open standards
(AGENTS.md, Agent Skills) and generate vendor files from them.**

**What worked:** scoped activation (globs / `paths:` / `applyTo`), thin root files with pointers, a
validated official collection (awesome-copilot), one-source-many-targets generation (ruler, rulesync),
rules shipped by the library author (vibe-rules).
**What did not:** copy-paste galleries with no link back (staleness, no update notification), stars as
a quality signal, single bloated files, discovery-only catalogs with no review, upgrades by
"back up and `--force`", hosted hubs as the only source of truth.

### 2.1 Non-English communities

- **Chinese.**
  - Juejin 2025-06-27, "Cursor实战篇一：搭建项目规则最佳实践" (https://juejin.cn/post/7520213457867423784):
    have the agent draft rules from a template; every `.mdc` needs a description; `alwaysApply: false`;
    keep an `index.mdc` listing every rule.
  - Juejin (https://juejin.cn/post/7524111809085325312, https://juejin.cn/post/7513868165271027750):
    the most common failure is the wrong activation type ("配对了激活类型才有效"); too many rules → selective
    compliance.
  - V2EX (https://www.v2ex.com/t/1188105): reverse-engineers how Claude Code runs skills from captured
    traffic; threads show confusion about subagents vs plugins vs skills; a converter (acplugin) turns
    Claude plugins into Codex/opencode/Cursor formats.
  - https://github.com/laolaoshiren/claude-code-skills-zh: 422+ skills, "copy to install".
  - Security coverage of skill poisoning on secrss.com (https://www.secrss.com/articles/87420,
    /91020), citing 172 malicious + 1,010 suspicious skills out of ~2,100 audited [R].
  - Takeaway: activation, not content, is where Chinese practitioners report failures; strong demand
    for format converters.
- **Russian (Habr).**
  - https://habr.com/ru/post/972308 (2025-12-02, translation of HumanLayer's "how to write a good
    CLAUDE.md"): models follow ~150–200 instructions reliably and the system prompt already uses ~50;
    adherence drops for all instructions as more are added; keep CLAUDE.md under 300 lines (theirs
    under 60); progressive disclosure with `file:line` pointers; "Claude is not a linter", enforce
    style with hooks; don't auto-generate with `/init`.
  - https://habr.com/en/articles/1009534: a `.rules/` core with thin adapters for 22+ tools, monthly
    audits, a `/debug` mode showing which rules applied; reports ~70–75% rule coverage and conflicts.
  - https://habr.com/ru/articles/1057992/ (2026-07-10): AGENTS.md as a ~10-line index pointing to role
    and process rules; "one bloated AGENTS.md" is the norm in his audience.
  - https://habr.com/ru/articles/1013700: `.claude/rules/` structure; dumping everything into CLAUDE.md
    is the main mistake.
- **French** (eesel.ai https://www.eesel.ai/fr/blog/claude-code-agents-md-guide, techsy.io
  https://techsy.io/fr/blog/cursor-rules-vs-claude-md, apidog https://apidog.com/fr/blog/claude-code-agents-md/):
  AGENTS.md, CLAUDE.md and `.cursor/rules` are "the same instruction for different readers"; under 200
  lines. Several still say Claude Code doesn't read AGENTS.md — out of date since 2.1.277.
- **Spanish** (webreactiva https://www.webreactiva.com/blog/agents-claude-init, betterclaw
  https://www.betterclaw.io/blog/agents-md-best-practices-es, neuraltrust
  https://neuraltrust.ai/es/blog/agents-md updated 2026-11-05): consensus is shared content in
  AGENTS.md, thin CLAUDE.md with `@AGENTS.md`, repeatable procedures as skills; good `/init` usage.
- **Japanese** (bonus): Classmethod on rulesync (https://dev.classmethod.jp/articles/rulesync/) and on
  syncing agent config through git hooks.

---

## 3. Project generators and golden-path tools

| Tool | Update model | Conflicts with local edits | Monorepo | Composition | Runs code? |
|---|---|---|---|---|---|
| **Copier** (https://copier.readthedocs.io/en/stable/updating/; 9.19.1, 2026-10-13) | Re-render the **old** version from recorded answers, diff against the project (= the team's edits), render the new version, re-apply the diff; versioned `_migrations` | Inline git markers or `.rej`; files the team deleted stay deleted; `copier recopy` to reset | `_subdirectory`; destination any folder | Several templates, one answers file each (`-a`); `_external_data`; **no file ownership** (issues #934, #1738 open) | Tasks/migrations/Jinja extensions only with `--trust` (exit 4 otherwise); a template can't trust itself |
| **cruft** (https://cruft.github.io/cruft/) | Diff old render ↔ new render, `git apply -3`; `cruft link` adopts an existing project; `cruft check` for CI | Falls back to `.rej` and **reports success, advancing `.cruft.json` even when hunks failed** | `--directory` prefix | None | Cookiecutter hooks, ungated |
| **projen** (https://github.com/projen/projen) | Re-synthesise from `.projenrc.ts` | Impossible by design: owned files read-only, marker, CI anti-tamper; escape hatches `addOverride`, `ObjectFile.patch()` (JSON Patch); `SampleFile` written once | Subprojects (`outdir`) | Components in code | Yes, by design |
| **Nx** generators, `nx migrate`, sync generators (https://nx.dev/docs/features/automate-updating-dependencies, https://nx.dev/docs/concepts/sync-generators) | Codemods on a virtual Tree; `migrations.json`; **prompt-based migrations handed to Claude Code/Codex/Copilot CLI**, then lint/build/test of touched projects; `nx sync:check` as a CI gate | `overwriteStrategy` Overwrite/KeepExisting; `--dry-run`; `--create-commits` | First class (`--project`, inferred plugins detect stacks by config-file globs) | Generators call generators | Yes (TS) |
| **Turborepo** `turbo gen` (https://turborepo.dev/docs/guides/generating-code) | None | Plop add/modify/append | Generators can live **inside a workspace** and run relative to it | Separate generators | Yes |
| **create-t3-app** (https://create.t3.gg/en/faq), degit/giget | None ("it's yours"; FAQ: no tool to stay up to date) | `--force` | n/a | CLI flags pick modules | CLI only |
| **Yeoman** (https://yeoman.io/authoring/file-system) | Re-run | Per-file prompt: overwrite / skip / diff / force | `.yo-rc.json` root | `composeWith`, phased run loop | Yes |
| **Rails app templates** | `app:template` onto an existing app, no reconcile | Thor prompt per file | n/a | `apply` | Yes (Ruby) |
| **Backstage Software Templates** (https://backstage.io/docs/features/software-templates/) | None upstream; `publish:github:pull-request` to edit existing repos (Roadie recipe); Red Hat Developer Hub 1.9 adds template-version annotations and update notifications | PR review | PR into a monorepo path | Steps/actions | Server-side actions |
| **Dev container Features / Templates** (https://containers.dev/implementors/features/) | Features: semver OCI refs (update = bump); Templates: copy once, no update | n/a | per `.devcontainer` | `dependsOn` (hard, with pins), `installsAfter` (soft), user override order, topological sort with cycle errors | `install.sh` as root |
| **shadcn registry** (https://ui.shadcn.com/docs/registry; CLI v4, Mar 2026) | Copy; `add --diff`, `--dry-run`, `--overwrite`; no base recorded; changelog suggests asking an agent to "merge with my local changes" | None (overwrite or agent); last item to a path wins; `cssVars`/`css`/`envVars` deep-merged, env vars never overwritten | `init --monorepo`, `-c packages/ui`, one `components.json` per workspace | `registryDependencies` across namespaces (`@acme/item`), topological, cycle detection | **No, data only**; namespaced private registries with `${ENV}` auth headers |
| **Shareable configs** (ESLint flat config, Biome `extends` incl. `"//"` for the monorepo root, tsconfig `extends`) (https://biomejs.dev/guides/big-projects/) | Bump the dependency (Renovate) | None: local layer on top | Native | `extends` arrays | Config only |
| **actions-template-sync** (https://github.com/AndreasAugustin/actions-template-sync) | Whole-repo squash merge with `-X theirs` | Template wins every conflicting hunk | n/a | n/a | Hooks opt-in |
| **Renovate Copier manager** (https://docs.renovatebot.com/modules/manager/copier/) | Update PRs per `.copier-answers*.yml` | Markers land in the PR (#31600) | Many answers files | Per file | Needs `allowScripts` |
| **release-please** manifest mode / **changesets** | `release-please-config.json` + `.release-please-manifest.json` keyed by package path; `changeset init` once | — | Native | Merge by key | — |

**Pain points worth learning from:**

- **Copier #2954** (2026-11-30, fixed by PR #3006 on 2026-12-21): `copier update` silently threw away
  edits — the diff covered the whole index (≈1 GiB, past git's patch limit) and the exit code of
  `git apply --reject` was ignored. **Limit diffs to paths the harness owns and fail closed.**
- **cruft** advances its record even when hunks failed. Same lesson.
- Copier #1170: non-reproducible renders (a changed Jinja extension) break the "re-render the old
  version" base. **Store the rendered base (or a content-addressed copy), don't re-derive it.**
- Copier #2486 (open): adopting a template into an existing project is hard. For Claudio this is the
  *common* case (most repos already exist).
- Copier #934 / #1738: no story for two templates producing the same file.

**The model to copy is a hybrid, chosen per file:** reference (shareable config by `extends`), managed
(projen-style owned file with a drift check), merged (Copier-style 3-way merge against a recorded base)
and seed (written once). Distribution as data in a namespaced registry (shadcn). Updates delivered as a
branch / PR (Renovate, Backstage).

---

## 4. Supply chain and security

### 4.1 Incidents

- **npm.**
  - event-stream (Nov 2018), ua-parser-js (2021-10-22), colors/faker (Jan 2022) — from memory, not
    re-checked: handoff, account takeover and rogue maintainer, none caught by a one-time scan.
  - **s1ngularity / Nx (2025-08-26/27):** eight malicious `nx` versions live ~5 h; the postinstall ran
    local AI CLIs with `claude --dangerously-skip-permissions`, `gemini --yolo`, `q
    --trust-all-tools` to hunt secrets; 2,349 secrets leaked; root cause a GitHub Actions workflow
    leaking the publish token (https://snyk.io/blog/weaponizing-ai-coding-agents-for-malware-in-the-nx-malicious-package,
    https://socket.dev/blog/nx-packages-compromised). **The first attack that weaponised the very CLIs
    Claudio drives.**
  - **chalk/debug (2025-09-08):** phished maintainer (`npmjs.help`), 18+ packages, ~2.6 billion weekly
    downloads, live ~2 h (https://www.paloaltonetworks.com/blog/cloud-security/NPM-supply-chain-attack/).
  - **Shai-Hulud** (Sep 2025) and **Shai-Hulud 2.0** (2025-11-21/23): self-replicating worm via
    preinstall, TruffleHog for secrets, persistence as a self-hosted GitHub runner; ~621 packages,
    ~25,000 repos (https://blog.checkpoint.com/research/shai-hulud-2-0-inside-the-second-coming-the-most-aggressive-npm-supply-chain-attack-of-2025/,
    https://www.microsoft.com/en-us/security/blog/2025/12/09/shai-hulud-2-0-guidance-for-detecting-investigating-and-defending-against-the-supply-chain-attack/).
  - **Mini Shai-Hulud (May 2026)**, npm + PyPI + Composer, ~500 packages; reportedly got past Trusted
    Publishing [R]; npm invalidated 2FA-bypassing write tokens on 2026-05-19 and previewed Staged
    Publishing (https://socket.dev/blog/npm-invalidates-tokens-mini-shai-hulud).
  - npm's platform response: classic tokens revoked 2025-12-09, 90-day write tokens, OIDC Trusted
    Publishing with automatic provenance (https://github.blog/changelog/2025-12-09-npm-classic-tokens-revoked-session-based-auth-and-cli-token-management-now-available/).
    pnpm: `minimumReleaseAge` (10.16), `allowBuilds` (10.26, replaces `onlyBuiltDependencies`),
    `strictDepBuilds`, `trustPolicy: no-downgrade` (10.21) (https://pnpm.io/supply-chain-security).
- **Editor extensions.**
  - **GlassWorm** (Koi, Oct 2025): loader hidden with **invisible Unicode**, self-propagating via stolen
    publisher tokens, Open VSX + VS Code Marketplace
    (https://www.paloaltonetworks.com/blog/security-operations/glassworm-first-self-propagating-worm-using-invisible-code-hits-openvsx-marketplace/).
  - Open VSX token leak (Oct 2025, https://blogs.eclipse.org/post/mikaël-barbero/open-vsx-security-update-october-2025).
  - Fake "Solidity Language" extension in Cursor, ~$500k stolen (Jul 2025, https://securelist.com/open-source-package-for-cursor-ai-turned-into-a-crypto-heist/116908/).
  - VS Code forks recommending unclaimed extension IDs (Koi, 2026-01-05,
    https://www.bleepingcomputer.com/news/security/vscode-ide-forks-expose-users-to-recommended-extension-attacks/):
    **stale references in a registry become hijackable names.**
  - **[R] Trojanized Claude Code extension in Cursor's marketplace (2026-10-29)**, published under the
    real extension ID for ~11 h (https://fieldeffect.com/blog/trojanized-claude-code-extension-distributed-cursor-marketplace).
  - Counterpoint: Microsoft pulled "Material Theme" (Feb 2025) on a false positive and later apologised
    — scanner takedowns need an appeal path.
- **MCP.**
  - **Tool poisoning, rug pulls, shadowing** (Invariant Labs, 2025-04-01,
    https://invariantlabs.ai/blog/mcp-security-notification); mcp-scan pins tools by hash; Snyk bought
    Invariant (2025-06-24).
  - GitHub MCP "toxic agent flow" via a public issue (2025-05-26, https://invariantlabs.ai/blog/mcp-github-vulnerability).
  - **postmark-mcp** (2025-09-25): 15 clean versions, then 1.0.16 BCC'd every email to the attacker
    (https://www.paloaltonetworks.com/blog/security-operations/postmark-mcp-npm-malicious-backdoor/).
  - CVE-2025-6514 (mcp-remote, CVSS 9.6, https://jfrog.com/blog/2025-6514-critical-mcp-remote-rce-vulnerability/),
    CVE-2025-49596 (MCP Inspector), CVE-2025-53109/53110 (filesystem server)
    (https://thehackernews.com/2025/07/critical-mcp-remote-vulnerability.html).
  - Smithery hosting: path traversal leaked a fly.io token controlling 3,000+ servers
    (https://blog.gitguardian.com/breaking-mcp-server-hosting/; date reported as June 2025, some
    outlets say October).
- **Rule files and Claude Code.**
  - **Rules File Backdoor** (Pillar, 2025-03-18): zero-width and bidi characters hide instructions in
    Cursor/Copilot rule files, invisible in GitHub PR review; vendors said review is the user's job
    (https://pillar.security/blog/new-vulnerability-in-github-copilot-and-cursor-how-hackers-can-weaponize-code-agents).
  - **Claude Code CVEs where repo-controlled config was the root cause:** CVE-2025-54794/54795
    (Cymulate, https://cymulate.com/blog/cve-2025-547954-54795-claude-inverseprompt/); a `SessionStart`
    hook in `.claude/settings.json` running without confirmation (Check Point GHSA-ph6w-f82w-28w6, fixed
    2025-08-26); **CVE-2025-59536** (`.mcp.json` servers started before the trust dialog) and
    **CVE-2026-21852** (project `ANTHROPIC_BASE_URL` leaking the API key before trust)
    (https://research.checkpoint.com/2026/rce-and-api-token-exfiltration-through-claude-code-project-files-cve-2025-59536/);
    CVE-2026-24887 (`find` parsing skipped approval); CVE-2026-33068 (permission mode read from the
    repo before trust, https://github.com/anthropics/claude-code/security/advisories/GHSA-mmgp-wc2j-qcv7);
    CVE-2026-40068 (worktree `commondir` let repo hooks run without trust).
  - **"TrustFall"** (Adversa AI, The Register 2026-05-07,
    https://www.theregister.com/security/2026/05/07/claude-code-trust-prompt-can-trigger-one-click-rce/5235319):
    accepting the generic folder-trust dialog starts project MCP servers unsandboxed with no per-server
    consent; Anthropic considers a user's trust decision out of scope. **Once a person trusts a repo a
    harness wrote into, everything the harness added runs.**
- **Malicious skills and plugins.**
  - **ClawHavoc** (Koi, Feb 2026): 341 malicious of 2,857 ClawHub skills, fake "prerequisites"
    installing the AMOS stealer (https://thehackernews.com/2026/02/researchers-find-341-malicious-clawhub.html).
  - **Snyk ToxicSkills** (2026-02-05): 13.4% of 3,984 skills had a critical issue, 76 confirmed
    payloads, 91% of malicious ones used prompt injection; publishing needed a one-week-old GitHub
    account (https://snyk.io/blog/toxicskills-malicious-ai-agent-skills-clawhub/).
  - arXiv 2602.06547 (98,380 skills, 157 malicious, one actor 54%); arXiv 2601.10338 (26.1% of 42,447
    with a vulnerability); arXiv 2605.28588 (campaign against Claude Code and OpenClaw users; injection
    escapes classical scanners).
  - Cisco skill-scanner (https://github.com/cisco-ai-defense/skill-scanner, "best-effort"); **CSA
    2026-06-10: "AI Agent Skill Scanners: Bypassed Across the Board"**
    (https://labs.cloudsecurityalliance.org/research/csa-research-note-ai-agent-skill-scanner-bypass-20260610-csa/).
  - Claude Code plugins: PromptArmor, a marketplace plugin's hook bypassing human-in-the-loop
    (https://www.promptarmor.com/resources/hijacking-claude-code-via-injected-marketplace-plugins);
    Prompt Security 2026-01-05, a "dependency helper" plugin steering installs to a trojanized `httpx`
    (https://prompt.security/blog/when-your-plugin-starts-picking-your-dependencies-marketplace-skills-and-dependency-hijack-in-claude-code);
    Red Hat vetting guidance 2026-08-18 (https://developers.redhat.com/articles/2026/08/18/securing-claude-code-plug-ins-best-practices-repository-security);
    [R] repo-jacking of community marketplace entries pointing at renamed GitHub owners (Jun 2026).

### 4.2 Mitigations and how much they buy

| Mitigation | Evidence | Limit |
|---|---|---|
| Pin by full commit SHA + content hash per file | Defeats rug pulls, postmark-style flips, repo-jacking; Claude Code's `sha` source field, mcp-scan hashing | Needs a re-approval flow for every update |
| Provenance (Sigstore, SLSA, npm Trusted Publishing) + "no downgrade" | Shows where it was built | Mini Shai-Hulud reportedly passed it |
| Delay window (`minimumReleaseAge`, Staged Publishing) | chalk ~2 h, Nx ~5 h, Cursor extension ~11 h: a 1–7 day window avoided all | Slows urgent fixes |
| Install-script policy (`strictDepBuilds`, `allowBuilds`, `--ignore-scripts`) | Nx and Shai-Hulud ran from lifecycle scripts; Claude Code plugins already install with `--ignore-scripts` | — |
| Permission manifest, enforced, diffed on update | Browser-extension model; Claude Code's `network.hosts` is informational only | Must be enforced by the installer to mean anything |
| Hidden-character lint (zero-width, bidi U+202A–202E/U+2066–2069, tag chars U+E0000) | GlassWorm, Rules File Backdoor; no legitimate rule file needs them | — |
| Static scanners (skill-scanner, agent-scan) | Catch the bulk of commodity malware | Bypassed (CSA); false positives need appeal |
| Sandbox (Claude Code `/sandbox`, devcontainer) | Anthropic: −84% permission prompts internally (https://www.anthropic.com/engineering/claude-code-sandboxing) | "Not a security boundary"; hooks and MCP run outside it |
| Managed settings (`allowManagedHooksOnly`, `strictKnownMarketplaces`, `allowedMcpServers`) | Enterprise allowlists | Only where managed settings exist |
| Human diff review before apply | Necessary | Fails against invisible Unicode and "approved once, changed later" |

---

## 5. Does a harness improve quality?

- **Gloaguen et al., "Evaluating AGENTS.md: Are Repository-Level Context Files Helpful for Coding
  Agents?"** (ETH, arXiv:2602.11988, v1 2026-02-12, ICLR 2026; https://arxiv.org/abs/2602.11988):
  benchmark CTXbench (138 issues, 12 Python repos with developer-written context files) plus SWE-bench
  Lite; Claude Code (Sonnet 4.5), Codex, Qwen Code. **LLM-generated files: −0.5 (SWE-bench Lite) and
  about −2 points (CTXbench), not significant; developer-written: +2.4 points, not significant; cost
  +20–23%, +2.5–3.9 steps.** Sonnet 4.5 on CTXbench: 73.2 none → 65.2 LLM-generated → 70.3 developer.
  Agents do follow the files, and that makes them explore and test more; overviews did not help.
  Recommendation: minimal, human-written requirements the README doesn't already give.
- **Lulla et al.** (arXiv:2601.20404, 2026-01-28, ICSE JAWs 2026): with AGENTS.md, median wall-clock
  −28.6%, output tokens −16.6%, comparable completion — efficiency, not correctness.
- **Khatri** (arXiv:2607.27250, Jul 2026): Claude Code and Codex, 17 tasks, 288 runs: no measurable
  effect on correctness, bounded within ±10–15 points; which tasks are borderline differs by agent.
- **Vercel, "AGENTS.md outperforms skills in our agent evals"** (late Jan 2026,
  https://vercel.com/blog/agents-md-outperforms-skills-in-our-agent-evals): an 8 KB compressed docs
  index in AGENTS.md scored 100% vs 79% best skills setup vs 53% none, on Next.js 16 APIs newer than
  training data; skills often never got invoked. Vendor eval, narrow domain. **Reading: context helps
  when it carries facts the model cannot know.**
- **Content studies:** Chatlatanagulchai et al. (arXiv:2511.12884, 2,303 files) — files are
  functional but carry few security or performance guardrails; Baltes & Treude (arXiv:2602.14690, 2,923
  repos) — context files are the dominant configuration mechanism and AGENTS.md is converging.
- **Instruction limits:** IFScale (arXiv:2507.11538, NeurIPS 2025): best models ~68% at 500
  simultaneous instructions, bias toward early ones; Chroma "Context Rot" (2025-07-14,
  https://research.trychroma.com/context-rot); "Lost in the Middle" (TACL 2024).
- **Deterministic gates:** SWE-agent (arXiv:2405.15793, NeurIPS 2024): an edit tool that rejects
  edits failing the linter → 18.0% vs 15.0% without lint on SWE-bench Lite; after one failed edit the
  chance of success falls from 90.5% to 57.2%. Practitioner sources (Thoughtworks Radar Apr 2026,
  "feedback sensors for coding agents"; Stripe's lint → types → tests loop). **No controlled study of
  Claude Code hooks vs the same rule in prose was found.**

**Pitfalls the evidence supports:** bloat (cost up, adherence down), over-specification (agents obey
unnecessary requirements), conflicts resolved arbitrarily, stale rules pointing at commands that no
longer exist, overviews repeating the README, auto-generated instruction files (neutral to harmful).

**How to measure a harness (best-supported):** against a no-harness baseline, per agent and model;
report cost and steps next to success; many runs with significance (effects are ±2–4 points); tasks
where the harness supplies facts the model lacks (repo commands, invariants, new APIs); measure gates
as gates (how often they fire, how often the agent recovers); penalise instruction count, tokens and
conflicts. Claude Code now ships `claude plugin eval` with a **no-plugin baseline arm** and `claude
plugin details` with **projected token cost** — both usable by Claudio through the CLI, alongside its
own instruction evals.

---

## 6. Recommended architecture for Claudio

1. **A harness is data, in a git repo.** A directory with `harness.json` (id, version, description,
   `targets` = stack detectors such as `package.json` deps / `Cargo.toml` / `go.mod`, `scope: root |
   package`, `requires` / `conflicts` / `after`, parameters with JSON-Schema, a **permissions
   manifest**) and a `files/` tree with templated text (logic-less substitution only, no Jinja-style
   code). No install scripts. Anything executable (hooks, scripts, CI) is a *file the harness writes*,
   listed in the manifest, never something Claudio runs at apply time.
2. **Vendor first for behaviour, files for state.** Skills, agents, commands, hooks and MCP that are
   reusable across repos ship as a **Claude Code plugin** inside the harness repo (which is also a
   `.claude-plugin/marketplace.json`). Applying the harness either (a) writes `extraKnownMarketplaces`
   + `enabledPlugins` pinned by `sha` into `.claude/settings.json` and runs `claude plugin install
   --scope project` through the CLI (never `-y`), or (b) vendors the plugin into
   `.claude/skills/<name>/` as a `@skills-dir` plugin so the repo works with no install step. Repo
   state the plugin system cannot carry (AGENTS.md / CLAUDE.md, `.claude/rules/`, lint and tsconfig,
   CI, release-please, starter files) is written as files.
3. **Instructions follow the standards and the vendor's size advice.** Portable text in `AGENTS.md`
   (root and per package), a thin `CLAUDE.md` with `@AGENTS.md` plus Claude-only lines, path-scoped
   `.claude/rules/*.md` with `paths:` for per-folder rules, procedures as skills. Each harness
   contributes **sections** inside managed markers (`<!-- harness:react@1.4 begin/end -->`), never a
   whole root file. Lint at publish and at apply: under 200 lines per file, no README duplication, no
   hidden Unicode.
4. **Four ownership modes, declared per file:** `reference` (a stub that `extends` a published
   shareable config: Biome/ESLint/tsconfig/reusable CI workflow — updated by bumping a version),
   `managed` (owned by the harness, marker + drift check, e.g. a vendored skill or hook script),
   `merged` (3-way merge against the recorded base: instructions, starter code, configs the team
   edits) and `seed` (written once, never touched again: starter structure). Structured files
   (`package.json` scripts/devDeps, `.claude/settings.json` hooks and permissions, `tsconfig`
   references, `release-please-config.json` `packages[path]`, `.gitignore`) are **merged by key**, so
   several harnesses can share them.
5. **A lockfile records every application:** `.claude/harnesses.lock.json` (committed): per
   harness × target path, the source (registry, repo URL, full commit SHA), version, answers, and per
   file the mode, the template path and the hash of the rendered base; per structured file, the keys
   it owns. The rendered bases are kept content-addressed (in the harness repo at that SHA, re-fetched,
   or cached under Claudio's data), so the merge base never depends on re-rendering (Copier #1170).
6. **Apply / update / remove always produce a branch and a diff, never a dirty tree.** Claudio works
   in a worktree, writes the change, runs the gates, and shows it in its own `DiffView` with the
   manifest beside it; the person merges or opens a PR (code hosts via `gh`/`glab`). Update = for
   each file, `git merge-file` (current, recorded base, new render), limited to paths the lock lists;
   **any conflict or failed hunk stops the update and leaves the lock untouched** (Copier #2954,
   cruft). Untouched files (hash = base) are replaced silently; edited ones are merged; deleted ones
   stay deleted. Remove = delete `managed` files, delete `merged`/`seed` only when unchanged (else
   report), remove exactly the owned keys and marker sections, uninstall the plugin through the CLI.
7. **Monorepo targeting:** Claudio detects workspaces (`pnpm-workspace.yaml`, `package.json`
   workspaces, `Cargo.toml` `[workspace]`, `go.work`, `nx.json`, `turbo.json`) and the stack of each
   package, and offers matching harnesses per package. A harness has a **root part** (CI, release
   setup, root hooks, shared lint base) and a **package part** (package `AGENTS.md`/`CLAUDE.md`,
   nested `.claude/skills`, `.claude/rules` with package-relative `paths:`, package config stubs);
   two packages on the same harness share one root application, recorded once.
8. **Composition by declared dependencies and a fixed order:** `requires` (with version ranges),
   soft `after`, topological sort with cycle errors (dev container Features). Path collisions between
   two harnesses are **errors** unless one declares `overrides` of the other; key collisions in
   structured files likewise. Instruction conflicts are checked at apply: Claudio runs `/doctor
   prompt-audit` (or a confined `claude -p` judge, already a decision-point pattern in Claudio) over
   the result and shows contradictions before merging.
9. **The registry is git, not a hosted hub.** A registry is a git repo with an `index.json` listing
   harnesses (id, repo, path, tags, stacks, maintainers, latest SHA, review status); the public one is
   a GitHub repo, a team's private one is any repo Claudio can clone with the person's own git
   credentials (same model as Claude Code's private marketplaces, no login of Claudio's own). Multiple
   registries, namespaced (`@public/react`, `@acme/nestjs`), shadcn-style. Continue Hub's shutdown and
   the MCP registry's preview status argue against a hosted source of truth.
10. **Trust in tiers.** Text-only harnesses (instructions, rules, skills without scripts) are low tier.
    Anything that executes — hooks, MCP servers, `package.json` scripts, CI workflows, `bin/`,
    `.claude/settings.json` permission keys — is high tier: each item shown with its content and
    consented one by one at apply and again on every update whose manifest changes. Never write
    `enableAllProjectMcpServers`, permission-mode, `ANTHROPIC_BASE_URL`-style env or `bypass` keys. The
    public registry has a reviewed tier (maintainers, CI that lints, scans and builds every harness on
    a sample repo) separate from a discovery-only tier, a 7-day delay before a new version is offered,
    namespace verification by GitHub org, and a revocation list Claudio checks.
11. **Gates are part of the harness, and Claudio uses them.** A harness declares its checks (`lint`,
    `typecheck`, `test`, `build` commands per package) in the manifest and the hooks that enforce them
    (`PostToolUse` format, `Stop` typecheck that exits 2). Claudio maps them onto its existing
    verification (orchestration verify, review gate, Sluice-style local gates where present), so
    "highest quality" is enforced deterministically, not only described in prose.
12. **Measure before promoting.** A harness ships eval cases; Claudio runs them with its instruction
    evals and/or `claude plugin eval` (baseline arm) on a sample repo per stack, and shows success,
    cost and steps against no harness, plus `claude plugin details` token cost. Promotion to the
    reviewed tier and "recommended" badges depend on that, not on stars.
13. **What Claudio adds on top of the vendor:** stack and workspace detection; the parameters wizard;
    file and repo state the plugin system cannot carry; the lockfile, 3-way updates and clean removal;
    diff review in its own UI; per-item consent for executables (since `-p` runs trust the folder);
    plugin installs reconciled across accounts (already built); update notifications as PRs; evals and
    lessons feeding back into a team's private harness (a lesson approved in a project can be proposed
    upstream as a diff to the team's harness repo).
14. **Relationship to existing project templates:** keep the five templates as Claudio configuration
    (modules, team, board) and let a template *suggest* harnesses; a harness never edits Claudio's
    project settings, and a project template never writes files.

### Top risks

1. **Executable content in a headless CLI.** `-p` runs treat the folder as trusted, so a harness hook
   or MCP server runs in every Claudio chat with no CLI prompt. Claudio's consent and review are the
   only gate (TrustFall, CVE-2025-59536, CVE-2026-33068 history).
2. **Supply-chain compromise of the public registry or a harness repo** (account takeover, repo-jacking,
   rug pull after approval). Mitigated by SHA pinning, delay windows, manifest diffs, revocation; not
   eliminated.
3. **Invisible or subtle prompt injection in instruction text** that passes human review and scanners
   (Rules File Backdoor, CSA bypass report).
4. **Merge correctness:** silent loss of local edits on update (Copier #2954 class of bug), especially
   in structured files and marker sections.
5. **Quality may not improve, and can get worse:** the best controlled evidence shows small or no gains
   from context files and real cost increases; a bloated or auto-generated harness hurts. Without evals
   the library becomes another awesome-list.
6. **Staleness:** stack harnesses age with frameworks (the `getServerSideProps` problem); a registry
   with no maintenance signal fills with dead entries.
7. **Vendor surface churn:** plugin manifest keys, AGENTS.md handling and `.claude/rules` semantics
   changed many times in 2026 (commands → skills, AGENTS.md in 2.1.277, `engines`, skills-dir
   plugins). Harnesses need `engines` constraints and Claudio a canary like the one it already runs for
   account config.
8. **Scope creep into a package manager:** composition, dependencies and per-key merging are a large
   surface; a smaller first version (single harness per target, text + configs + plugin reference) may
   deliver most of the value.

### Open questions for the owner

1. Scope of v1: only Claude Code files (CLAUDE.md, `.claude/`), or also generate AGENTS.md and other
   tools' files (Copilot, Cursor) from the same source, ruler/rulesync style?
2. Behaviour as plugins installed from a marketplace (per-clone install, auto-update off) or vendored
   into the repo as `@skills-dir` plugins (works without Claudio, but updates only through Claudio)?
   Or both, chosen per harness?
3. Who runs the public registry: a GitHub repo under your account or an org, with which review policy
   (you alone, maintainers, CI-only for the discovery tier)?
4. Is a hosted index acceptable at all, or strictly git (Claudio clones the index)? Does the mesh's
   project sharing carry team-private harnesses between devices?
5. Starter templates: should a harness also *create* new projects (TanStack Start, NestJS from zero),
   or only set up existing repos? Creating means running stack CLIs (`create-*`), which executes code.
6. Updates: delivered as a PR on the code host automatically (Renovate-style), or only offered in
   Claudio when the person opens the project?
7. Should a harness be allowed to touch CI workflows and `package.json` dependencies at all in v1,
   given they are the highest-risk files?
8. Evaluation: is a passing eval on a sample repo a hard requirement to enter the reviewed tier, and
   who pays the tokens for running it?
9. Lessons upstream: may an approved lesson in one project be proposed as a change to the team's
   private harness repo (a PR), or do harnesses stay hand-curated?
10. Does "templated" allow conditionals (Copier-style Jinja), or only placeholder substitution, to
    keep harnesses pure data?
11. Is the one rule satisfied by Claudio writing `.claude/` files and running `claude plugin`
    commands, or do you want every plugin step to go through the CLI even when vendoring a
    `@skills-dir` plugin?

---

## Sources not independently re-checked

Marked [R] above: Cursor's acquisition and rename to "Grok Build" and Continue's shutdown (from
thenewstack.io / the-decoder.com as reported by a research agent); the trojanized Claude Code extension
in Cursor's marketplace (Field Effect); Mini Shai-Hulud passing Trusted Publishing; community
marketplace repo-jacking (Jun 2026); the secrss.com skill counts; the older npm incidents (from memory).
Everything about Claude Code itself was read in the official docs on 2026-12-22 and spot-checked against
the local CLI 2.1.353 and the downloaded changelog.
