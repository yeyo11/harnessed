import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { matchGlob } from '../workspace/glob.js';
import { globsToRegex, globToRegex, hookCommand, singleQuoted } from './hook-command.js';

describe('globToRegex', () => {
  const cases: [string, string, boolean][] = [
    ['*.ts', 'a.ts', true],
    ['*.ts', 'src/a.ts', false],
    ['src/**/*.ts', 'src/a.ts', true],
    ['src/**/*.ts', 'src/a/b/c.ts', true],
    ['src/**/*.ts', 'lib/a.ts', false],
    ['src/**', 'src/a/b', true],
    ['**/*.test.ts', 'a.test.ts', true],
    ['**/*.test.ts', 'x/y/a.test.ts', true],
    ['src/*.{ts,tsx}', 'src/a.tsx', true],
    ['src/*.{ts,tsx}', 'src/a.js', false],
    ['src/?.ts', 'src/a.ts', true],
    ['src/?.ts', 'src/ab.ts', false],
    ['src/[ab].ts', 'src/b.ts', true],
    ['src/[!ab].ts', 'src/b.ts', false],
    ['src/[!ab].ts', 'src/c.ts', true],
    ['a.b(c)+d|e$', 'a.b(c)+d|e$', true],
    ['a.b', 'axb', false],
  ];

  it.each(cases)('%s against %s agrees with the workspace matcher', (glob, path, expected) => {
    const regex = new RegExp(globsToRegex([glob]));
    expect(regex.test(path)).toBe(expected);
    expect(matchGlob(glob, path)).toBe(expected);
  });

  it('translates to an extended regular expression', () => {
    expect(globToRegex('src/**/*.{ts,tsx}')).toBe('src/(.*/)?[^/]*\\.(ts|tsx)');
    expect(singleQuoted("it's")).toBe("'it'\\''s'");
  });
});

/** Runs hook commands in a real `sh`, as Claude Code does, in a scratch repository. */
describe('hookCommand in sh', () => {
  let project: string;
  const log = (): string => join(project, 'log.txt');

  beforeAll(() => {
    // A space and a dollar in the project path check the quoting.
    project = join(mkdtempSync(join(tmpdir(), 'harnessed-hooks-')), 'my $project');
    const script = (path: string, body: string): void => {
      mkdirSync(dirname(join(project, path)), { recursive: true });
      writeFileSync(join(project, path), body);
      chmodSync(join(project, path), 0o755);
    };
    script(
      'apps/web/.claude/hooks/record.sh',
      `printf '%s|%s|%s\\n' "$(pwd)" "$1" "$(cat)" >> "${'$'}{LOG}"\n`,
    );
    script('apps/web/.claude/hooks/fail.sh', 'echo broken >&2\nexit 1\n');
    script('.claude/hooks/where.sh', `pwd >> "${'$'}{LOG}"\n`);
  });

  afterAll(() => {
    rmSync(dirname(project), { recursive: true, force: true });
  });

  function run(
    command: string,
    input: unknown,
    env: Record<string, string | undefined> = { CLAUDE_PROJECT_DIR: project },
  ): { status: number | null; stderr: string } {
    rmSync(log(), { force: true });
    const result = spawnSync('sh', ['-c', command], {
      input: typeof input === 'string' ? input : JSON.stringify(input),
      env: { PATH: process.env.PATH, LOG: log(), ...env },
      encoding: 'utf8',
      timeout: 10_000,
    });
    return { status: result.status, stderr: result.stderr };
  }

  function logged(): string | undefined {
    try {
      return readFileSync(log(), 'utf8');
    } catch {
      return undefined;
    }
  }

  const edit = (path: string): unknown => ({
    hook_event_name: 'PostToolUse',
    tool_name: 'Write',
    tool_input: { file_path: path, content: 'say "file_path": "/elsewhere/x.ts"' },
    tool_response: { filePath: path },
  });

  const formatHook = hookCommand({
    target: 'apps/web',
    script: '.claude/hooks/record.sh',
    afterEdit: true,
    globs: ['src/**/*.{ts,tsx}'],
    blocking: false,
  });

  it('runs an after-edit hook from its package with the edited path as $1', () => {
    const input = edit(join(project, 'apps/web/src/routes/a.tsx'));
    expect(run(formatHook, input).status).toBe(0);
    const line = logged()?.trim() ?? '';
    const [cwd, path, stdin] = line.split('|');
    expect(cwd).toBe(join(project, 'apps/web'));
    expect(path).toBe('src/routes/a.tsx');
    expect(JSON.parse(stdin ?? '')).toEqual(input);
  });

  it.each([
    ['another package', 'apps/admin/src/a.ts'],
    ['a file the globs do not match', 'apps/web/README.md'],
    ['a sibling with the package as a prefix', 'apps/web2/src/a.ts'],
  ])('skips an edit in %s', (_, path) => {
    expect(run(formatHook, edit(join(project, path))).status).toBe(0);
    expect(logged()).toBeUndefined();
  });

  it('skips an edit outside the project and input it cannot read', () => {
    expect(run(formatHook, edit('/elsewhere/apps/web/src/a.ts')).status).toBe(0);
    expect(run(formatHook, edit(join(project, 'apps/web/src/a"b.ts'))).status).toBe(0);
    expect(run(formatHook, 'not json').status).toBe(0);
    expect(logged()).toBeUndefined();
  });

  it('runs on any file of the target when there are no globs', () => {
    const command = hookCommand({
      target: '.',
      script: '.claude/hooks/where.sh',
      afterEdit: true,
      globs: [],
      blocking: true,
    });
    expect(run(command, edit(join(project, 'apps/web/README.md'))).status).toBe(0);
    expect(logged()?.trim()).toBe(project);
  });

  it('exits 2 when a blocking hook fails and 1 when another one fails', () => {
    const failing = (blocking: boolean, afterEdit: boolean): string =>
      hookCommand({
        target: 'apps/web',
        script: '.claude/hooks/fail.sh',
        afterEdit,
        globs: [],
        blocking,
      });
    const input = edit(join(project, 'apps/web/src/a.ts'));
    expect(run(failing(true, true), input)).toEqual({ status: 2, stderr: 'broken\n' });
    expect(run(failing(false, true), input).status).toBe(1);
    expect(run(failing(true, false), {}).status).toBe(2);
    expect(run(failing(false, false), {}).status).toBe(1);
  });

  it('runs other events from the target with their input on stdin', () => {
    const command = hookCommand({
      target: 'apps/web',
      script: '.claude/hooks/record.sh',
      afterEdit: false,
      globs: [],
      blocking: true,
    });
    expect(run(command, { hook_event_name: 'Stop' }).status).toBe(0);
    expect(logged()?.trim()).toBe(`${join(project, 'apps/web')}||{"hook_event_name":"Stop"}`);
  });

  it('does not run without CLAUDE_PROJECT_DIR', () => {
    expect(run(formatHook, edit('/apps/web/src/a.ts'), {}).status).toBe(1);
    expect(logged()).toBeUndefined();
  });
});
