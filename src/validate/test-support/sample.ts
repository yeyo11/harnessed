import type { SourceFile } from '../../format/types.js';

export const SHA_A = 'a'.repeat(40);
export const SHA_B = 'b'.repeat(40);

export const CREATE = [
  'pnpm',
  'create',
  'vite@6.1.0',
  '{{h:project.name}}',
  '--template',
  'react-ts',
];
export const FORMAT_SCRIPT = ['pnpm', 'exec', 'biome', 'format', '--write', '.'];

export type JsonObject = Record<string, unknown>;

export function sampleManifest(): JsonObject {
  return {
    schema: 1,
    id: 'public/sample',
    version: '1.0.0',
    summary: 'A sample harness',
    stacks: ['typescript', 'react'],
    engines: { harnessed: '>=0.1.0' },
    scope: 'both',
    params: {
      testRunner: {
        type: 'string',
        enum: ['vitest', 'jest'],
        default: 'vitest',
        description: 'Which test runner the package uses',
      },
    },
    files: {
      root: [
        { path: '.gitignore', mode: 'section', section: 'ignores' },
        { path: '.github/workflows/ci.yml', mode: 'owned', template: true },
        {
          path: 'package.json',
          mode: 'keys',
          keys: ['/scripts/lint', '/devDependencies/@biomejs~1biome'],
        },
      ],
      package: [
        { path: 'biome.json', mode: 'extends', stub: 'biome.stub.json' },
        {
          path: 'src/App.test.tsx',
          mode: 'seed',
          template: true,
          when: { param: 'testRunner', equals: 'vitest' },
        },
      ],
    },
    intent: {
      root: {
        instructions: ['intent/instructions/root.md'],
        hooks: [{ event: 'before-stop', script: 'intent/hooks/typecheck.sh', blocking: true }],
      },
      package: {
        instructions: ['intent/instructions/package.md'],
        rules: ['intent/rules/tests.md'],
        skills: ['intent/skills/add-route'],
        permissions: { allow: ['Bash(pnpm test)'], deny: ['Bash(rm -rf *)'] },
      },
    },
    checks: { package: { lint: 'pnpm lint', test: 'pnpm test' } },
    dependencies: { package: { npm: { dev: { '@biomejs/biome': '2.3.4' } } } },
    scripts: [{ id: 'postapply-format', command: FORMAT_SCRIPT, when: 'apply' }],
    create: { command: CREATE, network: true, expects: ['package.json'] },
  };
}

export function samplePermissions(): JsonObject {
  return {
    hooks: [
      {
        event: 'before-stop',
        script: 'intent/hooks/typecheck.sh',
        why: 'Block the end of a turn while tsc fails',
      },
    ],
    scripts: [{ id: 'postapply-format', command: FORMAT_SCRIPT, when: 'apply' }],
    create: { command: CREATE, network: true },
    dependencies: { npm: ['@biomejs/biome@2.3.4'] },
    ci: [
      {
        file: '.github/workflows/ci.yml',
        permissions: { contents: 'read' },
        secrets: [],
        actions: [`actions/checkout@${SHA_A}`, `pnpm/action-setup@${SHA_B}`],
      },
    ],
    packageScripts: ['lint'],
    allow: ['Bash(pnpm test)'],
  };
}

export const CI_YAML = `name: CI
on: [push]
permissions:
  contents: read
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@${SHA_A}
      - uses: pnpm/action-setup@${SHA_B}
      - run: {{h:pm}} install --frozen-lockfile
      - run: {{h:pm.run}} lint
`;

const encoder = new TextEncoder();

export function file(content: string | Uint8Array, executable = false): SourceFile {
  const bytes = typeof content === 'string' ? encoder.encode(content) : content;
  return { bytes, executable, symlink: false };
}

export function json(value: unknown): SourceFile {
  return file(`${JSON.stringify(value, null, 2)}\n`);
}

/** A harness that validates with no error and no warning; tests break one thing at a time. */
export function sampleSource(): Map<string, SourceFile> {
  return new Map<string, SourceFile>([
    ['harness.json', json(sampleManifest())],
    ['permissions.json', json(samplePermissions())],
    ['README.md', file('# sample\n\nA harness for tests.\n')],
    ['files/root/.gitignore', file('dist/\ncoverage/\n')],
    ['files/root/.github/workflows/ci.yml', file(CI_YAML)],
    [
      'files/root/package.json',
      json({ scripts: { lint: 'biome check .' }, devDependencies: { '@biomejs/biome': '2.3.4' } }),
    ],
    ['files/package/biome.json', json({ formatter: { indentStyle: 'space' } })],
    ['files/package/biome.stub.json', json({ extends: ['./.harnessed/public/sample/biome.json'] })],
    [
      'files/package/src/App.test.tsx',
      file("import { it } from 'vitest';\n\nit('renders {{h:package.name}}', () => {});\n"),
    ],
    [
      'intent/instructions/root.md',
      file('## Commands\n\nRun `{{h:pm.run}} lint` before you finish.\n'),
    ],
    ['intent/instructions/package.md', file('## Tests\n\nTests sit beside their source.\n')],
    [
      'intent/rules/tests.md',
      file('---\npaths: ["src/**/*.test.tsx"]\n---\nUse Testing Library queries by role.\n'),
    ],
    [
      'intent/skills/add-route/SKILL.md',
      file('---\nname: add-route\ndescription: Add a route\n---\nCreate the route file.\n'),
    ],
    ['intent/hooks/typecheck.sh', file('#!/bin/sh\nexec pnpm exec tsc --noEmit\n', true)],
    ['evals/basic.json', json({ cases: [] })],
  ]);
}

/** A copy of the source with harness.json changed by `edit`. */
export function editManifest(
  source: Map<string, SourceFile>,
  edit: (manifest: JsonObject) => void,
): Map<string, SourceFile> {
  return editJson(source, 'harness.json', edit);
}

export function editPermissions(
  source: Map<string, SourceFile>,
  edit: (permissions: JsonObject) => void,
): Map<string, SourceFile> {
  return editJson(source, 'permissions.json', edit);
}

function editJson(
  source: Map<string, SourceFile>,
  path: string,
  edit: (value: JsonObject) => void,
): Map<string, SourceFile> {
  const current = source.get(path);
  if (current === undefined) throw new Error(`no ${path} in the sample`);
  const value: JsonObject = JSON.parse(new TextDecoder().decode(current.bytes));
  edit(value);
  const copy = new Map(source);
  copy.set(path, json(value));
  return copy;
}

/** The file entries of a part in a manifest being edited. */
export function entriesOf(manifest: JsonObject, part: 'root' | 'package'): JsonObject[] {
  const files = manifest.files as Record<string, JsonObject[]>;
  files[part] ??= [];
  return files[part];
}

export function intentOf(manifest: JsonObject, part: 'root' | 'package'): JsonObject {
  const intent = manifest.intent as Record<string, JsonObject>;
  intent[part] ??= {};
  return intent[part];
}
