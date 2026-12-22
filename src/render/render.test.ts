import { describe, expect, it } from 'vitest';
import { BUILT_INS } from '../format/placeholders.js';
import type { HarnessManifest, ParamSpec, Predicate } from '../format/types.js';
import {
  editManifest,
  entriesOf,
  file,
  intentOf,
  sampleSource,
} from '../validate/test-support/sample.js';
import { createEnv, PM_COMMANDS, type RenderEnv } from './env.js';
import { resolveParams } from './params.js';
import { renderPart } from './part.js';
import { evaluatePredicate } from './predicate.js';
import { fillTemplate, RENDERER_VERSION } from './template.js';

const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

function manifestOf(source: ReturnType<typeof sampleSource>): HarnessManifest {
  const data: unknown = JSON.parse(decode(source.get('harness.json')?.bytes ?? new Uint8Array()));
  return data as HarnessManifest;
}

const PACKAGE_TARGET = { name: '@acme/web', path: 'apps/web', rootRel: '../..' };

function env(overrides: Partial<Parameters<typeof createEnv>[0]> = {}): RenderEnv {
  return createEnv({
    part: 'package',
    params: { testRunner: 'vitest' },
    projectName: 'acme',
    pm: 'pnpm',
    target: PACKAGE_TARGET,
    ...overrides,
  });
}

describe('fillTemplate', () => {
  it('fills parameters and every built-in', () => {
    const out = fillTemplate(
      '{{h:project.name}} {{h:package.name}} {{h:package.path}} {{h:package.rootRel}} {{h:pm}} {{h:pm.run}} {{h:pm.exec}} {{h:testRunner}}',
      env(),
    );
    expect(out.issues).toEqual([]);
    expect(out.text).toBe('acme @acme/web apps/web ../.. pnpm pnpm pnpm exec vitest');
  });

  it('knows the commands of each package manager', () => {
    expect(PM_COMMANDS).toEqual({
      pnpm: { run: 'pnpm', exec: 'pnpm exec' },
      npm: { run: 'npm run', exec: 'npm exec --' },
      yarn: { run: 'yarn', exec: 'yarn exec' },
      bun: { run: 'bun run', exec: 'bunx' },
    });
    expect(fillTemplate('{{h:pm.run}} test', env({ pm: 'npm' })).text).toBe('npm run test');
  });

  it('writes booleans and integers as text', () => {
    const e = env({ params: { ci: true, retries: 3 } });
    expect(fillTemplate('{{h:ci}}/{{h:retries}}', e).text).toBe('true/3');
  });

  it('copies everything that is not a {{h:…}} token exactly as it is', () => {
    const text =
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub expression is the point of the test
      'if: ${{ github.ref == \'main\' }}\n<div style={{ color: "red" }}>{{ name }}</div>\n{{#each x}}{{h}}{{/each}}\n{{H:project.name}} {{ h:project.name }}';
    const out = fillTemplate(text, env());
    expect(out.issues).toEqual([]);
    expect(out.text).toBe(text);
  });

  it('does not expand a token that an answer contains', () => {
    const out = fillTemplate('{{h:testRunner}}', env({ params: { testRunner: '{{h:pm}}' } }));
    expect(out.text).toBe('{{h:pm}}');
  });

  it('is an error to name something that does not exist', () => {
    const out = fillTemplate('a {{h:nope}} b', env(), 'files/package/x');
    expect(out.issues).toEqual([
      expect.objectContaining({ code: 'unknown-placeholder', file: 'files/package/x' }),
    ]);
  });

  it('is an error to leave a token malformed', () => {
    for (const bad of ['{{h:}}', '{{h:a b}}', '{{h:pm', '{{h:1x}}']) {
      expect(fillTemplate(bad, env()).issues[0]?.code).toBe('malformed-placeholder');
    }
  });

  it('refuses package built-ins in the root part and pm when it is unknown', () => {
    const root = createEnv({ part: 'root', params: {}, projectName: 'acme', pm: 'pnpm' });
    for (const name of ['package.name', 'package.path', 'package.rootRel']) {
      const out = fillTemplate(`{{h:${name}}}`, root);
      expect(out.issues[0]?.code).toBe('unavailable-builtin');
      expect(out.issues[0]?.message).toContain('root part');
    }
    const noPm = fillTemplate('{{h:pm.run}}', env({ pm: undefined }));
    expect(noPm.issues[0]?.code).toBe('unavailable-builtin');
    expect(noPm.issues[0]?.message).toContain('package manager');
    expect(
      fillTemplate('{{h:package.name}}', env({ target: undefined })).issues[0]?.message,
    ).toContain('needs a target');
  });

  it('has a value for every built-in in a package part', () => {
    const e = env();
    for (const name of BUILT_INS) expect(e.builtins[name], name).toBeDefined();
  });

  it('is versioned', () => {
    expect(RENDERER_VERSION).toBe(1);
  });
});

describe('resolveParams', () => {
  const specs: Record<string, ParamSpec> = {
    runner: { type: 'string', enum: ['vitest', 'jest'], default: 'vitest', description: 'r' },
    name: { type: 'string', pattern: '^[a-z]+$', maxLength: 5, default: 'abc', description: 'n' },
    ci: { type: 'boolean', default: true, description: 'c' },
    retries: { type: 'integer', minimum: 1, maximum: 5, default: 2, description: 'r' },
  };

  it('takes the default for what nobody answered and says so', () => {
    const out = resolveParams(specs, { runner: 'jest' });
    expect(out.issues).toEqual([]);
    expect(out.values).toEqual({ runner: 'jest', name: 'abc', ci: true, retries: 2 });
    expect(out.defaulted).toEqual(['ci', 'name', 'retries']);
  });

  it('refuses an answer of the wrong type, outside the enum, pattern or range', () => {
    const answers = { runner: 'mocha', name: 'TOOLONG', ci: 'yes', retries: 9 };
    const out = resolveParams(specs, answers);
    expect(out.issues.map((i) => i.file)).toEqual(['ci', 'name', 'retries', 'runner']);
    expect(out.issues.every((i) => i.code === 'bad-answer')).toBe(true);
    expect(resolveParams(specs, { retries: 1.5 }).issues).toHaveLength(1);
  });

  it('refuses an answer for a parameter that is not declared, built-ins too', () => {
    const out = resolveParams(specs, { pm: 'npm', typo: 'x' });
    expect(out.issues.map((i) => [i.code, i.file])).toEqual([
      ['unknown-answer', 'pm'],
      ['unknown-answer', 'typo'],
    ]);
    expect(out.issues[0]?.message).toContain('built-in');
  });

  it('refuses hidden text and line breaks in an answer', () => {
    const free: Record<string, ParamSpec> = {
      title: { type: 'string', default: 'x', description: 't' },
    };
    for (const value of ['a​b', 'a‮b', 'a\u{e0041}b', 'a\nb', 'a\u0007b', '﻿x']) {
      const out = resolveParams(free, { title: value });
      expect(out.issues[0]?.code, JSON.stringify(value)).toBe('bad-answer');
      expect(out.values).toEqual({});
    }
    expect(resolveParams(free, { title: 'plain text, with punctuation' }).issues).toEqual([]);
  });

  it('allows a joined emoji in an answer', () => {
    const free: Record<string, ParamSpec> = {
      title: { type: 'string', default: 'x', description: 't' },
    };
    expect(resolveParams(free, { title: '👨‍👩‍👧' }).issues).toEqual([]);
  });

  it('has no values without specs', () => {
    expect(resolveParams(undefined, {})).toEqual({ values: {}, defaulted: [], issues: [] });
  });
});

describe('evaluatePredicate', () => {
  const e = env({
    params: { ci: 'github', strict: true },
    detected: new Set(['biome']),
    pm: 'pnpm',
  });
  const holds = (p: Predicate): boolean => evaluatePredicate(p, e);

  it('compares a parameter by type and value', () => {
    expect(holds({ param: 'ci', equals: 'github' })).toBe(true);
    expect(holds({ param: 'ci', equals: 'gitlab' })).toBe(false);
    expect(holds({ param: 'strict', equals: true })).toBe(true);
    expect(holds({ param: 'strict', equals: 'true' })).toBe(false);
  });

  it('asks about detected tools and the package manager', () => {
    expect(holds({ detected: 'biome' })).toBe(true);
    expect(holds({ detected: 'eslint' })).toBe(false);
    expect(holds({ pm: 'pnpm' })).toBe(true);
    expect(holds({ pm: 'npm' })).toBe(false);
    expect(evaluatePredicate({ pm: 'pnpm' }, env({ pm: undefined }))).toBe(false);
  });

  it('combines with all, any and not', () => {
    expect(holds({ all: [{ pm: 'pnpm' }, { detected: 'biome' }] })).toBe(true);
    expect(holds({ all: [{ pm: 'pnpm' }, { detected: 'eslint' }] })).toBe(false);
    expect(holds({ any: [{ pm: 'npm' }, { detected: 'biome' }] })).toBe(true);
    expect(holds({ any: [] })).toBe(false);
    expect(holds({ all: [] })).toBe(true);
    expect(holds({ not: { detected: 'biome' } })).toBe(false);
    expect(holds({ not: { not: { detected: 'biome' } } })).toBe(true);
  });

  it('refuses a name that does not exist rather than reading it as false', () => {
    expect(() => holds({ param: 'missing', equals: 1 })).toThrow(/parameter "missing"/);
    expect(() => holds({ detected: 'bimoe' })).toThrow(/"bimoe"/);
    expect(() => holds({ not: { param: 'missing', equals: 1 } })).toThrow();
  });
});

describe('renderPart', () => {
  it('renders the package part at its target', () => {
    const source = sampleSource();
    const out = renderPart(source, manifestOf(source), env());
    expect(out.issues).toEqual([]);
    expect(out.files.map((f) => [f.destination, f.mode])).toEqual([
      ['apps/web/biome.json', 'extends'],
      ['apps/web/src/App.test.tsx', 'seed'],
    ]);
    const test = out.files.find((f) => f.path === 'src/App.test.tsx');
    expect(decode(test?.bytes ?? new Uint8Array())).toContain('renders @acme/web');
    expect(test?.hash).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it('carries the stub of an extends entry', () => {
    const source = sampleSource();
    const out = renderPart(source, manifestOf(source), env());
    const base = out.files.find((f) => f.path === 'biome.json');
    expect(base?.stub?.destination).toBe('apps/web/biome.stub.json');
    expect(decode(base?.stub?.bytes ?? new Uint8Array())).toContain('extends');
  });

  it('renders the root part at the repository root, with templates filled', () => {
    const source = sampleSource();
    const root = createEnv({
      part: 'root',
      params: { testRunner: 'vitest' },
      projectName: 'acme',
      pm: 'npm',
    });
    const out = renderPart(source, manifestOf(source), root);
    expect(out.issues).toEqual([]);
    expect(out.files.map((f) => f.destination)).toEqual([
      '.github/workflows/ci.yml',
      '.gitignore',
      'package.json',
    ]);
    const ci = decode(out.files[0]?.bytes ?? new Uint8Array());
    expect(ci).toContain('run: npm install --frozen-lockfile');
    expect(ci).toContain('run: npm run lint');
  });

  it('copies a file that is not a template as it is, placeholders included', () => {
    const source = sampleSource();
    source.set('files/root/.gitignore', file('{{h:pm}}\n'));
    const root = createEnv({ part: 'root', params: {}, projectName: 'acme', pm: 'npm' });
    const out = renderPart(source, manifestOf(source), root);
    expect(decode(out.files.find((f) => f.path === '.gitignore')?.bytes ?? new Uint8Array())).toBe(
      '{{h:pm}}\n',
    );
  });

  it('skips an entry whose when is false, and says which', () => {
    const source = sampleSource();
    const out = renderPart(source, manifestOf(source), env({ params: { testRunner: 'jest' } }));
    expect(out.issues).toEqual([]);
    expect(out.skipped).toEqual(['src/App.test.tsx']);
    expect(out.files.map((f) => f.path)).toEqual(['biome.json']);
  });

  it('is an issue when a when names a parameter that does not exist, and not a skip', () => {
    const source = editManifest(sampleSource(), (m) => {
      const entry = entriesOf(m, 'package')[1];
      if (entry) entry.when = { param: 'ghost', equals: 'x' };
    });
    const out = renderPart(source, manifestOf(source), env());
    expect(out.issues.map((i) => i.code)).toEqual(['bad-predicate']);
    expect(out.skipped).toEqual([]);
  });

  it('keeps the executable bit and any declaration of it', () => {
    const source = sampleSource();
    source.set('files/root/.gitignore', file('x\n', true));
    const root = createEnv({ part: 'root', params: {}, projectName: 'a', pm: 'pnpm' });
    const out = renderPart(source, manifestOf(source), root);
    expect(out.files.find((f) => f.path === '.gitignore')?.executable).toBe(true);
    expect(out.files.find((f) => f.path === 'package.json')?.executable).toBe(false);
  });

  it('refuses hidden text in what it renders, template or not', () => {
    const source = sampleSource();
    source.set('files/root/.gitignore', file('dist/​\n'));
    const out = renderPart(
      source,
      manifestOf(source),
      createEnv({ part: 'root', params: {}, projectName: 'a', pm: 'pnpm' }),
    );
    expect(out.issues[0]).toMatchObject({ code: 'hidden-text', file: 'files/root/.gitignore' });
    expect(out.issues[0]?.message).toContain('U+200B');
    expect(out.files.map((f) => f.path)).not.toContain('.gitignore');
  });

  it('refuses hidden text that an answer brings in through a template', () => {
    const source = sampleSource();
    const out = renderPart(
      source,
      manifestOf(source),
      env({ params: { testRunner: 'vitest' }, target: { ...PACKAGE_TARGET, name: 'web‮' } }),
    );
    expect(out.issues.map((i) => i.code)).toEqual(['hidden-text']);
  });

  it('reports a missing file, a symbolic link and a binary template', () => {
    const source = sampleSource();
    source.delete('files/package/biome.json');
    source.set('files/package/src/App.test.tsx', {
      bytes: new Uint8Array([0, 1]),
      executable: false,
      symlink: false,
    });
    const out = renderPart(source, manifestOf(source), env());
    expect(out.issues.map((i) => i.code).sort()).toEqual(['missing-file', 'not-text']);

    const linked = sampleSource();
    linked.set('files/package/biome.json', {
      bytes: new Uint8Array(),
      executable: false,
      symlink: true,
    });
    expect(renderPart(linked, manifestOf(linked), env()).issues[0]?.message).toContain(
      'symbolic link',
    );
  });

  it('copies a binary file that is not a template', () => {
    const source = editManifest(sampleSource(), (m) => {
      entriesOf(m, 'package').push({ path: 'logo.png', mode: 'seed' });
    });
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]);
    source.set('files/package/logo.png', file(png));
    const out = renderPart(source, manifestOf(source), env());
    expect(out.issues).toEqual([]);
    expect(out.files.find((f) => f.path === 'logo.png')?.bytes).toEqual(png);
  });

  it('is deterministic', () => {
    const source = sampleSource();
    const a = renderPart(source, manifestOf(source), env());
    const b = renderPart(source, manifestOf(source), env());
    expect(a.files.map((f) => f.hash)).toEqual(b.files.map((f) => f.hash));
  });

  describe('intent', () => {
    it('fills the instructions, rules, skills and permissions of the part', () => {
      const source = sampleSource();
      const out = renderPart(source, manifestOf(source), env());
      expect(out.issues).toEqual([]);
      expect(out.intent.instructions.map((b) => b.path)).toEqual([
        'intent/instructions/package.md',
      ]);
      expect(out.intent.rules[0]?.text).toContain('Testing Library');
      expect(out.intent.skills.map((s) => [s.name, s.files.map((f) => f.path)])).toEqual([
        ['add-route', ['intent/skills/add-route/SKILL.md']],
      ]);
      expect(out.intent.permissions).toEqual({
        allow: ['Bash(pnpm test)'],
        deny: ['Bash(rm -rf *)'],
      });
    });

    it('fills placeholders in instructions and carries hooks with their script', () => {
      const source = sampleSource();
      const root = createEnv({ part: 'root', params: {}, projectName: 'a', pm: 'bun' });
      const out = renderPart(source, manifestOf(source), root);
      expect(out.issues).toEqual([]);
      expect(out.intent.instructions[0]?.text).toContain('Run `bun run lint`');
      expect(out.intent.hooks).toHaveLength(1);
      expect(out.intent.hooks[0]?.hook.event).toBe('before-stop');
      expect(out.intent.hooks[0]?.script.executable).toBe(true);
    });

    it('drops a hook whose when is false', () => {
      const source = editManifest(sampleSource(), (m) => {
        const hooks = intentOf(m, 'root').hooks as Record<string, unknown>[];
        const hook = hooks[0];
        if (hook) hook.when = { pm: 'npm' };
      });
      const root = createEnv({ part: 'root', params: {}, projectName: 'a', pm: 'pnpm' });
      expect(renderPart(source, manifestOf(source), root).intent.hooks).toEqual([]);
    });

    it('refuses an unknown placeholder and hidden text in the intent', () => {
      const source = sampleSource();
      source.set('intent/instructions/package.md', file('Use {{h:unknown}}.\n'));
      source.set('intent/rules/tests.md', file('---\npaths: []\n---\nhidden⁦\n'));
      const out = renderPart(source, manifestOf(source), env());
      expect(out.issues.map((i) => i.code).sort()).toEqual(['hidden-text', 'unknown-placeholder']);
    });
  });
});
