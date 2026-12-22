import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acme, emptyLibrary, release, writeIndex } from '../library/test-support/library.js';
import {
  APP,
  cleanup,
  commitAll,
  GUIDE_V2,
  isolateGit,
  newRepo,
  read,
  temp,
} from '../ops/test-support/fixtures.js';
import { type Io, main } from './main.js';

beforeAll(isolateGit);
afterAll(cleanup);

type Captured = Io & { stdout: string; stderr: string };

async function io(cwd: string, home: string, answers?: boolean[]): Promise<Captured> {
  const captured: Captured = {
    cwd,
    paths: { configFile: join(home, 'config', 'libraries.json'), cacheDir: join(home, 'cache') },
    stdout: '',
    stderr: '',
    out: (text: string) => {
      captured.stdout += text;
    },
    err: (text: string) => {
      captured.stderr += text;
    },
  };
  if (answers !== undefined) captured.ask = async () => answers.shift() ?? false;
  return captured;
}

const justNow = (): string => new Date().toISOString().replace(/\.\d+Z$/, 'Z');

/** `acme/demo` 1.0.0 published long ago and 1.1.0 just now, indexed by the CLI itself. */
async function library(): Promise<string> {
  const dir = await emptyLibrary();
  await release(dir, acme('1.0.0'), '2026-01-01T00:00:00Z');
  await release(dir, acme('1.1.0', GUIDE_V2), justNow());
  const home = await temp();
  const at = await io(dir, home);
  expect(await main(['library', 'index', '--namespace', 'acme', '--name', 'Acme'], at)).toBe(0);
  await commitAll(dir, 'index');
  return dir;
}

async function configured(): Promise<{ lib: string; home: string }> {
  const lib = await library();
  const home = await temp();
  expect(await main(['library', 'add', lib], await io(lib, home))).toBe(0);
  return { lib, home };
}

describe('harnessed library', () => {
  it('writes the index from the tags and says what it wrote', async () => {
    const dir = await emptyLibrary();
    await release(dir, acme('1.0.0'), '2026-01-01T00:00:00Z');
    const at = await io(dir, await temp());
    expect(await main(['library', 'index'], at)).toBe(2);
    expect(at.stderr).toContain('library index needs --namespace the first time');

    const ok = await io(dir, await temp());
    expect(await main(['library', 'index', '--namespace', 'acme', '--name', 'Acme'], ok)).toBe(0);
    expect(ok.stdout).toContain('Wrote index.json: 1 harness, 1 version');
    const written = JSON.parse(await readFile(join(dir, 'index.json'), 'utf8'));
    expect(written.harnesses[0].versions[0].publishedAt).toBe('2026-01-01T00:00:00Z');

    // The namespace and the revocations are read back from the file on the next run.
    written.revoked = [{ id: 'acme/demo', versions: ['1.0.0'], reason: 'test' }];
    await writeFile(join(dir, 'index.json'), JSON.stringify(written));
    expect(await main(['library', 'index'], await io(dir, await temp()))).toBe(0);
    expect(JSON.parse(await readFile(join(dir, 'index.json'), 'utf8')).revoked).toHaveLength(1);
  });

  it('adds, lists and removes a library, learning its namespace from the index', async () => {
    const lib = await library();
    const home = await temp();
    const none = await io(lib, home);
    expect(await main(['library', 'list'], none)).toBe(0);
    expect(none.stdout).toContain('No library is configured');

    const add = await io(lib, home);
    expect(await main(['library', 'add', lib, '--wait-days', '3'], add)).toBe(0);
    expect(add.stdout).toContain('Added the library "Acme" (namespace acme, 1 harness)');
    expect(add.stdout).toContain('offered 3 days after');
    const list = await io(lib, home);
    expect(await main(['library', 'list'], list)).toBe(0);
    expect(list.stdout).toBe(`acme  ${lib}  (wait: 3 days)\n`);

    const twice = await io(lib, home);
    expect(await main(['library', 'add', lib], twice)).toBe(1);
    expect(twice.stderr).toContain('already configured');
    const gone = await io(lib, home);
    expect(await main(['library', 'remove', 'acme'], gone)).toBe(0);
    expect(await main(['library', 'remove', 'acme'], await io(lib, home))).toBe(1);
  });

  it('refuses an address it cannot trust, and a library with no index', async () => {
    const home = await temp();
    const bad = await io(home, home);
    expect(await main(['library', 'add', 'http://example.com/lib'], bad)).toBe(1);
    expect(bad.stderr).toContain('http:// is not accepted');
    expect(await main(['library', 'add', '--wait-days', '400', 'x'], bad)).toBe(2);
    const bare = await emptyLibrary();
    const noIndex = await io(bare, home);
    expect(await main(['library', 'add', bare], noIndex)).toBe(1);
    expect(noIndex.stderr).toContain('has no index.json');
    expect(await main(['library', 'frobnicate'], await io(home, home))).toBe(2);
  });

  it('applies the latest version past the wait, from the configured library', async () => {
    const { lib, home } = await configured();
    const repo = await newRepo(APP);
    const at = await io(repo, home, [true, true]);
    expect(await main(['apply', 'acme/demo', '--here'], at)).toBe(0);
    expect(at.stdout).toContain('acme/demo 1.0.0');
    expect(await read(repo, 'docs/guide.md')).not.toContain('from 1.1.0');
    const lock = JSON.parse((await read(repo, 'harnessed.lock.json')) ?? '{}');
    expect(lock.applications[0].source.library).toBe(lib);
    expect(lock.applications[0].source.commit).toMatch(/^[0-9a-f]{40}$/);
    await commitAll(repo, 'applied');

    // 1.1.0 is still waiting: update has nothing to offer, --to names it with a warning.
    const same = await io(repo, home);
    expect(await main(['update', 'acme/demo'], same)).toBe(0);
    expect(same.stdout).toContain('Nothing to change.');
    const named = await io(repo, home, [true]);
    expect(await main(['update', 'acme/demo', '--to', '1.1.0', '--here'], named)).toBe(0);
    expect(named.stderr).toContain('acme/demo 1.1.0 was published on');
    expect(await read(repo, 'docs/guide.md')).toContain('from 1.1.0');
  });

  it('does not go back to an older version on its own', async () => {
    const { home } = await configured();
    const repo = await newRepo(APP);
    expect(
      await main(['apply', 'acme/demo@1.1.0', '--here'], await io(repo, home, [true, true])),
    ).toBe(0);
    await commitAll(repo, 'applied');
    const at = await io(repo, home);
    expect(await main(['update', 'acme/demo'], at)).toBe(1);
    expect(at.stderr).toContain('latest version on offer is 1.0.0. Nothing to update; name');
  });

  it('refuses a revoked version, and status --check fails on an applied one', async () => {
    const { lib, home } = await configured();
    const repo = await newRepo(APP);
    expect(
      await main(['apply', 'acme/demo@1.0.0', '--here'], await io(repo, home, [true, true])),
    ).toBe(0);
    await commitAll(repo, 'applied');
    const fine = await io(repo, home);
    expect(await main(['status', '--check'], fine)).toBe(0);
    expect(fine.stdout).not.toContain('REVOKED');

    await writeIndex(lib, {
      revoked: [
        { id: 'acme/demo', versions: ['1.0.0'], reason: 'exfiltrates a token', advisory: 'ACME-7' },
      ],
    });
    const status = await io(repo, home);
    expect(await main(['status', '--check'], status)).toBe(1);
    expect(status.stdout).toContain('REVOKED: exfiltrates a token (ACME-7)');

    const refused = await io(await newRepo(APP), home);
    expect(await main(['apply', 'acme/demo@1.0.0', '--here'], refused)).toBe(1);
    expect(refused.stderr).toContain('acme/demo 1.0.0 is revoked: exfiltrates a token (ACME-7)');
  });

  it('does not fetch for status unless asked, and not at all with --offline', async () => {
    const { lib, home } = await configured();
    const repo = await newRepo(APP);
    expect(
      await main(['apply', 'acme/demo@1.0.0', '--here'], await io(repo, home, [true, true])),
    ).toBe(0);
    await commitAll(repo, 'applied');
    await writeIndex(lib, { revoked: [{ id: 'acme/demo', versions: ['1.0.0'], reason: 'later' }] });

    // The cache still holds the earlier index, so plain status does not see the revocation.
    const plain = await io(repo, home);
    expect(await main(['status'], plain)).toBe(0);
    expect(plain.stdout).not.toContain('REVOKED');
    const offline = await io(repo, home);
    expect(await main(['status', '--check', '--offline'], offline)).toBe(0);
    const fetched = await io(repo, home);
    expect(await main(['status', '--fetch'], fetched)).toBe(0);
    expect(fetched.stdout).toContain('REVOKED: later');
  });

  it('asks for a library when none is configured', async () => {
    const home = await temp();
    const at = await io(await newRepo(APP), home);
    expect(await main(['apply', 'acme/demo', '--here'], at)).toBe(2);
    expect(at.stderr).toContain('No library is configured. Add one with "harnessed library add');
  });
});
