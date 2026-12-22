import { describe, expect, it } from 'vitest';
import type { HarnessManifest } from '../format/types.js';
import type { Claim } from '../modes/claims.js';
import type { Resolution } from '../modes/run.js';
import { collide, holdsOf, resolutionsFor } from './claims.js';
import { checkConflicts, compositionOrder } from './compose.js';
import { claimItems, withConsent } from './items.js';
import { latestVersion, maxSatisfying, satisfies } from './semver.js';

const manifest = (
  id: string,
  extra: Partial<HarnessManifest> = {},
): { manifest: HarnessManifest } => ({
  manifest: {
    schema: 1,
    id,
    version: '1.0.0',
    summary: id,
    stacks: [],
    engines: { harnessed: '*' },
    scope: 'root',
    ...extra,
  },
});

describe('semver ranges', () => {
  it.each([
    ['1.2.3', '1.2.3', true],
    ['1.2.4', '^1.2.3', true],
    ['2.0.0', '^1.2.3', false],
    ['0.2.5', '^0.2.3', true],
    ['0.3.0', '^0.2.3', false],
    ['1.2.9', '~1.2.3', true],
    ['1.3.0', '~1.2.3', false],
    ['1.5.0', '>=1.2.0 <2.0.0', true],
    ['2.0.0', '>=1.2.0 <2.0.0', false],
    ['1.9.0', '1.x', true],
    ['3.1.0', '1.x || >=3.0.0', true],
    ['1.4.0', '1.2.0 - 1.4', true],
    ['1.5.0', '1.2.0 - 1.4', false],
    ['2.0.0-beta.1', '^1.0.0', false],
    ['2.0.0-beta.2', '>=2.0.0-beta.1', true],
    ['1.0.0', '*', true],
  ])('%s satisfies %s: %s', (version, range, expected) => {
    expect(satisfies(version, range)).toBe(expected);
  });

  it('picks the highest version in a range, and the latest stable one', () => {
    expect(maxSatisfying(['1.0.0', '1.4.2', '2.0.0', '1.10.0'], '^1.0.0')).toBe('1.10.0');
    expect(latestVersion(['1.0.0', '2.0.0-rc.1', '1.1.0'])).toBe('1.1.0');
    expect(latestVersion(['2.0.0-rc.1', '2.0.0-rc.2'])).toBe('2.0.0-rc.2');
    expect(satisfies('nope', '*')).toBeUndefined();
  });
});

describe('composition order', () => {
  it('puts what a harness requires and comes after first, ties by id', () => {
    const order = compositionOrder([
      manifest('public/c', { after: ['public/a'] }),
      manifest('public/b'),
      manifest('public/a', { requires: [{ id: 'public/b', range: '*' }] }),
      manifest('public/d', { after: ['public/zz'] }),
    ]).map((m) => m.manifest.id);
    expect(order).toEqual(['public/b', 'public/a', 'public/c', 'public/d']);
  });

  it('names the cycle', () => {
    expect(() =>
      compositionOrder([
        manifest('public/a', { after: ['public/c'] }),
        manifest('public/b', { after: ['public/a'] }),
        manifest('public/c', { requires: [{ id: 'public/b', range: '*' }] }),
        manifest('public/x'),
      ]),
    ).toThrow(/cycle: (public\/[abc] → ){3}public\/[abc]\./);
  });

  it('refuses a conflicting pair from either side, and an applied one', () => {
    expect(() =>
      checkConflicts([
        manifest('public/a', { conflicts: ['public/b'] }).manifest,
        manifest('public/b').manifest,
      ]),
    ).toThrow('public/a conflicts with public/b');
    expect(() =>
      checkConflicts([manifest('public/a', { conflicts: ['public/b'] }).manifest], ['public/b']),
    ).toThrow('which is applied here');
    expect(() =>
      checkConflicts([manifest('public/a', { conflicts: ['public/z'] }).manifest]),
    ).not.toThrow();
  });
});

describe('claims', () => {
  const bytes = (text: string) => new TextEncoder().encode(text);
  const owned = (path: string): Claim => ({
    mode: 'owned',
    path,
    content: bytes('x'),
    executable: false,
  });
  const key = (file: string, pointer: string, value: unknown = 1): Claim => ({
    mode: 'keys',
    file,
    pointer,
    value,
  });
  const section = (file: string, id: string): Claim => ({
    mode: 'section',
    file,
    id,
    content: 'x',
  });

  it('collide on one file, on overlapping keys, never between sections', () => {
    const [a] = holdsOf(owned('x.md'));
    const [b] = holdsOf(section('x.md', 'public/b#s'));
    const [c] = holdsOf(section('x.md', 'public/c#s'));
    const [k1] = holdsOf(key('package.json', '/scripts'));
    const [k2] = holdsOf(key('package.json', '/scripts/lint'));
    const [k3] = holdsOf(key('package.json', '/scripts-extra'));
    if (!a || !b || !c || !k1 || !k2 || !k3) throw new Error('no holds');
    expect(collide(a, b)).toBe(true);
    expect(collide(b, c)).toBe(false);
    expect(collide(k1, k2)).toBe(true);
    expect(collide(k1, k3)).toBe(false);
  });

  it('turn --resolve answers by path or by id into answers by claim id', () => {
    const used = new Set<string>();
    const claims = [
      owned('a.md'),
      key('package.json', '/scripts/lint'),
      section('AGENTS.md', 'public/x#n'),
    ];
    const out = resolutionsFor(
      claims,
      new Map<string, Resolution>([
        ['a.md', 'ours'],
        ['package.json#/scripts/lint', 'theirs'],
        ['AGENTS.md', { content: 'merged' }],
        ['nothing.md', 'ours'],
      ]),
      used,
    );
    expect([...out]).toEqual([
      ['a.md', 'ours'],
      ['package.json#/scripts/lint', 'theirs'],
      ['AGENTS.md#public/x#n', { content: 'merged' }],
    ]);
    expect(used.has('nothing.md')).toBe(false);
  });
});

describe('executable items', () => {
  const bytes = (text: string) => new TextEncoder().encode(text);

  it('finds one item per kind of section 6.2', () => {
    const items = claimItems('public/x', [
      {
        mode: 'owned',
        path: '.github/workflows/ci.yml',
        content: bytes('on: push\n'),
        executable: false,
      },
      {
        mode: 'owned',
        path: '.husky/pre-commit',
        content: bytes('pnpm lint\n'),
        executable: false,
      },
      { mode: 'owned', path: 'Makefile', content: bytes('all:\n'), executable: false },
      { mode: 'owned', path: 'tools/x', content: bytes('#!/bin/sh\n'), executable: false },
      { mode: 'owned', path: 'tools/y', content: bytes('y'), executable: true },
      { mode: 'seed', path: 'build.rs', content: bytes('fn main() {}\n'), executable: false },
      { mode: 'owned', path: 'docs/a.md', content: bytes('text\n'), executable: false },
      { mode: 'section', file: 'lefthook.yml', id: 'public/x#hooks', content: 'pre-commit: {}\n' },
      { mode: 'section', file: 'AGENTS.md', id: 'public/x#n', content: 'text\n' },
      { mode: 'keys', file: '.claude/settings.json', pointer: '/hooks/Stop', value: [] },
      {
        mode: 'keys',
        file: '.claude/settings.json',
        pointer: '/permissions',
        value: { allow: ['Bash(ls)'] },
      },
      {
        mode: 'keys',
        file: '.claude/settings.json',
        pointer: '/permissions/deny',
        value: ['Bash(rm *)'],
      },
      {
        mode: 'keys',
        file: 'apps/web/package.json',
        pointer: '/scripts/postinstall',
        value: 'node x',
      },
      { mode: 'keys', file: 'package.json', pointer: '/devDependencies/vitest', value: '3.2.1' },
      { mode: 'keys', file: 'Cargo.toml', pointer: '/dependencies/serde', value: '1.0.0' },
      { mode: 'keys', file: 'package.json', pointer: '/name', value: 'x' },
    ]);
    expect(items.map((item) => `${item.kind} ${item.id}`)).toEqual([
      'file file:.github/workflows/ci.yml',
      'file file:.husky/pre-commit',
      'file file:Makefile',
      'file file:tools/x',
      'file file:tools/y',
      'file file:build.rs',
      'section section:lefthook.yml#public/x#hooks',
      'settings key:.claude/settings.json#/hooks/Stop',
      'settings key:.claude/settings.json#/permissions',
      'package-script key:apps/web/package.json#/scripts/postinstall',
      'dependency key:package.json#/devDependencies/vitest',
      'dependency key:Cargo.toml#/dependencies/serde',
    ]);
  });

  it('asks again only for items whose hash changed', () => {
    const [item] = claimItems('public/x', [
      { mode: 'keys', file: 'package.json', pointer: '/scripts/lint', value: 'biome check .' },
    ]);
    if (item === undefined) throw new Error('no item');
    expect(withConsent([item], [{ id: item.id, hash: item.hash }])[0]?.needsConsent).toBe(false);
    expect(
      withConsent([item], [{ id: item.id, hash: `sha256:${'0'.repeat(64)}` }])[0]?.needsConsent,
    ).toBe(true);
    expect(withConsent([item])[0]?.needsConsent).toBe(true);
  });
});
