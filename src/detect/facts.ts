/**
 * The named facts a `{ "detected": "<name>" }` predicate can ask about (docs/plan.md, section 1.3).
 * The plan leaves the vocabulary open; this is it. A fact holds when any of its files exists or any
 * of its dependencies is declared, in the target or in the repository root (a linter configured once
 * at the root serves every package).
 */

import type { Ecosystem } from '../format/types.js';

export interface FactDefinition {
  /** Paths or globs, relative to the directory looked in. */
  files?: string[];
  /** Dependency names per ecosystem. */
  dependencies?: Partial<Record<Ecosystem, string[]>>;
}

const JS_CONFIG = ['js', 'mjs', 'cjs', 'ts', 'mts', 'cts'];
const withExtensions = (stem: string, extensions: string[]): string[] =>
  extensions.map((extension) => `${stem}.${extension}`);

export const DETECTED_FACTS: Readonly<Record<string, FactDefinition>> = {
  biome: { files: ['biome.json', 'biome.jsonc'], dependencies: { npm: ['@biomejs/biome'] } },
  eslint: {
    files: [
      ...withExtensions('eslint.config', JS_CONFIG),
      ...['', '.json', '.js', '.cjs', '.yml', '.yaml'].map((e) => `.eslintrc${e}`),
    ],
    dependencies: { npm: ['eslint'] },
  },
  prettier: {
    files: [
      ...['', '.json', '.yml', '.yaml', '.toml', ...JS_CONFIG.map((e) => `.${e}`)].map(
        (e) => `.prettierrc${e}`,
      ),
      ...withExtensions('prettier.config', JS_CONFIG),
    ],
    dependencies: { npm: ['prettier'] },
  },
  typescript: { files: ['tsconfig.json'], dependencies: { npm: ['typescript'] } },
  vitest: { files: withExtensions('vitest.config', JS_CONFIG), dependencies: { npm: ['vitest'] } },
  jest: {
    files: [...withExtensions('jest.config', JS_CONFIG), 'jest.config.json'],
    dependencies: { npm: ['jest'] },
  },
  react: { dependencies: { npm: ['react'] } },
  vite: { files: withExtensions('vite.config', JS_CONFIG), dependencies: { npm: ['vite'] } },
  nextjs: { files: withExtensions('next.config', JS_CONFIG), dependencies: { npm: ['next'] } },
  'tanstack-start': {
    dependencies: { npm: ['@tanstack/react-start', '@tanstack/solid-start', '@tanstack/start'] },
  },
  nestjs: { files: ['nest-cli.json'], dependencies: { npm: ['@nestjs/core'] } },
  tailwind: {
    files: withExtensions('tailwind.config', JS_CONFIG),
    dependencies: { npm: ['tailwindcss'] },
  },
  husky: { files: ['.husky'], dependencies: { npm: ['husky'] } },
  lefthook: { files: ['lefthook.yml', 'lefthook.yaml', '.lefthook.yml', '.lefthook.yaml'] },
  'pre-commit': { files: ['.pre-commit-config.yaml'] },
  'github-actions': { files: ['.github/workflows/*.yml', '.github/workflows/*.yaml'] },
  'agents-md': { files: ['AGENTS.md'] },
  'claude-md': { files: ['CLAUDE.md'] },
  'claude-settings': { files: ['.claude/settings.json'] },
  'release-please': { files: ['release-please-config.json', '.release-please-manifest.json'] },
  changesets: { files: ['.changeset/config.json'] },
  nx: { files: ['nx.json'] },
  turbo: { files: ['turbo.json'] },
  rustfmt: { files: ['rustfmt.toml', '.rustfmt.toml'] },
  clippy: { files: ['clippy.toml', '.clippy.toml'] },
  'golangci-lint': {
    files: ['.golangci.yml', '.golangci.yaml', '.golangci.toml', '.golangci.json'],
  },
};

export const DETECTED_FACT_NAMES: readonly string[] = Object.keys(DETECTED_FACTS);
