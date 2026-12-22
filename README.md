# harnessed

Set up a repository for high-quality AI-assisted work.

A **harness** is a versioned package, per stack, that writes into a repository (or into one package of a
monorepo) what makes AI-assisted work there good: instructions (`AGENTS.md`), agents, skills and
commands, hooks, real quality checks, a starter, custom scripts and release setup. The result lives in
git, so the team and any tool see it.

`harnessed` is the engine that validates, applies, updates (with a three-way merge) and removes
harnesses. It is in early development: see [docs/plan.md](docs/plan.md) for the design.

## Development

Requires Node.js 22 or later and pnpm.

```sh
pnpm install
pnpm lint        # Biome
pnpm typecheck   # tsc, strict
pnpm test        # Vitest
pnpm build       # tsc to dist/
```

## Licence

Apache-2.0
