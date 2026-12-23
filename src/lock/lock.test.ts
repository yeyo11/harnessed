import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { canonicalJson, hashValue, sha256, valuesEqual } from './hash.js';
import {
  addRootUser,
  deleteApplication,
  emptyLock,
  findApplication,
  LockError,
  parseLock,
  putApplication,
  readLock,
  removeRootUser,
  serializeLock,
} from './lock.js';
import type { LockApplication, Lockfile } from './types.js';

const SHA = 'a'.repeat(40);
const H = (text: string) => sha256(text);

function application(overrides: Partial<LockApplication> = {}): LockApplication {
  return {
    harness: 'public/react-vite',
    version: '1.2.0',
    part: 'package',
    target: 'apps/web',
    source: {
      library: 'https://github.com/yeyo11/harnessed-library',
      path: 'harnesses/react-vite',
      commit: SHA,
      tree: 'b'.repeat(40),
    },
    params: { testRunner: 'vitest', strict: true, port: 3000 },
    adapters: { 'claude-code': '1.0.0', 'agents-md': '1.0.0' },
    files: [
      { path: 'apps/web/z.sh', mode: 'owned', base: H('z'), executable: true },
      { path: 'apps/web/a.sh', mode: 'owned', base: H('a') },
    ],
    sections: [{ file: 'apps/web/AGENTS.md', id: 'public/react-vite#instructions', base: H('s') }],
    keys: [
      { file: 'apps/web/package.json', pointer: '/scripts/test', base: H('t') },
      {
        file: 'apps/web/package.json',
        pointer: '/scripts/lint',
        base: H('l'),
        created: '/scripts/lint',
      },
    ],
    seeds: [{ path: 'apps/web/src/App.test.tsx', written: H('seed') }],
    exec: [{ id: 'script:postapply-format', hash: H('exec') }],
    ...overrides,
  };
}

describe('the lockfile', () => {
  it('writes keys sorted at every level and arrays in a fixed order', () => {
    const lock: Lockfile = {
      ...emptyLock(1),
      applications: [application({ harness: 'public/z' }), application()],
      roots: [{ harness: 'public/react-vite', for: ['apps/web', 'apps/admin'] }],
    };
    const text = serializeLock(lock);
    const parsed = JSON.parse(text) as Lockfile;
    expect(Object.keys(parsed)).toEqual(['applications', 'lockVersion', 'renderer', 'roots']);
    expect(Object.keys(parsed.applications[0] ?? {})).toEqual(
      [...Object.keys(application())].sort(),
    );
    expect(parsed.applications.map((a) => a.harness)).toEqual(['public/react-vite', 'public/z']);
    expect(parsed.applications[0]?.files.map((f) => f.path)).toEqual([
      'apps/web/a.sh',
      'apps/web/z.sh',
    ]);
    expect(parsed.applications[0]?.keys.map((k) => k.pointer)).toEqual([
      '/scripts/lint',
      '/scripts/test',
    ]);
    expect(Object.keys(parsed.applications[0]?.adapters ?? {})).toEqual([
      'agents-md',
      'claude-code',
    ]);
    expect(parsed.roots).toEqual([
      { harness: 'public/react-vite', for: ['apps/admin', 'apps/web'] },
    ]);
    expect(text.endsWith('}\n')).toBe(true);
  });

  it('writes equal locks as equal bytes, whatever the order they were built in', () => {
    const a = putApplication(
      putApplication(emptyLock(1), application()),
      application({ target: 'apps/admin' }),
    );
    const b = putApplication(
      putApplication(emptyLock(1), application({ target: 'apps/admin' })),
      application(),
    );
    expect(serializeLock(a)).toBe(serializeLock(b));
    expect(serializeLock(parseLock(serializeLock(a)))).toBe(serializeLock(a));
  });

  it('leaves out empty dropped lists and roots nobody uses', () => {
    const lock = {
      ...emptyLock(1),
      applications: [application({ dropped: [] })],
      roots: [{ harness: 'x', for: [] }],
    };
    const text = serializeLock(lock);
    expect(text).not.toContain('dropped');
    expect(JSON.parse(text).roots).toEqual([]);
  });

  it('reads back what it writes', () => {
    const lock = putApplication(
      emptyLock(1),
      application({ dropped: [{ claim: 'apps/web/x', reason: 'overridden', by: 'acme/x' }] }),
    );
    expect(parseLock(serializeLock(lock)).applications[0]?.dropped).toEqual([
      { claim: 'apps/web/x', reason: 'overridden', by: 'acme/x' },
    ]);
  });

  it('keeps declined items sorted, with the hook a script was left out with', () => {
    const declined = [
      { id: 'settings-hook:.claude/settings.json#/hooks/Stop', hash: H('stop') },
      { id: 'file:.claude/hooks/x.sh', hash: H('x'), onlyFor: 'settings-hook:x#/hooks/Stop' },
    ];
    const text = serializeLock(putApplication(emptyLock(1), application({ declined })));
    expect(parseLock(text).applications[0]?.declined).toEqual([declined[1], declined[0]]);
    expect(
      serializeLock(putApplication(emptyLock(1), application({ declined: [] }))),
    ).not.toContain('declined');
    const unknown = text.replace('"onlyFor"', '"because"');
    expect(() => parseLock(unknown)).toThrow(LockError);
  });

  it('refuses a newer lockVersion without touching it', () => {
    expect(() => parseLock('{"lockVersion":2,"renderer":1,"applications":[],"roots":[]}')).toThrow(
      /lockVersion 2, newer than this engine reads \(1\); update harnessed/,
    );
  });

  it.each([
    ['not JSON', '{', /not valid JSON/],
    [
      'an unknown field',
      '{"lockVersion":1,"renderer":1,"applications":[],"roots":[],"x":1}',
      /unknown field "x"/,
    ],
    [
      'a missing field',
      '{"lockVersion":1,"renderer":1,"applications":[]}',
      /roots must be an array/,
    ],
  ])('refuses %s', (_, text, message) => {
    expect(() => parseLock(text)).toThrow(LockError);
    expect(() => parseLock(text)).toThrow(message);
  });

  it.each([
    [
      'a short hash',
      { files: [{ path: 'a', mode: 'owned', base: 'sha256:abc' }] },
      /files\[0\]\.base/,
    ],
    [
      'an abbreviated commit',
      { source: { ...application().source, commit: 'abc1234' } },
      /full 40-character/,
    ],
    [
      'a key owning the whole file',
      { keys: [{ file: 'a.json', pointer: '', base: H('x') }] },
      /whole file/,
    ],
    [
      'created below the key',
      { keys: [{ file: 'a.json', pointer: '/a', base: H('x'), created: '/a/b' }] },
      /created/,
    ],
    [
      'an owned file with a link',
      { files: [{ path: 'a', mode: 'owned', base: H('a'), link: './x' }] },
      /stub or a link/,
    ],
    [
      'a section id without its harness',
      { sections: [{ file: 'a.md', id: 'rules', base: H('a') }] },
      /<harness>#<section>/,
    ],
  ])('refuses %s', (_, overrides, message) => {
    const lock = { ...emptyLock(1), applications: [{ ...application(), ...overrides }] };
    expect(() => parseLock(JSON.stringify(lock))).toThrow(message);
  });

  it('refuses the same application twice', () => {
    const lock = { ...emptyLock(1), applications: [application(), application()] };
    expect(() => parseLock(JSON.stringify(lock))).toThrow(/twice/);
  });

  describe('on disk', () => {
    let dir: string | undefined;
    afterEach(async () => {
      if (dir !== undefined) await rm(dir, { recursive: true, force: true });
    });

    it('reads a missing lock as empty and a present one as written', async () => {
      dir = await mkdtemp(join(tmpdir(), 'harnessed-lock-'));
      expect(await readLock(dir, 1)).toEqual(emptyLock(1));
      const lock = putApplication(emptyLock(1), application());
      await writeFile(join(dir, 'harnessed.lock.json'), serializeLock(lock));
      expect(findApplication(await readLock(dir, 1), application())?.version).toBe('1.2.0');
    });
  });

  it('replaces and deletes applications by harness, part and target', () => {
    let lock = putApplication(emptyLock(1), application());
    lock = putApplication(lock, application({ version: '1.3.0' }));
    expect(lock.applications.map((a) => a.version)).toEqual(['1.3.0']);
    lock = putApplication(lock, application({ part: 'root', target: '.' }));
    lock = deleteApplication(lock, application());
    expect(lock.applications.map((a) => a.part)).toEqual(['root']);
  });

  it('counts the packages that share a root part and says when the last one goes', () => {
    let lock = addRootUser(emptyLock(1), 'public/react-vite', 'apps/web');
    lock = addRootUser(lock, 'public/react-vite', 'apps/admin');
    lock = addRootUser(lock, 'public/react-vite', 'apps/web');
    expect(lock.roots).toEqual([{ harness: 'public/react-vite', for: ['apps/admin', 'apps/web'] }]);
    const first = removeRootUser(lock, 'public/react-vite', 'apps/web');
    expect(first.last).toBe(false);
    const second = removeRootUser(first.lock, 'public/react-vite', 'apps/admin');
    expect(second).toEqual({ lock: emptyLock(1), last: true });
  });
});

describe('hashing values', () => {
  it('ignores key order and keeps array order', () => {
    expect(canonicalJson({ b: 1, a: [2, { d: 1, c: 2 }] })).toBe('{"a":[2,{"c":2,"d":1}],"b":1}');
    expect(hashValue({ a: 1, b: 2 })).toBe(hashValue({ b: 2, a: 1 }));
    expect(valuesEqual([1, 2], [2, 1])).toBe(false);
  });

  it('tells absent from null and dates and big integers from strings', () => {
    expect(valuesEqual(undefined, null)).toBe(false);
    expect(valuesEqual(new Date('2026-01-01T00:00:00Z'), '2026-01-01T00:00:00.000Z')).toBe(false);
    expect(valuesEqual(2n ** 60n, String(2n ** 60n))).toBe(false);
  });
});
