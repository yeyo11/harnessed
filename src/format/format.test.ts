import { describe, expect, it } from 'vitest';
import { executableFileKind, pointerWithin } from './executables.js';
import { commentSyntaxFor, sectionMarkers, structuredFormatFor } from './markers.js';
import { neutralizePlaceholders, scanPlaceholders } from './placeholders.js';
import { checkIndexSchema, checkManifestSchema, checkPermissionsSchema } from './schemas.js';

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

describe('placeholders', () => {
  it('finds well-formed tokens and nothing without the h: prefix', () => {
    const text = `a {{h:pm.run}} b \${{ github.ref }} {{ jsx }} {{h:testRunner}}`;
    expect(scanPlaceholders(text)).toEqual([
      { name: 'pm.run', index: 2, length: 12, wellFormed: true },
      { name: 'testRunner', index: text.indexOf('{{h:testRunner'), length: 16, wellFormed: true },
    ]);
  });

  it('marks a token that does not close on its line, or holds a bad name, as malformed', () => {
    expect(scanPlaceholders('{{h:pm\n}}').map((t) => t.wellFormed)).toEqual([false]);
    expect(scanPlaceholders('{{h:a b}}').map((t) => t.wellFormed)).toEqual([false]);
    expect(scanPlaceholders('{{h:.x}}').map((t) => t.wellFormed)).toEqual([false]);
  });

  it('neutralizes tokens so templates parse', () => {
    expect(neutralizePlaceholders('run: {{h:pm}} install')).toBe('run: h-placeholder install');
  });
});

describe('section markers', () => {
  it('uses the comment syntax of the file', () => {
    const markdown = commentSyntaxFor('apps/web/AGENTS.md');
    expect(markdown.kind).toBe('comment');
    if (markdown.kind !== 'comment') return;
    expect(sectionMarkers('public/react-vite', 'instructions', markdown.style)).toEqual({
      begin: '<!-- harnessed:begin public/react-vite#instructions -->',
      end: '<!-- harnessed:end public/react-vite#instructions -->',
    });
    const gitignore = commentSyntaxFor('.gitignore');
    if (gitignore.kind !== 'comment') throw new Error('expected a comment syntax');
    expect(sectionMarkers('a/b', 'c', gitignore.style).begin).toBe('# harnessed:begin a/b#c');
    const ts = commentSyntaxFor('eslint.config.ts');
    if (ts.kind !== 'comment') throw new Error('expected a comment syntax');
    expect(sectionMarkers('a/b', 'c', ts.style).end).toBe('// harnessed:end a/b#c');
  });

  it('knows JSON has no comments and admits what it does not know', () => {
    expect(commentSyntaxFor('package.json')).toEqual({ kind: 'json' });
    expect(commentSyntaxFor('tsconfig.json')).toEqual({ kind: 'json' });
    expect(commentSyntaxFor('README')).toEqual({ kind: 'unknown' });
    expect(commentSyntaxFor('.vscode/settings.jsonc').kind).toBe('comment');
  });

  it('names the structured formats keys mode edits', () => {
    expect(structuredFormatFor('package.json')).toBe('json');
    expect(structuredFormatFor('.github/dependabot.yml')).toBe('yaml');
    expect(structuredFormatFor('Cargo.toml')).toBe('toml');
    expect(structuredFormatFor('AGENTS.md')).toBeUndefined();
  });
});

describe('executable files', () => {
  it.each([
    ['.github/workflows/ci.yml', 'ci-workflow'],
    ['.githooks/pre-commit', 'git-hook'],
    ['apps/web/.husky/pre-commit', 'git-hook'],
    ['lefthook.yml', 'git-hook'],
    ['.pre-commit-config.yaml', 'git-hook'],
    ['Makefile', 'build-script'],
    ['justfile', 'build-script'],
    ['crates/x/build.rs', 'build-script'],
  ])('classifies %s as %s', (path, kind) => {
    expect(executableFileKind(path, bytes('x'), false)).toBe(kind);
  });

  it('classifies by content and by bit', () => {
    expect(executableFileKind('tool', bytes('#!/bin/sh\n'), false)).toBe('shebang');
    expect(executableFileKind('tool', bytes('x'), true)).toBe('executable-bit');
    expect(executableFileKind('README.md', bytes('# x'), false)).toBeUndefined();
    expect(executableFileKind('.github/ISSUE_TEMPLATE.md', bytes('x'), false)).toBeUndefined();
  });

  it('compares pointers by segment', () => {
    expect(pointerWithin('/hooks/Stop/0', '/hooks')).toBe(true);
    expect(pointerWithin('/hooks', '/hooks')).toBe(true);
    expect(pointerWithin('/hooksX', '/hooks')).toBe(false);
    expect(pointerWithin('/anything', '')).toBe(true);
  });
});

describe('JSON Schemas', () => {
  const manifest = {
    schema: 1,
    id: 'acme/nestjs',
    version: '1.2.0-rc.1',
    summary: 'NestJS',
    stacks: ['nestjs'],
    engines: { harnessed: '^1.0.0', 'claude-code': '>=2.1.0' },
    scope: 'package',
    detect: [{ file: 'nest-cli.json' }, { not: { dependency: 'react' } }, { workspace: 'pnpm' }],
  };

  it('accepts a minimal manifest and refuses a bad id, version and scope', () => {
    expect(checkManifestSchema(manifest).ok).toBe(true);
    const bad = checkManifestSchema({ ...manifest, id: 'nestjs', version: '1.2', scope: 'all' });
    expect(bad.ok).toBe(false);
    if (bad.ok) return;
    expect(bad.problems.map((p) => p.pointer).sort()).toEqual(['/id', '/scope', '/version']);
  });

  it('refuses ranges in dependencies and a declared executable: false', () => {
    const ranged = checkManifestSchema({
      ...manifest,
      dependencies: { package: { npm: { dev: { vitest: '^3.2.1' } } } },
    });
    expect(ranged.ok).toBe(false);
    const loosened = checkManifestSchema({
      ...manifest,
      files: { package: [{ path: 'x.sh', mode: 'owned', executable: false }] },
    });
    expect(loosened.ok).toBe(false);
  });

  it('refuses a section name on a file that is not a section', () => {
    const result = checkManifestSchema({
      ...manifest,
      files: { package: [{ path: 'x.md', mode: 'owned', section: 'a' }] },
    });
    expect(result.ok).toBe(false);
  });

  it('refuses a create command given as a shell string', () => {
    const result = checkManifestSchema({
      ...manifest,
      create: { command: 'npm create vite@6.1.0', network: true, expects: ['package.json'] },
    });
    expect(result.ok).toBe(false);
  });

  it('accepts the permissions example of the plan', () => {
    const result = checkPermissionsSchema({
      hooks: [{ event: 'before-stop', script: 'intent/hooks/typecheck.sh', why: 'Block' }],
      scripts: [{ id: 'postapply-format', command: ['pnpm', 'exec', 'biome'], when: 'apply' }],
      create: { command: ['pnpm', 'create', '@tanstack/start@1.2.3'], network: true },
      dependencies: { npm: ['@biomejs/biome@2.3.4', 'vitest@3.2.1'] },
      ci: [
        {
          file: '.github/workflows/ci.yml',
          permissions: { contents: 'read' },
          secrets: [],
          actions: [`actions/checkout@${'a'.repeat(40)}`],
        },
      ],
      packageScripts: ['lint', 'typecheck', 'test'],
      settings: ['/hooks/Stop', '/permissions/deny'],
      network: ['registry.npmjs.org'],
    });
    expect(result.ok).toBe(true);
  });

  it('refuses a hook without why and a CI file outside .github/workflows', () => {
    expect(
      checkPermissionsSchema({ hooks: [{ event: 'before-stop', script: 'intent/hooks/x.sh' }] }).ok,
    ).toBe(false);
    expect(
      checkPermissionsSchema({
        ci: [{ file: 'ci.yml', permissions: {}, secrets: [], actions: [] }],
      }).ok,
    ).toBe(false);
  });

  it('checks the index shape', () => {
    const version = {
      version: '1.0.0',
      commit: 'a'.repeat(40),
      tree: 'b'.repeat(40),
      publishedAt: '2026-12-22T12:00:00Z',
      engines: { harnessed: '^1.0.0' },
      adapters: { 'agents-md': '1.0.0' },
    };
    const index = {
      schema: 1,
      library: { name: 'Public', namespace: 'public' },
      harnesses: [
        {
          id: 'public/go',
          path: 'harnesses/go',
          summary: 'Go',
          stacks: ['go'],
          detect: [{ file: 'go.mod' }],
          maintainers: ['yeyo11'],
          versions: [version],
        },
      ],
      revoked: [{ id: 'public/go', versions: ['0.9.0'], reason: 'Bad hook' }],
    };
    expect(checkIndexSchema(index).ok).toBe(true);
    const shortSha = structuredClone(index);
    (shortSha.harnesses[0]?.versions[0] ?? version).commit = 'abc123';
    expect(checkIndexSchema(shortSha).ok).toBe(false);
    expect(checkIndexSchema({ ...index, revoked: [{ id: 'public/go', reason: 'x' }] }).ok).toBe(
      false,
    );
  });
});
