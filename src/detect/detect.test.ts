import { describe, expect, it } from 'vitest';
import type { Detector } from '../format/types.js';
import { memoryReader } from '../workspace/reader.js';
import { detectWorkspace } from '../workspace/workspace.js';
import {
  type DetectableHarness,
  detectedFacts,
  detectStacks,
  evaluateDetectors,
  findFiles,
} from './detect.js';
import { DETECTED_FACTS } from './facts.js';

const pkg = (name: string, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ name, ...extra });

const REACT_VITE: DetectableHarness = {
  id: 'public/react-vite',
  scope: 'both',
  detect: [
    { file: 'package.json' },
    { dependency: 'react' },
    { not: { dependency: '@tanstack/react-start' } },
    { not: { file: 'nest-cli.json' } },
  ],
  files: {
    package: [
      { path: 'biome.json', mode: 'extends', stub: 'biome.stub.json' },
      { path: 'AGENTS.md', mode: 'section', section: 'instructions' },
    ],
  },
  intent: { package: { instructions: ['intent/instructions/a.md'] } },
};

const MONOREPO_PNPM: DetectableHarness = {
  id: 'public/monorepo-pnpm',
  scope: 'root',
  detect: [{ workspace: 'pnpm' }],
  files: { root: [{ path: '.github/workflows/ci.yml', mode: 'owned' }] },
  intent: {
    root: { hooks: [{ event: 'before-stop', script: 'intent/hooks/x.sh', blocking: true }] },
  },
};

const MONOREPO = {
  'pnpm-workspace.yaml': 'packages:\n  - apps/*\n',
  'package.json': pkg('mono', { devDependencies: { '@biomejs/biome': '2.3.4' } }),
  'biome.json': '{}',
  'AGENTS.md': '# root\n',
  '.claude/settings.json': '{}',
  '.github/workflows/ci.yml': 'name: ci\n',
  'apps/web/package.json': pkg('web', { dependencies: { react: '^19.0.0', vite: '^6' } }),
  'apps/web/AGENTS.md': '# web\n',
  'apps/web/vite.config.ts': '',
  'apps/api/package.json': pkg('api', { dependencies: { '@nestjs/core': '^11' } }),
  'apps/api/nest-cli.json': '{}',
};

describe('evaluateDetectors', () => {
  const reader = memoryReader(MONOREPO);
  const workspace = detectWorkspace(reader);
  const at = (path: string) => {
    const target = workspace.targets.find((t) => t.path === path);
    if (!target) throw new Error(`no target ${path}`);
    return target;
  };
  const run = (path: string, detectors: Detector[]) =>
    evaluateDetectors(reader, workspace, at(path), detectors);

  it('looks for a file in the target, not in the root', () => {
    expect(run('apps/web', [{ file: 'vite.config.ts' }]).matched).toBe(true);
    expect(run('apps/api', [{ file: 'vite.config.ts' }]).matched).toBe(false);
    expect(run('apps/web', [{ file: 'biome.json' }]).matched).toBe(false);
    expect(run('.', [{ file: 'biome.json' }]).evidence[0]?.found).toEqual(['biome.json']);
  });

  it('finds files by glob, with paths relative to the repository', () => {
    const result = run('.', [{ file: '.github/workflows/*.yml' }]);
    expect(result.matched).toBe(true);
    expect(result.evidence[0]?.found).toEqual(['.github/workflows/ci.yml']);
    expect(findFiles(reader, 'apps/web', 'vite.config.*')).toEqual(['apps/web/vite.config.ts']);
    expect(findFiles(reader, '.', '../outside')).toEqual([]);
  });

  it('finds an npm dependency of any kind, with where it was declared', () => {
    const web = run('apps/web', [{ dependency: 'react' }]);
    expect(web.matched).toBe(true);
    expect(web.evidence[0]).toMatchObject({
      kind: 'dependency',
      holds: true,
      found: ['apps/web/package.json dependencies ^19.0.0'],
    });
    expect(run('.', [{ dependency: '@biomejs/biome' }]).evidence[0]?.found[0]).toContain(
      'devDependencies',
    );
    expect(run('apps/api', [{ dependency: 'react' }]).matched).toBe(false);
  });

  it('reads cargo and go dependencies when the ecosystem says so', () => {
    const r = memoryReader({
      'Cargo.toml': '[package]\nname = "x"\n[dependencies]\naxum = "0.8"\n',
      'go.mod': 'module example.com/x\nrequire github.com/gin-gonic/gin v1.10.0\n',
    });
    const ws = detectWorkspace(r);
    const root = ws.targets[0];
    if (!root) throw new Error('no root');
    const check = (d: Detector) => evaluateDetectors(r, ws, root, [d]).matched;
    expect(check({ dependency: 'axum', ecosystem: 'cargo' })).toBe(true);
    expect(check({ dependency: 'axum' })).toBe(false);
    expect(check({ dependency: 'github.com/gin-gonic/gin', ecosystem: 'go' })).toBe(true);
    expect(check({ dependency: 'github.com/gin-gonic/echo', ecosystem: 'go' })).toBe(false);
  });

  it('negates with not, and says what it found either way', () => {
    const api = run('apps/api', [{ not: { file: 'nest-cli.json' } }]);
    expect(api.matched).toBe(false);
    expect(api.evidence[0]).toMatchObject({
      negated: true,
      holds: false,
      found: ['apps/api/nest-cli.json'],
    });
    const web = run('apps/web', [{ not: { file: 'nest-cli.json' } }]);
    expect(web.matched).toBe(true);
    expect(web.evidence[0]?.text).toBe('no nest-cli.json');
    expect(run('apps/web', [{ not: { not: { file: 'vite.config.ts' } } }]).matched).toBe(true);
  });

  it('asks about the workspace of the repository', () => {
    expect(run('.', [{ workspace: 'pnpm' }]).evidence[0]?.found).toEqual(['pnpm-workspace.yaml']);
    expect(run('apps/web', [{ workspace: 'pnpm' }]).matched).toBe(true);
    expect(run('.', [{ workspace: 'cargo' }]).matched).toBe(false);
  });

  it('needs every fact, evaluates all of them, and matches nothing with no facts', () => {
    const result = run('apps/web', [{ file: 'package.json' }, { file: 'nest-cli.json' }]);
    expect(result.matched).toBe(false);
    expect(result.evidence.map((e) => e.holds)).toEqual([true, false]);
    expect(run('.', []).matched).toBe(false);
  });
});

describe('detectedFacts', () => {
  it('names the tools found in the target or in the root', () => {
    const reader = memoryReader(MONOREPO);
    const workspace = detectWorkspace(reader);
    const [root, api, web] = [
      workspace.targets[0],
      workspace.targets.find((t) => t.path === 'apps/api'),
      workspace.targets.find((t) => t.path === 'apps/web'),
    ];
    if (!root || !api || !web) throw new Error('targets');
    expect([...detectedFacts(reader, root)].sort()).toEqual([
      'agents-md',
      'biome',
      'claude-settings',
      'github-actions',
    ]);
    expect([...detectedFacts(reader, web)].sort()).toEqual([
      'agents-md',
      'biome',
      'claude-settings',
      'github-actions',
      'react',
      'vite',
    ]);
    expect(detectedFacts(reader, api).has('nestjs')).toBe(true);
    expect(detectedFacts(reader, api).has('react')).toBe(false);
  });

  it('knows each fact by files or dependencies', () => {
    for (const [name, fact] of Object.entries(DETECTED_FACTS)) {
      expect(
        (fact.files?.length ?? 0) + Object.keys(fact.dependencies ?? {}).length,
        name,
      ).toBeGreaterThan(0);
    }
  });

  it('finds config files in their variants', () => {
    const reader = memoryReader({
      'package.json': pkg('x'),
      'eslint.config.mjs': '',
      '.prettierrc.json': '{}',
      'vitest.config.ts': '',
      'tsconfig.json': '{}',
      '.husky/pre-commit': '',
      '.changeset/config.json': '{}',
    });
    const ws = detectWorkspace(reader);
    const root = ws.targets[0];
    if (!root) throw new Error('root');
    expect([...detectedFacts(reader, root)].sort()).toEqual([
      'changesets',
      'eslint',
      'husky',
      'prettier',
      'typescript',
      'vitest',
    ]);
  });
});

describe('detectStacks', () => {
  const reader = memoryReader(MONOREPO);
  const workspace = detectWorkspace(reader);
  const result = detectStacks(reader, workspace, [REACT_VITE, MONOREPO_PNPM]);
  const forTarget = (path: string) => result.find((r) => r.target.path === path);

  it('recommends a package harness for the packages that match and its evidence', () => {
    expect(forTarget('apps/web')?.recommendations.map((r) => r.harness)).toEqual([
      'public/react-vite',
    ]);
    expect(forTarget('apps/api')?.recommendations).toEqual([]);
    const evidence = forTarget('apps/web')?.recommendations[0]?.evidence ?? [];
    expect(evidence.map((e) => e.text)).toEqual([
      'package.json exists',
      expect.stringContaining('react is a npm dependency'),
      'no @tanstack/react-start',
      'no nest-cli.json',
    ]);
  });

  it('recommends a root harness for the root only', () => {
    expect(forTarget('.')?.recommendations.map((r) => [r.harness, r.parts])).toEqual([
      ['public/monorepo-pnpm', ['root']],
    ]);
  });

  it('applies a scope-both harness to both parts of a repository with no workspace', () => {
    const solo = memoryReader({ 'package.json': pkg('solo', { dependencies: { react: '19' } }) });
    const out = detectStacks(solo, detectWorkspace(solo), [REACT_VITE]);
    expect(out).toHaveLength(1);
    expect(out[0]?.recommendations[0]?.parts).toEqual(['root', 'package']);
  });

  it('notes what is already there that the harness would set up', () => {
    const existing = forTarget('apps/web')?.recommendations[0]?.existing;
    expect(existing).toEqual([
      { path: 'apps/web/AGENTS.md', part: 'package', reason: 'file', mode: 'section' },
    ]);
    const root = forTarget('.')?.recommendations[0]?.existing;
    expect(root).toEqual([
      { path: '.claude/settings.json', part: 'root', reason: 'settings' },
      { path: '.github/workflows/ci.yml', part: 'root', reason: 'file', mode: 'owned' },
    ]);
  });

  it("notes the adapters' well-known files for the harness's instructions", () => {
    const files = {
      'package.json': pkg('solo', { dependencies: { react: '19' } }),
      'AGENTS.md': 'x',
      'CLAUDE.md': 'y',
    };
    const r = memoryReader(files);
    const out = detectStacks(r, detectWorkspace(r), [{ ...REACT_VITE, files: {} }]);
    expect(out[0]?.recommendations[0]?.existing.map((e) => e.path)).toEqual([
      'AGENTS.md',
      'CLAUDE.md',
    ]);
  });

  it('lists the harnesses sorted and the tool facts of each target', () => {
    expect(forTarget('apps/web')?.facts).toContain('react');
    const both = detectStacks(reader, workspace, [MONOREPO_PNPM, { ...MONOREPO_PNPM, id: 'a/b' }]);
    expect(both[0]?.recommendations.map((r) => r.harness)).toEqual(['a/b', 'public/monorepo-pnpm']);
  });

  it('recommends nothing for a harness that declares no detection', () => {
    expect(
      detectStacks(reader, workspace, [{ id: 'x/y', scope: 'both' }]).flatMap(
        (t) => t.recommendations,
      ),
    ).toEqual([]);
  });
});
