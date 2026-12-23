import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { git, gitText } from '../../git/git.js';
import type { Exec } from '../types.js';

const made: string[] = [];

/** Git as the tests need it: a fixed identity and no system or user configuration. */
export async function isolateGit(): Promise<void> {
  const dir = await temp();
  const config = join(dir, 'gitconfig');
  await writeFile(config, '[init]\n\tdefaultBranch = main\n[advice]\n\tdetachedHead = false\n');
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.env.GIT_CONFIG_GLOBAL = config;
  process.env.GIT_AUTHOR_NAME = 'Test';
  process.env.GIT_AUTHOR_EMAIL = 'test@example.com';
  process.env.GIT_COMMITTER_NAME = 'Test';
  process.env.GIT_COMMITTER_EMAIL = 'test@example.com';
}

export async function temp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'harnessed-test-'));
  made.push(dir);
  return dir;
}

export async function cleanup(): Promise<void> {
  for (const dir of made.splice(0)) await rm(dir, { recursive: true, force: true });
}

export type Tree = Record<string, string | { text: string; executable: true }>;

export async function writeTree(dir: string, tree: Tree): Promise<void> {
  for (const [path, entry] of Object.entries(tree)) {
    const absolute = join(dir, path);
    await mkdir(dirname(absolute), { recursive: true });
    const text = typeof entry === 'string' ? entry : entry.text;
    await writeFile(absolute, text, { mode: typeof entry === 'string' ? 0o644 : 0o755 });
  }
}

export async function read(dir: string, path: string): Promise<string | undefined> {
  try {
    return await readFile(join(dir, path), 'utf8');
  } catch {
    return undefined;
  }
}

export async function commitAll(dir: string, message: string): Promise<string> {
  await git(['add', '--all'], { cwd: dir });
  await git(['commit', '--quiet', '--allow-empty', '-m', message], { cwd: dir });
  return gitText(['rev-parse', 'HEAD'], { cwd: dir });
}

export async function newRepo(tree: Tree): Promise<string> {
  const dir = await temp();
  await git(['init', '--quiet'], { cwd: dir });
  await writeTree(dir, tree);
  await commitAll(dir, 'initial');
  return dir;
}

export const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

export interface HarnessSpec {
  id: string;
  version: string;
  scope?: 'root' | 'package' | 'both';
  /** Manifest fields beyond the required ones. */
  manifest?: Record<string, unknown>;
  permissions?: Record<string, unknown>;
  /** Files of the harness directory besides harness.json, permissions.json and README.md. */
  files?: Tree;
}

/** The files of one harness directory. */
export function harnessTree(spec: HarnessSpec): Tree {
  const name = spec.id.slice(spec.id.indexOf('/') + 1);
  return {
    'harness.json': json({
      schema: 1,
      id: spec.id,
      version: spec.version,
      summary: `The ${name} harness`,
      stacks: ['test'],
      engines: { harnessed: '>=0.0.0' },
      scope: spec.scope ?? 'root',
      ...spec.manifest,
    }),
    'permissions.json': json(spec.permissions ?? {}),
    'README.md': `# ${name}\n`,
    ...spec.files,
  };
}

/** Writes harnesses into a library repository, commits, and tags each `<name>@<version>`. */
export async function publish(library: string, specs: readonly HarnessSpec[]): Promise<string> {
  for (const spec of specs) {
    const name = spec.id.slice(spec.id.indexOf('/') + 1);
    await rm(join(library, 'harnesses', name), { recursive: true, force: true });
    const tree = harnessTree(spec);
    await writeTree(
      library,
      Object.fromEntries(
        Object.entries(tree).map(([path, entry]) => [`harnesses/${name}/${path}`, entry]),
      ),
    );
  }
  const commit = await commitAll(
    library,
    `publish ${specs.map((s) => `${s.id}@${s.version}`).join(', ')}`,
  );
  for (const spec of specs) {
    const name = spec.id.slice(spec.id.indexOf('/') + 1);
    await git(['tag', `${name}@${spec.version}`], { cwd: library });
  }
  return commit;
}

export async function newLibrary(specs: readonly HarnessSpec[]): Promise<string> {
  const dir = await temp();
  await git(['init', '--quiet'], { cwd: dir });
  await publish(dir, specs);
  return dir;
}

export const GUIDE_V1 = 'line 1\nline 2\nline 3\nline 4\nline 5\n';
export const GUIDE_V2 = 'line 1\nline 2 from 1.1.0\nline 3\nline 4\nline 5\n';

/** A root-only harness with a section, an owned file and an executable key. */
export function demo(
  version = '1.0.0',
  guide = GUIDE_V1,
  extra: Partial<HarnessSpec> = {},
): HarnessSpec {
  return {
    id: 'public/demo',
    version,
    manifest: {
      files: {
        root: [
          { path: 'AGENTS.md', mode: 'section', section: 'notes' },
          { path: 'docs/guide.md', mode: 'owned' },
          { path: 'package.json', mode: 'keys', keys: ['/scripts/lint'] },
        ],
      },
      ...extra.manifest,
    },
    permissions: { packageScripts: ['lint'], ...extra.permissions },
    files: {
      'files/root/AGENTS.md': 'Run the linter before you finish.\n',
      'files/root/docs/guide.md': guide,
      'files/root/package.json': json({ scripts: { lint: 'biome check .' } }),
      ...extra.files,
    },
    ...(extra.scope === undefined ? {} : { scope: extra.scope }),
  };
}

export const APP: Tree = {
  'package.json': json({ name: 'app', private: true, scripts: { test: 'vitest' } }),
  'AGENTS.md': '# App\n\nKeep it simple.\n',
};

const CREATE = ['pnpm', 'dlx', 'create-thing@1.2.3', '{{h:project.name}}'];

/** A starter whose apply holds one executable item, the package script `lint`. */
export function linted(): HarnessSpec {
  return {
    id: 'public/starter',
    version: '1.0.0',
    manifest: {
      create: {
        command: CREATE,
        network: true,
        expects: ['package.json'],
        why: 'Makes the project',
      },
      files: { root: [{ path: 'package.json', mode: 'keys', keys: ['/scripts/lint'] }] },
    },
    permissions: { create: { command: CREATE, network: true }, packageScripts: ['lint'] },
    files: { 'files/root/package.json': json({ scripts: { lint: 'biome check .' } }) },
  };
}

/** Stands in for a create-* CLI that writes `<name>/package.json`; records each argv it ran. */
export function fakeCreate(): Exec & { runs: string[][] } {
  const runs: string[][] = [];
  const exec: Exec = async (request) => {
    runs.push([...request.argv]);
    const name = request.argv[3] ?? 'x';
    await mkdir(join(request.cwd, name), { recursive: true });
    await writeTree(join(request.cwd, name), { 'package.json': json({ name }) });
    return { code: 0, signal: null, stdout: 'created', stderr: '', timedOut: false };
  };
  return Object.assign(exec, { runs });
}
