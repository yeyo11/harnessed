import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { git } from '../git/git.js';
import { cleanup, commitAll, isolateGit, temp } from '../ops/test-support/fixtures.js';
import {
  addLibrary,
  buildIndex,
  checkLibraryUrl,
  defaultPaths,
  inspectLibrary,
  type LibraryOptions,
  librariesProvider,
  normalizeUrl,
  openLibrary,
  readConfig,
  removeLibrary,
  sameLibrary,
  serializeIndex,
  writeConfig,
} from './index.js';
import { acme, emptyLibrary, release, twoVersions, writeIndex } from './test-support/library.js';

beforeAll(isolateGit);
afterAll(cleanup);

async function options(now: Date, extra: Partial<LibraryOptions> = {}): Promise<LibraryOptions> {
  return { cacheDir: await temp(), now: () => now, ...extra };
}

describe('library addresses', () => {
  it('accepts https, ssh, user@host:path, file and absolute paths', () => {
    for (const url of [
      'https://github.com/yeyo11/harnessed-library',
      'ssh://git@example.com/team/lib.git',
      'git@github.com:team/lib.git',
      'file:///srv/lib',
      '/srv/lib',
    ]) {
      expect(checkLibraryUrl(url)).toBe(url);
    }
  });

  it('refuses what would run a program, skip authentication or leak a credential', () => {
    const cases: [string, RegExp][] = [
      ['ext::sh -c "id"', /remote helpers/],
      ['--upload-pack=touch /tmp/x', /dash/],
      ['http://example.com/lib', /http:\/\/ is not accepted/],
      ['git://example.com/lib', /git:\/\/ is not accepted/],
      ['https://user:secret@example.com/lib', /contains a password/],
      ['lib/relative', /write a full path/],
      ['https://example.com/a lib', /spaces or control/],
      ['', /empty/],
    ];
    for (const [url, why] of cases) expect(() => checkLibraryUrl(url), url).toThrow(why);
  });

  it('tells the same library by scheme, host, trailing slash and .git', () => {
    expect(normalizeUrl('HTTPS://GitHub.com/yeyo11/x.git/')).toBe('https://github.com/yeyo11/x');
    expect(sameLibrary('git@GitHub.com:a/b.git', 'git@github.com:a/b')).toBe(true);
    expect(sameLibrary('https://github.com/a/b', 'https://github.com/a/c')).toBe(false);
  });
});

describe('library index', () => {
  it('is built from the tags, the commit times and CODEOWNERS', async () => {
    const { index } = await twoVersions();
    expect(index.library).toEqual({ name: 'Acme', namespace: 'acme' });
    const [harness] = index.harnesses;
    expect(harness?.id).toBe('acme/demo');
    expect(harness?.maintainers).toEqual(['@acme-team']);
    expect(harness?.versions.map((v) => [v.version, v.publishedAt])).toEqual([
      ['1.0.0', '2026-06-01T00:00:00Z'],
      ['1.1.0', '2026-06-13T00:00:00Z'],
    ]);
    expect(harness?.versions[0]?.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(harness?.versions[0]?.tree).toMatch(/^[0-9a-f]{40}$/);
  });

  it('is the same bytes when built again, and keeps the revocations it is given', async () => {
    const { library, index } = await twoVersions();
    const revoked = [{ id: 'acme/demo', versions: ['1.0.0'], reason: 'bad hook' }];
    const first = await buildIndex({ dir: library, namespace: 'acme', name: 'Acme', revoked });
    const second = await buildIndex({ dir: library, namespace: 'acme', name: 'Acme', revoked });
    expect(serializeIndex(first)).toBe(serializeIndex(second));
    expect(first.revoked).toEqual(revoked);
    expect(first.harnesses).toEqual(index.harnesses);
  });

  it('refuses a harness nobody maintains, a wrong namespace and a tag that lies', async () => {
    const orphan = await emptyLibrary();
    await rm(join(orphan, 'CODEOWNERS'));
    await commitAll(orphan, 'no owners');
    await release(orphan, acme('1.0.0'), '2026-06-01T00:00:00Z');
    await expect(buildIndex({ dir: orphan, namespace: 'acme', name: 'A' })).rejects.toThrow(
      /acme\/demo has no maintainer/,
    );
    await expect(
      buildIndex({ dir: orphan, namespace: 'acme', name: 'A', maintainers: ['@me'] }),
    ).resolves.toBeDefined();

    const { library } = await twoVersions();
    await expect(buildIndex({ dir: library, namespace: 'other', name: 'A' })).rejects.toThrow(
      /makes it "other\/demo"/,
    );
    await git(['tag', 'demo@9.9.9', 'HEAD~1'], { cwd: library });
    await expect(buildIndex({ dir: library, namespace: 'acme', name: 'A' })).rejects.toThrow(
      /tag demo@9\.9\.9 holds version/,
    );
  });

  it('refuses a directory that is not a repository with a commit', async () => {
    await expect(buildIndex({ dir: await temp(), namespace: 'acme', name: 'A' })).rejects.toThrow(
      /not a git repository with a commit/,
    );
  });
});

describe('a configured library', () => {
  it('offers a version only after the wait, counted from publishedAt', async () => {
    const { library, now } = await twoVersions();
    const settings = { url: library, namespace: 'acme' };
    const warnings: string[] = [];
    const provider = openLibrary(settings, await options(now, { warn: (t) => warnings.push(t) }));

    expect(await provider.versions('acme/demo')).toEqual(['1.0.0']);
    expect((await provider.resolve('acme/demo')).manifest.version).toBe('1.0.0');
    const infos = await provider.versionInfos('acme/demo');
    expect(infos.map((v) => [v.version, v.state])).toEqual([
      ['1.0.0', 'offered'],
      ['1.1.0', 'waiting'],
    ]);
    expect(infos[1]?.offeredAt).toBe('2026-06-20T00:00:00.000Z');
    expect(warnings).toEqual([]);

    // The same moment, seven days later.
    const later = openLibrary(settings, await options(new Date('2026-06-20T00:00:00Z')));
    expect(await later.versions('acme/demo')).toEqual(['1.0.0', '1.1.0']);
    expect((await later.resolve('acme/demo')).manifest.version).toBe('1.1.0');
  });

  it('takes a waiting version only when it is named, with a warning', async () => {
    const { library, now } = await twoVersions();
    const warnings: string[] = [];
    const provider = openLibrary(
      { url: library, namespace: 'acme' },
      await options(now, { warn: (t) => warnings.push(t) }),
    );
    const loaded = await provider.resolve('acme/demo', '1.1.0');
    expect(loaded.manifest.version).toBe('1.1.0');
    expect(loaded.pin.library).toBe(library);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('acme/demo 1.1.0 was published on 2026-06-13');
    expect(warnings[0]).toContain('after 7 days (from 2026-06-20)');
  });

  it('lets the person change the wait, down to nothing', async () => {
    const { library, now } = await twoVersions();
    const none = openLibrary({ url: library, namespace: 'acme', waitDays: 0 }, await options(now));
    expect(await none.versions('acme/demo')).toEqual(['1.0.0', '1.1.0']);
    const three = openLibrary({ url: library, namespace: 'acme', waitDays: 3 }, await options(now));
    expect(await three.versions('acme/demo')).toEqual(['1.0.0']);
    const long = openLibrary({ url: library, namespace: 'acme', waitDays: 30 }, await options(now));
    await expect(long.resolve('acme/demo')).rejects.toThrow(
      /no version that can be offered yet\. 1\.0\.0 is offered from 2026-07-01; name it as acme\/demo@1\.0\.0/,
    );
  });

  it('never offers a revoked version, even when it is named', async () => {
    const { library, now } = await twoVersions();
    const first = await buildIndex({ dir: library, namespace: 'acme', name: 'Acme' });
    const commit = first.harnesses[0]?.versions[0]?.commit ?? '';
    await writeIndex(library, {
      revoked: [
        {
          id: 'acme/demo',
          versions: ['1.1.0'],
          reason: 'ships a stealing hook',
          advisory: 'ACME-1',
        },
        { id: 'acme/demo', commits: [commit], reason: 'rebuilt from a bad commit' },
      ],
    });
    const provider = openLibrary(
      { url: library, namespace: 'acme', waitDays: 0 },
      await options(now),
    );
    expect(await provider.versions('acme/demo')).toEqual([]);
    await expect(provider.resolve('acme/demo')).rejects.toThrow(/Every version is revoked/);
    await expect(provider.resolve('acme/demo', '1.1.0')).rejects.toThrow(
      /acme\/demo 1\.1\.0 is revoked: ships a stealing hook \(ACME-1\)/,
    );
    await expect(provider.resolve('acme/demo', '1.0.0')).rejects.toThrow(
      /rebuilt from a bad commit/,
    );
    expect((await provider.revocation('acme/demo', '1.1.0', 'f'.repeat(40)))?.advisory).toBe(
      'ACME-1',
    );
    expect((await provider.revocation('acme/demo', '0.0.1', commit))?.reason).toMatch(/bad commit/);
    expect(await provider.revocation('acme/demo', '0.0.1', 'e'.repeat(40))).toBeUndefined();
  });

  it('reads the version at the indexed commit and refuses an index that names another tree', async () => {
    const { library, now } = await twoVersions();
    await writeIndex(library, {
      edit(index) {
        const entry = index.harnesses[0]?.versions[0];
        if (entry !== undefined) entry.tree = 'a'.repeat(40);
      },
    });
    const provider = openLibrary({ url: library, namespace: 'acme' }, await options(now));
    await expect(provider.resolve('acme/demo', '1.0.0')).rejects.toThrow(
      /index of .* says acme\/demo 1\.0\.0 has the tree aaaaaaaaaaaa/,
    );
  });

  it('refuses a harness the index does not list, and an unknown version', async () => {
    const { library, now } = await twoVersions();
    const provider = openLibrary({ url: library, namespace: 'acme' }, await options(now));
    await expect(provider.resolve('acme/nothing')).rejects.toThrow(
      /has no harness "acme\/nothing"/,
    );
    await expect(provider.resolve('acme/demo', '7.0.0')).rejects.toThrow(
      /no version 7\.0\.0 of acme\/demo \(latest: 1\.1\.0\)/,
    );
  });

  it('refuses a library whose index says another namespace, and `public` from another address', async () => {
    const { library, now } = await twoVersions();
    const wrong = openLibrary({ url: library, namespace: 'other' }, await options(now));
    await expect(wrong.index()).rejects.toThrow(/configured with the namespace "other"/);

    const squatter = await emptyLibrary();
    await release(squatter, { ...acme('1.0.0'), id: 'public/demo' }, '2026-06-01T00:00:00Z');
    await writeIndex(squatter, { namespace: 'public' });
    await expect(inspectLibrary(squatter, await options(now))).rejects.toThrow(
      /claims the namespace "public"/,
    );
  });

  it('reads the index it was fetched with when it is offline, and says when there is none', async () => {
    const { library, now } = await twoVersions();
    const opts = await options(now);
    const settings = { url: library, namespace: 'acme' };
    await expect(openLibrary(settings, { ...opts, mode: 'cached' }).index()).rejects.toThrow(
      /not in the local cache yet/,
    );
    const online = openLibrary(settings, opts);
    const loaded = await online.resolve('acme/demo', '1.0.0');
    await rm(library, { recursive: true });

    const offline = openLibrary(settings, { ...opts, mode: 'cached' });
    expect(await offline.versions('acme/demo')).toEqual(['1.0.0']);
    expect((await offline.resolve('acme/demo')).pin).toEqual(loaded.pin);
    // The pinned base re-renders from the cache: a second update needs no network.
    expect((await offline.load(loaded.pin)).manifest.version).toBe('1.0.0');
    await expect(openLibrary(settings, { ...opts, mode: 'online' }).index()).rejects.toThrow(
      /Could not fetch the library/,
    );
  });

  it('sees a version published after the first fetch, and loads a pin the cache lacks', async () => {
    const { library, now } = await twoVersions();
    const opts = await options(now);
    const settings = { url: library, namespace: 'acme', waitDays: 0 };
    expect(await openLibrary(settings, opts).versions('acme/demo')).toEqual(['1.0.0', '1.1.0']);
    await release(
      library,
      acme('1.2.0', 'line 1\nline 2 from 1.2.0\nline 3\nline 4\nline 5\n'),
      '2026-06-14T00:00:00Z',
    );
    await writeIndex(library);
    expect(await openLibrary(settings, opts).versions('acme/demo')).toEqual([
      '1.0.0',
      '1.1.0',
      '1.2.0',
    ]);

    // A pin whose commit is not in an older cache is fetched for, when online.
    const fresh = await options(now);
    const pin = (await openLibrary(settings, opts).resolve('acme/demo', '1.2.0')).pin;
    const loaded = await openLibrary(settings, fresh).load(pin);
    expect(loaded.manifest.version).toBe('1.2.0');
    await expect(
      openLibrary(settings, { ...(await options(now)), mode: 'cached' }).load(pin),
    ).rejects.toThrow(/not in the local cache yet/);
  });

  it('refuses a pin whose tree is not the one in the lock', async () => {
    const { library, now } = await twoVersions();
    const provider = openLibrary({ url: library, namespace: 'acme' }, await options(now));
    const { pin } = await provider.resolve('acme/demo', '1.0.0');
    await expect(provider.load({ ...pin, tree: 'b'.repeat(40) })).rejects.toThrow(
      /is not the tree the lock pins/,
    );
  });
});

describe('several libraries', () => {
  it('sends a harness to the library of its namespace and a pin to the library it names', async () => {
    const one = await twoVersions();
    const other = await emptyLibrary();
    await release(other, { ...acme('2.0.0'), id: 'team/demo' }, '2026-05-01T00:00:00Z');
    await writeIndex(other, { namespace: 'team' });
    const provider = librariesProvider(
      [
        { url: one.library, namespace: 'acme' },
        { url: other, namespace: 'team' },
      ],
      await options(one.now),
    );
    const a = await provider.resolve('acme/demo');
    const b = await provider.resolve('team/demo');
    expect([a.manifest.version, b.manifest.version]).toEqual(['1.0.0', '2.0.0']);
    expect((await provider.load(b.pin)).manifest.id).toBe('team/demo');
    expect(await provider.revocation?.('team/demo', '2.0.0', b.pin.commit)).toBeUndefined();
    await expect(provider.resolve('nobody/demo')).rejects.toThrow(
      /No library with the namespace "nobody" is configured \(configured: acme, team\)/,
    );
    await expect(
      provider.load({ ...a.pin, library: 'https://example.com/elsewhere' }),
    ).rejects.toThrow(/not one of your configured libraries/);
  });

  it('refuses two libraries with one namespace, or one address twice', async () => {
    const one = await twoVersions();
    const other = await emptyLibrary();
    const opts = await options(one.now);
    expect(() =>
      librariesProvider(
        [
          { url: one.library, namespace: 'acme' },
          { url: other, namespace: 'acme' },
        ],
        opts,
      ),
    ).toThrow(/both use the namespace "acme"/);
    expect(() =>
      librariesProvider(
        [
          { url: one.library, namespace: 'acme' },
          { url: `${one.library}/`, namespace: 'two' },
        ],
        opts,
      ),
    ).toThrow(/configured twice/);
  });
});

describe('the list of libraries', () => {
  it('is read, written and checked', async () => {
    const dir = await temp();
    const file = join(dir, 'harnessed', 'libraries.json');
    expect(await readConfig(file)).toEqual({ version: 1, libraries: [] });

    let config = addLibrary(
      { version: 1, libraries: [] },
      { url: '/srv/acme', namespace: 'acme', waitDays: 0 },
    );
    config = addLibrary(config, { url: 'git@example.com:team/lib.git', namespace: 'team' });
    await writeConfig(file, config);
    expect(await readConfig(file)).toEqual(config);

    expect(() => addLibrary(config, { url: '/srv/acme/', namespace: 'again' })).toThrow(
      /already configured/,
    );
    expect(() => addLibrary(config, { url: '/srv/other', namespace: 'acme' })).toThrow(
      /both use the namespace/,
    );
    expect(() => addLibrary(config, { url: '/srv/other', namespace: 'public' })).toThrow(
      /belongs to https:\/\/github.com\/yeyo11\/harnessed-library/,
    );
    expect(() => addLibrary(config, { url: '/srv/other', namespace: 'x', waitDays: -1 })).toThrow(
      /whole number/,
    );
    expect(
      addLibrary(config, {
        url: 'https://github.com/yeyo11/harnessed-library.git',
        namespace: 'public',
      }).libraries,
    ).toHaveLength(3);
    expect(removeLibrary(config, 'acme').libraries.map((l) => l.namespace)).toEqual(['team']);
    expect(() => removeLibrary(config, 'zzz')).toThrow(/No configured library/);
  });

  it('refuses a file that was edited into something else', async () => {
    const file = join(await temp(), 'libraries.json');
    await writeFile(file, '{ nope');
    await expect(readConfig(file)).rejects.toThrow(/not valid JSON/);
    await writeFile(
      file,
      JSON.stringify({ version: 1, libraries: [{ url: 'ext::sh', namespace: 'x' }] }),
    );
    await expect(readConfig(file)).rejects.toThrow(/remote helpers/);
    await writeFile(
      file,
      JSON.stringify({ version: 1, libraries: [{ url: '/a', namespace: 'x', token: 't' }] }),
    );
    await expect(readConfig(file)).rejects.toThrow(/unknown field "token"/);
    await writeFile(file, JSON.stringify({ version: 2, libraries: [] }));
    await expect(readConfig(file)).rejects.toThrow(/expected "version": 1/);
  });

  it('lives in the user directories unless told otherwise', () => {
    expect(defaultPaths({ HOME: '/home/a' }, 'linux')).toEqual({
      configFile: '/home/a/.config/harnessed/libraries.json',
      cacheDir: '/home/a/.cache/harnessed',
    });
    expect(
      defaultPaths({ HOME: '/home/a', XDG_CONFIG_HOME: '/x', HARNESSED_CACHE_DIR: '/c' }, 'linux'),
    ).toEqual({ configFile: '/x/harnessed/libraries.json', cacheDir: '/c' });
  });
});

describe('fetching', () => {
  it('reports an address git cannot reach in plain English', async () => {
    const opts = await options(new Date());
    await expect(inspectLibrary(join(await temp(), 'missing'), opts)).rejects.toThrow(
      /Could not fetch the library .*your own git can reach it/s,
    );
  });

  it('reports a library with no index and one with a broken index', async () => {
    const bare = await emptyLibrary();
    const opts = await options(new Date());
    await expect(inspectLibrary(bare, opts)).rejects.toThrow(/has no index\.json/);
    await writeFile(join(bare, 'index.json'), '{"schema": 1}');
    await commitAll(bare, 'bad index');
    await expect(inspectLibrary(bare, opts)).rejects.toThrow(/index\.json of .* is not valid/);
  });
});
