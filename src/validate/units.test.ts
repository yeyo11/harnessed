import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readHarnessDir } from '../format/load.js';
import { actionPinProblem } from './ci.js';
import { downloadedSpec, isShell, unpinnedReason } from './commands.js';
import { describeHiddenChar, findHiddenText } from './hidden-text.js';
import { validateHarnessDir, validateIndex } from './index.js';
import { formatIssue } from './issues.js';
import { sampleSource } from './test-support/sample.js';

describe('findHiddenText', () => {
  it('reports line and column in code points', () => {
    const found = findHiddenText('ok\n😀a​b\n‮');
    expect(found.map((c) => [c.line, c.column, c.kind])).toEqual([
      [2, 3, 'zero-width'],
      [3, 1, 'bidi-control'],
    ]);
  });

  it('allows U+200D only between emoji', () => {
    expect(findHiddenText('👩‍💻')).toEqual([]);
    expect(findHiddenText('a‍b')).toHaveLength(1);
    expect(findHiddenText('👩‍')).toHaveLength(1);
    expect(findHiddenText('‍💻')).toHaveLength(1);
  });

  it('refuses tag characters even in an emoji flag sequence', () => {
    const england = '🏴\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}';
    expect(findHiddenText(england).every((c) => c.kind === 'tag')).toBe(true);
    expect(findHiddenText(england)).toHaveLength(6);
  });

  it('keeps variation selectors and ordinary text', () => {
    expect(findHiddenText('❤️ café naïve — “quotes” 中文 עברית')).toEqual([]);
  });

  it('stops at the limit', () => {
    expect(findHiddenText('​'.repeat(1000), 3)).toHaveLength(3);
  });

  it('describes a character in plain English', () => {
    const [char] = findHiddenText('\u{E0041}');
    if (char === undefined) throw new Error('expected a character');
    expect(describeHiddenChar(char)).toBe('U+E0041 (a Unicode tag character)');
  });
});

describe('commands', () => {
  it('finds the package a runner downloads', () => {
    expect(downloadedSpec(['pnpm', 'create', 'vite@6.1.0', 'app'])).toBe('vite@6.1.0');
    expect(downloadedSpec(['npx', '--yes', '-p', 'x@1.0.0', 'x'])).toBe('x@1.0.0');
    expect(downloadedSpec(['npm', 'exec', '--package=y@2.0.0', '--', 'y'])).toBe('y@2.0.0');
    expect(downloadedSpec(['pnpm', 'exec', 'biome'])).toBeUndefined();
    expect(downloadedSpec(['npm', 'init', '-y'])).toBeUndefined();
    expect(downloadedSpec(['pnpm', 'dlx'])).toBeNull();
  });

  it('explains why a command is not pinned', () => {
    expect(unpinnedReason(['pnpm', 'dlx', '@scope/x@1.2.3'], true)).toBeUndefined();
    expect(unpinnedReason(['pnpm', 'dlx', '@scope/x'], true)).toContain('with no version');
    expect(unpinnedReason(['pnpm', 'dlx', '@scope/x@^1'], true)).toContain('a tag or a range');
    expect(unpinnedReason(['curl', 'https://x'], true)).toContain('cannot be checked');
    expect(unpinnedReason(['cargo', 'new', 'x'], false)).toBeUndefined();
  });

  it('recognizes shells by program name', () => {
    expect(isShell(['/bin/bash', '-c', 'x'])).toBe(true);
    expect(isShell(['pwsh', '-c', 'x'])).toBe(true);
    expect(isShell(['node', 'x.js'])).toBe(false);
  });

  it('recognizes a shell behind a wrapper, a Windows extension or another case', () => {
    expect(isShell(['env', 'sh', '-c', 'x'])).toBe(true);
    expect(isShell(['/usr/bin/env', 'FOO=1', 'bash', '-c', 'x'])).toBe(true);
    expect(isShell(['timeout', '10', 'sh', '-c', 'x'])).toBe(true);
    expect(isShell(['nice', '-n', '5', '/bin/zsh', '-c', 'x'])).toBe(true);
    expect(isShell(['busybox', 'sh', '-c', 'x'])).toBe(true);
    expect(isShell(['C:\\Windows\\System32\\CMD.EXE', '/c', 'x'])).toBe(true);
    expect(isShell(['bash.exe', '-c', 'x'])).toBe(true);
    expect(isShell(['env', 'NODE_ENV=test', 'node', 'x.js'])).toBe(false);
  });

  it('checks action pins', () => {
    expect(actionPinProblem(`actions/checkout@${'a'.repeat(40)}`)).toBeUndefined();
    expect(actionPinProblem('./local-action')).toBeUndefined();
    expect(actionPinProblem('actions/checkout@v4')).toContain('full commit SHA');
    expect(actionPinProblem('actions/checkout')).toBe('has no version');
    expect(actionPinProblem(`docker://alpine@sha256:${'0'.repeat(64)}`)).toBeUndefined();
  });
});

describe('formatIssue', () => {
  it('prints file, line and column like a compiler', () => {
    expect(
      formatIssue({ code: 'hidden-text', message: 'm', file: 'a.md', line: 2, column: 3 }),
    ).toBe('a.md:2:3: m');
    expect(formatIssue({ code: 'schema', message: 'm', file: 'harness.json' })).toBe(
      'harness.json: m',
    );
    expect(formatIssue({ code: 'schema', message: 'm' })).toBe('m');
  });
});

describe('validateIndex', () => {
  const version = (v: string) => ({
    version: v,
    commit: 'a'.repeat(40),
    tree: 'b'.repeat(40),
    publishedAt: '2026-12-01T00:00:00Z',
    engines: { harnessed: '^1.0.0' },
    adapters: {},
  });
  const index = (namespace: string, ids: string[], versions = ['1.0.0']) => ({
    schema: 1,
    library: { name: 'Lib', namespace },
    harnesses: ids.map((id) => ({
      id,
      path: `harnesses/${id.split('/')[1]}`,
      summary: 's',
      stacks: [],
      detect: [],
      maintainers: ['m'],
      versions: versions.map(version),
    })),
    revoked: [],
  });

  it('accepts a good index', () => {
    const result = validateIndex(index('acme', ['acme/a', 'acme/b']));
    expect(result.errors).toEqual([]);
    expect(result.index?.library.namespace).toBe('acme');
  });

  it('refuses a harness outside the namespace, duplicates, and hidden text', () => {
    expect(validateIndex(index('acme', ['public/a'])).errors.map((e) => e.code)).toEqual([
      'index-namespace',
    ]);
    expect(validateIndex(index('acme', ['acme/a', 'acme/a'])).errors.map((e) => e.code)).toEqual([
      'index-duplicate',
    ]);
    expect(
      validateIndex(index('acme', ['acme/a'], ['1.0.0', '1.0.0'])).errors.map((e) => e.code),
    ).toEqual(['index-duplicate']);
    const hidden = index('acme', ['acme/a']);
    (hidden.harnesses[0] ?? { summary: '' }).summary = 'nice‮';
    expect(validateIndex(hidden).errors.map((e) => e.code)).toEqual(['hidden-text']);
  });

  it('refuses a non-index', () => {
    expect(validateIndex({ schema: 1 }).ok).toBe(false);
  });
});

describe('reading a harness directory', () => {
  let dir = '';
  afterEach(async () => {
    if (dir !== '') await rm(dir, { recursive: true, force: true });
    dir = '';
  });

  async function writeSample(): Promise<string> {
    dir = await mkdtemp(join(tmpdir(), 'harnessed-validate-'));
    for (const [path, file] of sampleSource()) {
      const target = join(dir, path);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, file.bytes);
      if (file.executable) await chmod(target, 0o755);
    }
    return dir;
  }

  it('validates the sample from disk, keeping executable bits', async () => {
    const root = await writeSample();
    const source = await readHarnessDir(root);
    expect(source.get('intent/hooks/typecheck.sh')?.executable).toBe(true);
    expect(source.get('README.md')?.executable).toBe(false);
    const result = await validateHarnessDir(root);
    expect(result.errors).toEqual([]);
  });

  it('records a symbolic link without following it, and refuses it', async () => {
    const root = await writeSample();
    await symlink('/etc/passwd', join(root, 'files/root/passwd'));
    const source = await readHarnessDir(root);
    expect(source.get('files/root/passwd')).toEqual({
      bytes: new Uint8Array(),
      executable: false,
      symlink: true,
    });
    const result = await validateHarnessDir(root);
    expect(result.errors.map((e) => e.code)).toContain('symlink');
  });
});
