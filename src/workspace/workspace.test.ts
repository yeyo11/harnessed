import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { expandBraces, expandGlob, matchGlob } from './glob.js';
import { readCargoToml, readGoMod } from './manifests.js';
import { cleanPath, fsReader, memoryReader, pathToRoot } from './reader.js';
import { scanToml, tomlString, tomlStrings } from './toml.js';
import { detectWorkspace } from './workspace.js';

const pkg = (name: string, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ name, ...extra });

function paths(workspace: ReturnType<typeof detectWorkspace>): string[] {
  return workspace.targets.map((t) => t.path);
}

describe('paths', () => {
  it('normalises and refuses to leave the repository', () => {
    expect(cleanPath('./apps//web/')).toBe('apps/web');
    expect(cleanPath('.')).toBe('.');
    expect(cleanPath('')).toBe('.');
    expect(cleanPath('../x')).toBeUndefined();
    expect(cleanPath('a/../b')).toBeUndefined();
    expect(cleanPath('/etc')).toBeUndefined();
    expect(cleanPath('C:/x')).toBeUndefined();
  });

  it('gives the way back to the root', () => {
    expect(pathToRoot('.')).toBe('.');
    expect(pathToRoot('apps/web')).toBe('../..');
  });
});

describe('glob', () => {
  it('expands braces, nested ones too, and leaves braces without a comma alone', () => {
    expect(expandBraces('{apps,packages}/*')).toEqual(['apps/*', 'packages/*']);
    expect(expandBraces('a/{b,c{d,e}}')).toEqual(['a/b', 'a/cd', 'a/ce']);
    expect(expandBraces('a/{b}')).toEqual(['a/{b}']);
  });

  it('matches whole paths', () => {
    expect(matchGlob('packages/*', 'packages/a')).toBe(true);
    expect(matchGlob('packages/*', 'packages/a/b')).toBe(false);
    expect(matchGlob('packages/**', 'packages/a/b')).toBe(true);
    expect(matchGlob('**/test', 'a/b/test')).toBe(true);
    expect(matchGlob('**/test', 'test')).toBe(true);
    expect(matchGlob('p/?', 'p/a')).toBe(true);
    expect(matchGlob('p/[ab]', 'p/b')).toBe(true);
    expect(matchGlob('p/[!ab]', 'p/b')).toBe(false);
    expect(matchGlob('p/a.*', 'p/a.ts')).toBe(true);
    expect(matchGlob('p/a.*', 'p/axts')).toBe(false);
  });

  const reader = memoryReader({
    'a/x/package.json': '{}',
    'a/y/package.json': '{}',
    'a/y/deep/package.json': '{}',
    'a/.hidden/package.json': '{}',
    'node_modules/m/package.json': '{}',
    'a/file.txt': 'x',
  });

  it('lists directories, skipping dot entries and node_modules for wildcards', () => {
    expect(expandGlob(reader, '.', 'a/*', 'dir')).toEqual(['a/x', 'a/y']);
    expect(expandGlob(reader, '.', '*/package.json', 'file')).toEqual([]);
    expect(expandGlob(reader, '.', '**/package.json', 'file')).toEqual([
      'a/x/package.json',
      'a/y/deep/package.json',
      'a/y/package.json',
    ]);
    expect(expandGlob(reader, '.', 'a/.hidden', 'dir')).toEqual(['a/.hidden']);
    expect(expandGlob(reader, '.', 'a/.*', 'dir')).toEqual(['a/.hidden']);
  });

  it('is relative to the base and filters by kind', () => {
    expect(expandGlob(reader, 'a', '*', 'file')).toEqual(['a/file.txt']);
    expect(expandGlob(reader, 'a/y', 'package.json')).toEqual(['a/y/package.json']);
  });
});

describe('toml reader', () => {
  it('reads tables, dotted keys, comments and multi-line arrays', () => {
    const scan = scanToml(
      [
        '# top',
        '[workspace]',
        'members = [',
        '  "crates/*", # all of them',
        "  'tools/cli',",
        ']',
        'exclude = ["crates/old"]',
        '"quoted key" = "v"',
        '[dependencies.serde]',
        'version = "1"',
        '[[bin]]',
        'name = "x"',
      ].join('\n'),
    );
    expect(scan.tables).toEqual([['workspace'], ['dependencies', 'serde'], ['bin']]);
    const members = scan.entries.find((e) => e.key[0] === 'members');
    expect(tomlStrings(members?.raw ?? '')).toEqual(['crates/*', 'tools/cli']);
    expect(tomlStrings('["a", {x = 1}]')).toBeUndefined();
    expect(tomlString('"a\\"b"')).toBe('a"b');
    expect(scan.entries.some((e) => e.key[0] === 'quoted key')).toBe(true);
  });

  it('does not mistake a # or a bracket inside a string', () => {
    const scan = scanToml('[package]\nname = "a#b]"\nversion = "1"\n');
    expect(scan.entries.map((e) => e.raw)).toEqual(['"a#b]"', '"1"']);
  });
});

describe('manifests', () => {
  it('reads Cargo dependencies of every kind and target', () => {
    const reader = memoryReader({
      'Cargo.toml': [
        '[package]',
        'name = "app"',
        '[dependencies]',
        'serde = "1"',
        'tokio = { version = "1", features = ["full"] }',
        'local.workspace = true',
        '[dev-dependencies]',
        'insta = "1"',
        "[target.'cfg(unix)'.dependencies]",
        'libc = "0.2"',
        '[build-dependencies.cc]',
        'version = "1"',
        '[workspace.dependencies]',
        'anyhow = "1"',
      ].join('\n'),
    });
    const cargo = readCargoToml(reader, '.');
    expect(cargo?.name).toBe('app');
    expect([...(cargo?.dependencies.keys() ?? [])].sort()).toEqual([
      'anyhow',
      'cc',
      'insta',
      'libc',
      'local',
      'serde',
      'tokio',
    ]);
    expect(cargo?.dependencies.get('serde')?.spec).toBe('"1"'.slice(1, -1));
    expect(cargo?.dependencies.get('insta')?.where).toBe('dev-dependencies');
  });

  it('reads go.mod in both require forms and marks indirect ones', () => {
    const reader = memoryReader({
      'go.mod': [
        'module github.com/acme/app',
        '',
        'go 1.23',
        'require github.com/a/one v1.0.0',
        'require (',
        '\tgithub.com/b/two v2.1.0',
        '\tgithub.com/c/three v0.3.0 // indirect',
        ')',
      ].join('\n'),
    });
    const mod = readGoMod(reader, '.');
    expect(mod?.name).toBe('github.com/acme/app');
    expect(mod?.dependencies.get('github.com/a/one')?.where).toBe('require');
    expect(mod?.dependencies.get('github.com/b/two')?.spec).toBe('v2.1.0');
    expect(mod?.dependencies.get('github.com/c/three')?.where).toBe('require (indirect)');
  });
});

describe('package manager', () => {
  it('reads the packageManager field first, then the lockfile', () => {
    expect(
      detectWorkspace(
        memoryReader({ 'package.json': pkg('x', { packageManager: 'yarn@4.1.0+sha224.abc' }) }),
      ).packageManager,
    ).toBe('yarn');
    expect(
      detectWorkspace(
        memoryReader({
          'package.json': pkg('x', { packageManager: 'bun@1.1.0' }),
          'pnpm-lock.yaml': '',
        }),
      ).packageManager,
    ).toBe('bun');
    for (const [lock, pm] of [
      ['pnpm-lock.yaml', 'pnpm'],
      ['package-lock.json', 'npm'],
      ['yarn.lock', 'yarn'],
      ['bun.lock', 'bun'],
    ] as const) {
      expect(
        detectWorkspace(memoryReader({ 'package.json': pkg('x'), [lock]: '' })).packageManager,
      ).toBe(pm);
    }
  });

  it('is unknown when nothing says', () => {
    expect(detectWorkspace(memoryReader({ 'package.json': pkg('x') })).packageManager).toBe(
      undefined,
    );
  });
});

describe('workspace members', () => {
  it('has one target, both root and package, when there is no workspace', () => {
    const ws = detectWorkspace(memoryReader({ 'package.json': pkg('solo') }));
    expect(ws.definitions).toEqual([]);
    expect(ws.targets).toEqual([
      { path: '.', name: 'solo', parts: ['root', 'package'], rootRel: '.', workspaces: [] },
    ]);
  });

  it('does not take a pnpm-workspace.yaml with settings only for a workspace', () => {
    const ws = detectWorkspace(
      memoryReader({ 'package.json': pkg('solo'), 'pnpm-workspace.yaml': 'saveExact: true\n' }),
    );
    expect(ws.definitions).toEqual([]);
    expect(ws.packageManager).toBe('pnpm');
  });

  it('pnpm: globs, nested globs and exclusions', () => {
    const ws = detectWorkspace(
      memoryReader({
        'pnpm-workspace.yaml': "packages:\n  - 'apps/*'\n  - \"libs/**\"\n  - '!libs/legacy'\n",
        'package.json': pkg('mono'),
        'apps/web/package.json': pkg('@acme/web'),
        'apps/docs/package.json': pkg('@acme/docs'),
        'apps/notes/readme.md': 'no manifest',
        'libs/a/package.json': pkg('@acme/a'),
        'libs/a/inner/package.json': pkg('@acme/inner'),
        'libs/legacy/package.json': pkg('@acme/legacy'),
        'node_modules/x/package.json': pkg('x'),
      }),
    );
    expect(ws.packageManager).toBe('pnpm');
    expect(paths(ws)).toEqual(['.', 'apps/docs', 'apps/web', 'libs/a', 'libs/a/inner']);
    const web = ws.targets.find((t) => t.path === 'apps/web');
    expect(web).toEqual({
      path: 'apps/web',
      name: '@acme/web',
      parts: ['package'],
      rootRel: '../..',
      workspaces: ['pnpm'],
    });
    expect(ws.targets[0]?.parts).toEqual(['root']);
    expect(ws.targets[0]?.name).toBe('mono');
  });

  it('npm: the workspaces array, with a leading ./ and a trailing slash', () => {
    const ws = detectWorkspace(
      memoryReader({
        'package.json': pkg('mono', { workspaces: ['./packages/*', 'tools/cli/'] }),
        'package-lock.json': '{}',
        'packages/a/package.json': pkg('a'),
        'packages/b/package.json': pkg('b'),
        'tools/cli/package.json': pkg('cli'),
      }),
    );
    expect(ws.definitions.map((d) => d.kind)).toEqual(['npm']);
    expect(paths(ws)).toEqual(['.', 'packages/a', 'packages/b', 'tools/cli']);
  });

  it('bun: the workspaces array', () => {
    const ws = detectWorkspace(
      memoryReader({
        'package.json': pkg('mono', { workspaces: ['packages/*'] }),
        'bun.lock': '',
        'packages/a/package.json': pkg('a'),
      }),
    );
    expect(ws.definitions.map((d) => d.kind)).toEqual(['bun']);
    expect(paths(ws)).toEqual(['.', 'packages/a']);
  });

  it('yarn: the array form and the { packages } form', () => {
    const files = {
      'yarn.lock': '',
      'packages/a/package.json': pkg('a'),
      'packages/b/package.json': pkg('b'),
    };
    for (const workspaces of [['packages/*'], { packages: ['packages/*'], nohoist: ['**/x'] }]) {
      const ws = detectWorkspace(
        memoryReader({ ...files, 'package.json': pkg('mono', { workspaces }) }),
      );
      expect(ws.definitions.map((d) => d.kind)).toEqual(['yarn']);
      expect(paths(ws)).toEqual(['.', 'packages/a', 'packages/b']);
    }
  });

  it('ignores package.json workspaces for pnpm, which reads only its own file', () => {
    const ws = detectWorkspace(
      memoryReader({
        'package.json': pkg('mono', { workspaces: ['packages/*'], packageManager: 'pnpm@9.0.0' }),
        'packages/a/package.json': pkg('a'),
      }),
    );
    expect(ws.definitions).toEqual([]);
  });

  it('falls back to a name from the directory when the manifest has none', () => {
    const ws = detectWorkspace(
      memoryReader({
        'pnpm-workspace.yaml': 'packages: [apps/*]\n',
        'apps/anon/package.json': '{}',
      }),
    );
    expect(ws.targets[1]?.name).toBe('anon');
  });

  it('Cargo: members, globs and exclude (a path prefix), virtual manifest', () => {
    const ws = detectWorkspace(
      memoryReader({
        'Cargo.toml': [
          '[workspace]',
          'resolver = "2"',
          'members = ["crates/*", "tools/xtask"]',
          'exclude = ["crates/old"]',
        ].join('\n'),
        'crates/core/Cargo.toml': '[package]\nname = "app-core"\n',
        'crates/cli/Cargo.toml': '[package]\nname = "app-cli"\n',
        'crates/old/Cargo.toml': '[package]\nname = "old"\n',
        'crates/old/inner/Cargo.toml': '[package]\nname = "inner"\n',
        'crates/notes/README.md': 'not a crate',
        'tools/xtask/Cargo.toml': '[package]\nname = "xtask"\n',
      }),
    );
    expect(ws.packageManager).toBeUndefined();
    expect(ws.definitions.map((d) => d.kind)).toEqual(['cargo']);
    expect(ws.targets.map((t) => [t.path, t.name])).toEqual([
      ['.', 'root'],
      ['crates/cli', 'app-cli'],
      ['crates/core', 'app-core'],
      ['tools/xtask', 'xtask'],
    ]);
  });

  it('Cargo: a root package that is also a workspace keeps its name', () => {
    const ws = detectWorkspace(
      memoryReader({
        'Cargo.toml': '[package]\nname = "rootpkg"\n[workspace]\nmembers = ["m"]\n',
        'm/Cargo.toml': '[package]\nname = "m"\n',
      }),
    );
    expect(ws.targets.map((t) => t.name)).toEqual(['rootpkg', 'm']);
  });

  it('go.work: use directives in both forms and comments, with use . as the root', () => {
    const ws = detectWorkspace(
      memoryReader({
        'go.work': [
          'go 1.23',
          'use ./svc/api',
          'use (',
          '\t. // the root module',
          '\t./svc/worker',
          '\t"./libs/shared" // quoted',
          ')',
        ].join('\n'),
        'go.mod': 'module example.com/mono\n',
        'svc/api/go.mod': 'module example.com/mono/svc/api\n',
        'svc/worker/go.mod': 'module example.com/mono/svc/worker\n',
        'libs/shared/go.mod': 'module example.com/mono/libs/shared\n',
      }),
    );
    expect(ws.definitions.map((d) => d.kind)).toEqual(['go']);
    expect(ws.targets.map((t) => [t.path, t.name])).toEqual([
      ['.', 'example.com/mono'],
      ['libs/shared', 'shared'],
      ['svc/api', 'api'],
      ['svc/worker', 'worker'],
    ]);
    expect(ws.targets[0]).toMatchObject({ parts: ['root', 'package'], workspaces: ['go'] });
    expect(ws.targets[1]?.parts).toEqual(['package']);
  });

  it('lists a directory once when two ecosystems claim it', () => {
    const ws = detectWorkspace(
      memoryReader({
        'pnpm-workspace.yaml': 'packages: [apps/*]\n',
        'Cargo.toml': '[workspace]\nmembers = ["apps/*"]\n',
        'apps/desk/package.json': pkg('desk'),
        'apps/desk/Cargo.toml': '[package]\nname = "desk-rs"\n',
      }),
    );
    expect(paths(ws)).toEqual(['.', 'apps/desk']);
    expect(ws.targets[1]?.workspaces).toEqual(['pnpm', 'cargo']);
    expect(ws.targets[1]?.name).toBe('desk');
  });

  it('survives broken manifests', () => {
    const ws = detectWorkspace(
      memoryReader({ 'package.json': '{ not json', 'pnpm-workspace.yaml': ': : :\n  - [' }),
    );
    expect(ws.definitions).toEqual([]);
    expect(paths(ws)).toEqual(['.']);
  });
});

describe('a workspace that lists "."', () => {
  const both = ['root', 'package'];

  it('pnpm: a workspace whose only member is . is one package, root and package part both', () => {
    // What TanStack Start creates: without the package part the harness's scripts never land.
    const ws = detectWorkspace(
      memoryReader({
        'pnpm-workspace.yaml': "packages:\n  - '.'\n",
        'package.json': pkg('my-app'),
      }),
    );
    expect(ws.definitions).toEqual([
      {
        kind: 'pnpm',
        file: 'pnpm-workspace.yaml',
        patterns: ['.'],
        members: [{ path: '.', name: 'my-app' }],
      },
    ]);
    expect(ws.targets).toEqual([
      { path: '.', name: 'my-app', parts: both, rootRel: '.', workspaces: ['pnpm'] },
    ]);
  });

  it('pnpm: . among other members is the root and a member, listed once', () => {
    const ws = detectWorkspace(
      memoryReader({
        'pnpm-workspace.yaml': "packages:\n  - '.'\n  - 'apps/*'\n",
        'package.json': pkg('mono'),
        'apps/web/package.json': pkg('@acme/web'),
      }),
    );
    expect(ws.definitions[0]?.members.map((m) => m.path)).toEqual(['.', 'apps/web']);
    expect(paths(ws)).toEqual(['.', 'apps/web']);
    expect(ws.targets[0]).toMatchObject({ parts: both, workspaces: ['pnpm'] });
    expect(ws.targets[1]).toMatchObject({ parts: ['package'], workspaces: ['pnpm'] });
  });

  it('pnpm: ./, ./. and a brace list reach the root too', () => {
    for (const entry of ['./', './.', '{.,apps/*}']) {
      const ws = detectWorkspace(
        memoryReader({
          'pnpm-workspace.yaml': `packages: ['${entry}']\n`,
          'package.json': pkg('mono'),
        }),
      );
      expect(ws.targets[0]?.parts, entry).toEqual(both);
    }
  });

  it('pnpm: . with no package.json is not a member, and !. takes it out', () => {
    const noManifest = detectWorkspace(
      memoryReader({
        'pnpm-workspace.yaml': "packages: ['.', 'apps/*']\n",
        'apps/web/package.json': pkg('web'),
      }),
    );
    expect(noManifest.targets[0]?.parts).toEqual(['root']);
    expect(paths(noManifest)).toEqual(['.', 'apps/web']);

    const excluded = detectWorkspace(
      memoryReader({
        'pnpm-workspace.yaml': "packages: ['.', 'apps/*', '!.']\n",
        'package.json': pkg('mono'),
        'apps/web/package.json': pkg('web'),
      }),
    );
    expect(excluded.targets[0]).toMatchObject({ parts: ['root'], workspaces: [] });
  });

  it.each([
    ['npm', 'package-lock.json'],
    ['yarn', 'yarn.lock'],
    ['bun', 'bun.lock'],
  ] as const)('%s: workspaces that lists only . is one package', (kind, lockfile) => {
    const ws = detectWorkspace(
      memoryReader({ 'package.json': pkg('app', { workspaces: ['.'] }), [lockfile]: '' }),
    );
    expect(ws.definitions.map((d) => [d.kind, d.members.map((m) => m.path)])).toEqual([
      [kind, ['.']],
    ]);
    expect(ws.targets).toEqual([
      { path: '.', name: 'app', parts: both, rootRel: '.', workspaces: [kind] },
    ]);
  });

  it('yarn: the { packages } form may list . among others', () => {
    const ws = detectWorkspace(
      memoryReader({
        'package.json': pkg('mono', { workspaces: { packages: ['.', 'packages/*'] } }),
        'yarn.lock': '',
        'packages/a/package.json': pkg('a'),
      }),
    );
    expect(paths(ws)).toEqual(['.', 'packages/a']);
    expect(ws.targets[0]).toMatchObject({ parts: both, workspaces: ['yarn'] });
    expect(ws.targets[1]?.parts).toEqual(['package']);
  });

  it('Cargo: members = ["."] is one package, and . among others is root and member', () => {
    const only = detectWorkspace(
      memoryReader({
        'Cargo.toml': '[package]\nname = "tool"\n[workspace]\nmembers = ["."]\n',
      }),
    );
    expect(only.targets).toEqual([
      { path: '.', name: 'tool', parts: both, rootRel: '.', workspaces: ['cargo'] },
    ]);

    const among = detectWorkspace(
      memoryReader({
        'Cargo.toml':
          '[package]\nname = "tool"\n[workspace]\nmembers = [".", "crates/*"]\nexclude = ["crates/old"]\n',
        'crates/a/Cargo.toml': '[package]\nname = "a"\n',
        'crates/old/Cargo.toml': '[package]\nname = "old"\n',
      }),
    );
    expect(among.targets.map((t) => [t.path, t.parts])).toEqual([
      ['.', both],
      ['crates/a', ['package']],
    ]);
  });

  it('Cargo: a virtual manifest has no package, so . is not a member', () => {
    const ws = detectWorkspace(
      memoryReader({
        'Cargo.toml': '[workspace]\nmembers = [".", "crates/*"]\n',
        'crates/a/Cargo.toml': '[package]\nname = "a"\n',
      }),
    );
    expect(ws.targets[0]?.parts).toEqual(['root']);
    expect(paths(ws)).toEqual(['.', 'crates/a']);
  });

  it('go.work: use . alone is one module, root and package part both', () => {
    const ws = detectWorkspace(
      memoryReader({ 'go.work': 'go 1.23\nuse .\n', 'go.mod': 'module example.com/app\n' }),
    );
    expect(ws.targets).toEqual([
      {
        path: '.',
        name: 'example.com/app',
        parts: both,
        rootRel: '.',
        workspaces: ['go'],
      },
    ]);
  });

  it('keeps each ecosystem apart: a . in one does not turn the others into members', () => {
    const ws = detectWorkspace(
      memoryReader({
        'pnpm-workspace.yaml': "packages: ['.']\n",
        'package.json': pkg('desk'),
        'Cargo.toml': '[package]\nname = "desk-rs"\n[workspace]\nmembers = ["crates/*"]\n',
        'crates/a/Cargo.toml': '[package]\nname = "a"\n',
      }),
    );
    expect(ws.targets[0]).toMatchObject({ parts: both, workspaces: ['pnpm'] });
    expect(ws.targets[1]).toMatchObject({ path: 'crates/a', workspaces: ['cargo'] });
  });
});

describe('reading from disk', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const tmp = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'harnessed-ws-'));
    dirs.push(dir);
    return dir;
  };

  it('finds the members of a real checkout', () => {
    const root = tmp();
    mkdirSync(join(root, 'packages/a'), { recursive: true });
    writeFileSync(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n');
    writeFileSync(join(root, 'package.json'), pkg('mono'));
    writeFileSync(join(root, 'packages/a/package.json'), pkg('a'));
    const ws = detectWorkspace(fsReader(root));
    expect(paths(ws)).toEqual(['.', 'packages/a']);
  });

  it('never follows a symbolic link out of the repository', () => {
    const root = tmp();
    const outside = tmp();
    writeFileSync(join(outside, 'package.json'), pkg('outsider'));
    mkdirSync(join(root, 'packages'));
    symlinkSync(outside, join(root, 'packages/escape'));
    writeFileSync(join(root, 'real.json'), '{}');
    symlinkSync(join(root, 'real.json'), join(root, 'package.json'));
    writeFileSync(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n');
    const reader = fsReader(root);
    expect(reader.kindOf('packages/escape')).toBe('symlink');
    expect(reader.readText('packages/escape/package.json')).toBeUndefined();
    expect(reader.readText('package.json')).toBeUndefined();
    expect(detectWorkspace(reader).definitions[0]?.members).toEqual([]);
    expect(reader.readText('../x')).toBeUndefined();
  });

  it('reads nothing that is binary', () => {
    const root = tmp();
    writeFileSync(join(root, 'blob'), Buffer.from([0x61, 0x00, 0x62]));
    expect(fsReader(root).readText('blob')).toBeUndefined();
  });
});
