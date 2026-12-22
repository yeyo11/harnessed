import type { HarnessManifest, Part, SourceFile } from '../../format/types.js';
import { createEnv } from '../../render/env.js';
import { type RenderedIntent, renderPart } from '../../render/part.js';
import { renderAdapters } from '../index.js';
import type { AdapterOutput } from '../types.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function file(text: string, executable = false): SourceFile {
  return { bytes: encoder.encode(text), executable, symlink: false };
}

export const HARNESS = 'public/web';

/** A harness whose intent uses every kind the adapters know, in both parts. */
export function fixtureManifest(): HarnessManifest {
  return {
    schema: 1,
    id: HARNESS,
    version: '1.0.0',
    summary: 'A web harness for the adapter tests',
    stacks: ['typescript'],
    engines: { harnessed: '>=0.1.0' },
    scope: 'both',
    intent: {
      root: {
        instructions: ['intent/instructions/root.md'],
        hooks: [
          { event: 'before-stop', script: 'intent/hooks/typecheck.sh', blocking: true },
          { event: 'session-start', script: 'intent/hooks/hello.sh', blocking: true },
        ],
        permissions: { deny: ['Bash(rm -rf *)', 'Read(./.env)'] },
      },
      package: {
        instructions: ['intent/instructions/package.md', 'intent/instructions/commands.md'],
        rules: ['intent/rules/tests.md', 'intent/rules/style.md'],
        skills: ['intent/skills/add-route'],
        agents: ['intent/agents/reviewer.md'],
        commands: ['intent/commands/release-notes.md'],
        hooks: [
          {
            event: 'after-edit',
            script: 'intent/hooks/format.sh',
            blocking: false,
            globs: ['src/**/*.{ts,tsx}'],
          },
          { event: 'before-shell', script: 'intent/hooks/guard-shell.sh', blocking: true },
        ],
        permissions: { allow: ['pnpm test'], deny: ['git push --force'] },
      },
    },
  };
}

export function fixtureSource(): Map<string, SourceFile> {
  return new Map<string, SourceFile>([
    [
      'intent/instructions/root.md',
      file('## Workspace\n\nRun `{{h:pm.run}} -r lint` from the root.\n'),
    ],
    [
      'intent/instructions/package.md',
      file('## {{h:package.name}}\n\nServer functions live in `src/server/`.\n'),
    ],
    ['intent/instructions/commands.md', file('\n\nTest with `{{h:pm.run}} test`.\n\n')],
    [
      'intent/rules/tests.md',
      file(
        '---\npaths:\n  - "src/**/*.test.ts"\n  - "src/**/*.test.tsx"\n---\n\nUse Testing Library queries by role.\n',
      ),
    ],
    ['intent/rules/style.md', file('Prefer named exports.\n')],
    [
      'intent/skills/add-route/SKILL.md',
      file(
        '---\nname: add-route\ndescription: Add a route with its loader and a test\nallowed-tools: Read, Edit, Bash(pnpm test)\n---\n\nRun `scripts/new-route.sh <name>`.\n',
      ),
    ],
    ['intent/skills/add-route/scripts/new-route.sh', file('#!/bin/sh\necho "$1"\n', true)],
    [
      'intent/agents/reviewer.md',
      file(
        '---\nname: reviewer\ndescription: Reviews a diff for missing tests\ntools: [Read, Grep]\ntier: deep\n---\n\nYou review diffs.\n',
      ),
    ],
    [
      'intent/commands/release-notes.md',
      file(
        '---\ndescription: Draft release notes\nargument-hint: <version>\n---\n\nDraft notes for $ARGUMENTS.\n',
      ),
    ],
    ['intent/hooks/typecheck.sh', file('#!/bin/sh\n{{h:pm.exec}} tsc --noEmit\n')],
    ['intent/hooks/hello.sh', file('echo hello\n')],
    ['intent/hooks/format.sh', file('{{h:pm.exec}} biome format --write "$1"\n')],
    ['intent/hooks/guard-shell.sh', file('exit 0\n')],
  ]);
}

export const WEB = { name: '@acme/web', path: 'apps/web', rootRel: '../..' };
export const ROOT_AS_PACKAGE = { name: 'acme', path: '.', rootRel: '.' };

export function renderIntent(
  part: Part,
  target: typeof WEB = WEB,
  source: Map<string, SourceFile> = fixtureSource(),
  manifest: HarnessManifest = fixtureManifest(),
): RenderedIntent {
  const env = createEnv({ part, params: {}, projectName: 'acme', pm: 'pnpm', target });
  const rendered = renderPart(source, manifest, env);
  if (rendered.issues.length > 0) {
    throw new Error(`fixture does not render: ${JSON.stringify(rendered.issues)}`);
  }
  return rendered.intent;
}

export function adapt(part: Part, target: typeof WEB = WEB): AdapterOutput {
  const at = part === 'root' ? '.' : target.path;
  return renderAdapters(renderIntent(part, target), { harness: HARNESS, part, target: at });
}

/** The output as a reviewable text: every write with its content, then warnings and issues. */
export function describeOutput(out: AdapterOutput): string {
  const lines: string[] = ['# writes', ''];
  for (const { claim, from } of out.writes) {
    switch (claim.mode) {
      case 'owned':
        lines.push(`== owned ${claim.path}${claim.executable ? ' (executable)' : ''}`);
        lines.push(`   from ${from.join(', ')}`);
        lines.push(decoder.decode(claim.content));
        break;
      case 'section':
        lines.push(`== section ${claim.file} ${claim.id}`);
        lines.push(`   from ${from.join(', ')}`);
        lines.push(claim.content);
        break;
      case 'keys':
        lines.push(`== keys ${claim.file} ${claim.pointer}`);
        lines.push(`   from ${from.join(', ')}`);
        lines.push(`${JSON.stringify(claim.value, null, 2)}\n`);
        break;
    }
  }
  lines.push('# warnings', '');
  for (const w of out.warnings) lines.push(`- ${w.adapter} ${w.item}: ${w.reason}`);
  lines.push('', '# issues', '');
  for (const i of out.issues) lines.push(`- ${i.code} ${i.item ?? ''}: ${i.message}`);
  return `${lines.join('\n')}\n`;
}
