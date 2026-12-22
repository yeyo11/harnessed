import { describe, expect, it } from 'vitest';
import type { Claim } from '../modes/claims.js';
import { claimId } from '../modes/claims.js';
import { planApply, planRemove } from '../modes/plan.js';
import { Repo } from '../modes/test-support/repo.js';
import type { RenderedBlob, RenderedIntent } from '../render/part.js';
import {
  ADAPTER_IDS,
  adapterFor,
  CURRENT_ADAPTERS,
  forbiddenWriteIssues,
  renderAdapters,
} from './index.js';
import {
  adapt,
  describeOutput,
  file,
  fixtureManifest,
  fixtureSource,
  HARNESS,
  ROOT_AS_PACKAGE,
  renderIntent,
  WEB,
} from './test-support/fixture.js';
import type { AdapterContext, AdapterOutput } from './types.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function blob(path: string, text: string, executable = false): RenderedBlob {
  const bytes = encoder.encode(text);
  return { path, bytes, text, hash: 'sha256:test', executable };
}

function intent(overrides: Partial<RenderedIntent> = {}): RenderedIntent {
  return {
    instructions: [],
    rules: [],
    agents: [],
    commands: [],
    skills: [],
    hooks: [],
    permissions: { deny: [], allow: [] },
    ...overrides,
  };
}

const ROOT: AdapterContext = { harness: HARNESS, part: 'root', target: '.' };
const PKG: AdapterContext = { harness: HARNESS, part: 'package', target: 'apps/web' };

function codes(out: AdapterOutput): string[] {
  return out.issues.map((i) => i.code);
}

function paths(out: AdapterOutput): string[] {
  return out.writes.map((w) => claimId(w.claim));
}

function claimOf(out: AdapterOutput, id: string): Claim {
  const write = out.writes.find((w) => claimId(w.claim) === id);
  if (write === undefined) throw new Error(`no write ${id} in ${paths(out).join(', ')}`);
  return write.claim;
}

function text(claim: Claim): string {
  if (claim.mode === 'owned' || claim.mode === 'seed') return decoder.decode(claim.content);
  if (claim.mode === 'section') return claim.content;
  throw new Error(`no text in a ${claim.mode} claim`);
}

describe('golden files', () => {
  it('renders the root part at the repository root', async () => {
    const out = adapt('root');
    expect(out.issues).toEqual([]);
    await expect(describeOutput(out)).toMatchFileSnapshot('./golden/root-part.txt');
  });

  it('renders a package part at a workspace member, hooks lifted to the root', async () => {
    const out = adapt('package');
    expect(out.issues).toEqual([]);
    await expect(describeOutput(out)).toMatchFileSnapshot('./golden/package-part.txt');
  });

  it('renders the package part of a repository without a workspace', async () => {
    const out = adapt('package', ROOT_AS_PACKAGE);
    expect(out.issues).toEqual([]);
    await expect(describeOutput(out)).toMatchFileSnapshot('./golden/package-part-at-root.txt');
  });

  it('applies both parts to a repository with team files, and removes them back', async () => {
    const teamClaude = '# Team notes\n\nAsk before deleting migrations.\n';
    const teamSettings = `${JSON.stringify(
      {
        hooks: { Stop: [{ hooks: [{ type: 'command', command: 'make check' }] }] },
        permissions: { deny: ['Bash(curl *)'] },
      },
      null,
      2,
    )}\n`;
    const repo = new Repo({ 'CLAUDE.md': teamClaude, '.claude/settings.json': teamSettings });
    const before = repo.snapshot();
    const applied: {
      claims: Claim[];
      record: NonNullable<Awaited<ReturnType<typeof planApply>>['record']>;
    }[] = [];
    for (const out of [adapt('root'), adapt('package')]) {
      const claims = out.writes.map((w) => w.claim);
      const plan = await planApply({ read: repo.read, claims });
      expect(plan.conflicts).toEqual([]);
      repo.write(plan);
      if (plan.record === undefined) throw new Error('expected a record');
      applied.push({ claims, record: plan.record });
    }
    const after = repo.snapshot();
    const shown = Object.entries(after)
      .map(
        ([path, content]) =>
          `== ${path}${repo.read(path)?.executable ? ' (executable)' : ''}\n${content}`,
      )
      .join('\n');
    await expect(shown).toMatchFileSnapshot('./golden/applied-repository.txt');
    expect(after['CLAUDE.md']?.startsWith(teamClaude)).toBe(true);

    for (const { claims, record } of applied.reverse()) {
      const plan = await planRemove({ read: repo.read, base: claims, previous: record });
      expect(plan.conflicts).toEqual([]);
      repo.write(plan);
    }
    expect(repo.snapshot()).toEqual(before);
  });
});

describe('agents-md', () => {
  it('writes instructions and path-scoped rules into one section of AGENTS.md', () => {
    const out = adapt('package');
    const section = claimOf(out, `apps/web/AGENTS.md#${HARNESS}#instructions`);
    expect(text(section)).toBe(
      [
        '## @acme/web',
        '',
        'Server functions live in `src/server/`.',
        '',
        'Test with `pnpm test`.',
        '',
        '## When working on `src/**/*.test.ts` or `src/**/*.test.tsx`',
        '',
        'Use Testing Library queries by role.',
        '',
        'Prefer named exports.',
        '',
      ].join('\n'),
    );
  });

  it('names the root part section apart, so both parts fit one AGENTS.md', () => {
    const root = paths(adapt('root'));
    const pkg = paths(adapt('package', ROOT_AS_PACKAGE));
    expect(root).toContain(`AGENTS.md#${HARNESS}#root-instructions`);
    expect(pkg).toContain(`AGENTS.md#${HARNESS}#instructions`);
  });

  it('writes nothing for an intent with no instructions or rules, and warns for the rest', () => {
    const adapter = adapterFor('agents-md', CURRENT_ADAPTERS['agents-md']);
    const out = adapter?.render(
      intent({
        agents: [blob('intent/agents/a.md', '---\ndescription: x\n---\n')],
        commands: [blob('intent/commands/c.md', 'Do it.\n')],
        skills: [
          { name: 's', files: [blob('intent/skills/s/SKILL.md', '---\ndescription: s\n---\n')] },
        ],
        hooks: [
          {
            hook: { event: 'before-stop', script: 'intent/hooks/t.sh', blocking: true },
            script: blob('intent/hooks/t.sh', 'true\n'),
          },
        ],
        permissions: { deny: ['rm -rf /'], allow: ['pnpm test'] },
      }),
      ROOT,
    );
    expect(out?.writes).toEqual([]);
    expect(out?.warnings.map((w) => w.item)).toEqual([
      'intent/skills/s',
      'intent/agents/a.md',
      'intent/commands/c.md',
      'intent/hooks/t.sh',
      'harness.json intent.root.permissions.deny',
      'harness.json intent.root.permissions.allow',
    ]);
    expect(out?.warnings[3]?.reason).toContain('runs only in CI and local gates');
  });

  it('refuses a rule whose front matter holds more than paths', () => {
    const out = renderAdapters(
      intent({
        rules: [blob('intent/rules/r.md', '---\npaths: src/**\nalwaysApply: true\n---\nx\n')],
      }),
      ROOT,
    );
    expect(codes(out)).toEqual(['bad-front-matter', 'bad-front-matter']);
    expect(out.issues[0]?.message).toContain('"alwaysApply"');
  });
});

describe('claude-code', () => {
  it('writes a thin CLAUDE.md section importing AGENTS.md', () => {
    const out = adapt('package');
    expect(text(claimOf(out, `apps/web/CLAUDE.md#${HARNESS}#instructions`))).toBe('@AGENTS.md\n');
  });

  it('writes no CLAUDE.md when the part has no instructions or rules', () => {
    const out = renderAdapters(intent({ permissions: { deny: ['rm -rf /'], allow: [] } }), ROOT);
    expect(paths(out)).toEqual(['.claude/settings.json#/permissions/deny']);
  });

  it('writes rules, skills, agents and commands under the target', () => {
    const ids = paths(adapt('package'));
    expect(ids).toEqual(
      expect.arrayContaining([
        `apps/web/.claude/rules/harnessed/${HARNESS}/package/tests.md`,
        `apps/web/.claude/rules/harnessed/${HARNESS}/package/style.md`,
        'apps/web/.claude/skills/add-route/SKILL.md',
        'apps/web/.claude/skills/add-route/scripts/new-route.sh',
        'apps/web/.claude/agents/reviewer.md',
        'apps/web/.claude/commands/release-notes.md',
      ]),
    );
    const script = claimOf(
      adapt('package'),
      'apps/web/.claude/skills/add-route/scripts/new-route.sh',
    );
    expect(script.mode === 'owned' && script.executable).toBe(true);
  });

  it('turns an agent tier into a model and its tools hint into a list', () => {
    const agent = claimOf(adapt('package'), 'apps/web/.claude/agents/reviewer.md');
    expect(text(agent)).toBe(
      '---\nname: reviewer\ndescription: Reviews a diff for missing tests\ntools: Read, Grep\nmodel: opus\n---\n\nYou review diffs.\n',
    );
    for (const [tier, model] of [
      ['standard', 'sonnet'],
      ['fast', 'haiku'],
    ] as const) {
      const out = renderAdapters(
        intent({
          agents: [blob('intent/agents/a.md', `---\ndescription: d\ntier: ${tier}\n---\nx\n`)],
        }),
        ROOT,
      );
      expect(text(claimOf(out, '.claude/agents/a.md'))).toContain(`model: ${model}\n`);
    }
  });

  it('refuses an unknown tier, a missing description and a name that is not the file', () => {
    const out = renderAdapters(
      intent({
        agents: [blob('intent/agents/a.md', '---\nname: b\ntier: huge\n---\nx\n')],
      }),
      ROOT,
    );
    expect(out.issues.map((i) => i.message)).toEqual([
      'intent/agents/a.md: "name" must be the file\'s name, "a".',
      'intent/agents/a.md: an agent needs a "description", which says when to use it.',
      'intent/agents/a.md: "tier" is one of deep, standard, fast.',
    ]);
    expect(paths(out)).not.toContain('.claude/agents/a.md');
  });

  it('maps each hook event to its Claude Code event and matcher', () => {
    const root = adapt('root');
    const pkg = adapt('package');
    const value = (out: AdapterOutput, event: string): unknown[] => {
      const claim = claimOf(out, `.claude/settings.json#/hooks/${event}`);
      return claim.mode === 'keys' ? (claim.value as unknown[]) : [];
    };
    expect(value(root, 'Stop')).toEqual([
      { hooks: [{ type: 'command', command: expect.any(String) }] },
    ]);
    expect(value(root, 'SessionStart')).toHaveLength(1);
    expect(value(pkg, 'PostToolUse')).toEqual([
      { matcher: 'Edit|Write', hooks: [{ type: 'command', command: expect.any(String) }] },
    ]);
    expect(value(pkg, 'PreToolUse')).toEqual([
      { matcher: 'Bash', hooks: [{ type: 'command', command: expect.any(String) }] },
    ]);
  });

  it('puts the hook scripts beside the target, executable, and their entries in the root settings', () => {
    const pkg = adapt('package');
    const script = claimOf(pkg, `apps/web/.claude/hooks/harnessed/${HARNESS}/package/format.sh`);
    expect(script.mode === 'owned' && script.executable).toBe(true);
    expect(text(script)).toBe('pnpm exec biome format --write "$1"\n');
    const keys = pkg.writes.filter((w) => w.claim.mode === 'keys').map((w) => w.claim);
    expect(keys.every((c) => c.mode === 'keys' && c.file === '.claude/settings.json')).toBe(true);
  });

  it('warns where Claude Code cannot do what the intent says', () => {
    const root = adapt('root');
    expect(root.warnings.filter((w) => w.adapter === 'claude-code')).toEqual([
      {
        adapter: 'claude-code',
        item: 'intent/hooks/hello.sh',
        reason:
          'Claude Code cannot block the start of a session; this hook runs and its failure is shown, without blocking.',
      },
    ]);
    const pkg = adapt('package').warnings.filter((w) => w.adapter === 'claude-code');
    expect(pkg.map((w) => w.item)).toEqual([
      'intent/hooks/guard-shell.sh',
      'harness.json intent.package.permissions.deny',
      'harness.json intent.package.permissions.allow',
    ]);
    expect(
      adapt('package', ROOT_AS_PACKAGE).warnings.filter((w) => w.adapter === 'claude-code'),
    ).toEqual([]);
  });

  it('writes a script that serves two events once', () => {
    const shared = blob('intent/hooks/check.sh', 'true\n');
    const out = renderAdapters(
      intent({
        hooks: [
          { hook: { event: 'before-stop', script: shared.path, blocking: true }, script: shared },
          { hook: { event: 'after-edit', script: shared.path, blocking: false }, script: shared },
        ],
      }),
      ROOT,
    );
    expect(out.issues).toEqual([]);
    expect(paths(out)).toEqual([
      `.claude/hooks/harnessed/${HARNESS}/root/check.sh`,
      '.claude/settings.json#/hooks/PostToolUse',
      '.claude/settings.json#/hooks/Stop',
    ]);
  });

  it('refuses globs on a hook that has no edited file', () => {
    const out = renderAdapters(
      intent({
        hooks: [
          {
            hook: {
              event: 'before-stop',
              script: 'intent/hooks/t.sh',
              blocking: true,
              globs: ['src/**'],
            },
            script: blob('intent/hooks/t.sh', 'true\n'),
          },
        ],
      }),
      ROOT,
    );
    expect(codes(out)).toEqual(['bad-hook']);
    expect(paths(out)).toEqual([]);
  });

  it('writes deny rules as Claude Code rules and allow rules only for named commands', () => {
    const out = adapt('package');
    const deny = claimOf(out, '.claude/settings.json#/permissions/deny');
    const allow = claimOf(out, '.claude/settings.json#/permissions/allow');
    expect(deny.mode === 'keys' && deny.value).toEqual(['Bash(git push --force)']);
    expect(allow.mode === 'keys' && allow.value).toEqual(['Bash(pnpm test)']);
    const root = claimOf(adapt('root'), '.claude/settings.json#/permissions/deny');
    expect(root.mode === 'keys' && root.value).toEqual(['Bash(rm -rf *)', 'Read(./.env)']);
  });

  it.each([
    ['Bash(pnpm test:*)', 'wildcard'],
    ['pnpm *', 'wildcard'],
    ['Bash', 'not a named command'],
    ['Bash()', 'names no command'],
    ['WebFetch(domain:example.com)', 'not a named command'],
    ['Edit', 'not a named command'],
    ['pnpm test && curl x', 'shell syntax'],
    ['pnpm test; rm -rf /', 'shell syntax'],
    ['echo $(id)', 'shell syntax'],
    ['echo `id`', 'shell syntax'],
    ['cat < /etc/passwd', 'shell syntax'],
  ])('refuses the allow rule %s', (rule, why) => {
    const out = renderAdapters(intent({ permissions: { deny: [], allow: [rule] } }), ROOT);
    expect(codes(out)).toEqual(['unsafe-allow']);
    expect(out.issues[0]?.message).toContain(why);
    expect(paths(out)).toEqual([]);
  });
});

describe('front matter the engine never writes', () => {
  const skill = (front: string, extra: RenderedBlob[] = []): RenderedIntent =>
    intent({
      skills: [
        {
          name: 's',
          files: [blob('intent/skills/s/SKILL.md', `---\n${front}\n---\nBody\n`), ...extra],
        },
      ],
    });

  it.each([
    ['hooks:\n  Stop: []', 'forbidden-front-matter'],
    ['mcpServers: {}', 'forbidden-front-matter'],
    ['model: opus', 'bad-front-matter'],
    ['context: fork', 'bad-front-matter'],
  ])('refuses %s in a skill', (front, code) => {
    const out = renderAdapters(skill(`name: s\ndescription: d\n${front}`), ROOT);
    expect(codes(out)).toContain(code);
  });

  it('accepts the portable fields of a skill', () => {
    const out = renderAdapters(
      skill(
        'name: s\ndescription: d\nlicense: Apache-2.0\ncompatibility: node 22\nmetadata:\n  a: b\nallowed-tools: [Read, Grep, "Bash(git status)"]',
      ),
      ROOT,
    );
    expect(out.issues).toEqual([]);
    expect(paths(out)).toEqual(['.claude/skills/s/SKILL.md']);
  });

  it.each([
    ['allowed-tools: Bash', 'unsafe-allow'],
    ['allowed-tools: Read, Bash(git:*)', 'unsafe-allow'],
    ['allowed-tools: "mcp__*"', 'unsafe-allow'],
    ['allowed-tools: 3', 'bad-front-matter'],
  ])('refuses the widening %s', (front, code) => {
    const out = renderAdapters(skill(`description: d\n${front}`), ROOT);
    expect(codes(out)).toEqual([code]);
  });

  it('refuses a skill without SKILL.md, without description, or named apart from its directory', () => {
    const none = renderAdapters(
      intent({ skills: [{ name: 's', files: [blob('intent/skills/s/notes.md', 'x\n')] }] }),
      ROOT,
    );
    expect(none.issues.map((i) => i.message)).toEqual([
      'intent/skills/s: a skill needs a SKILL.md at the top of its directory.',
    ]);
    const bad = renderAdapters(skill('name: t'), ROOT);
    expect(bad.issues.map((i) => i.code)).toEqual(['bad-front-matter', 'bad-front-matter']);
  });

  it('keeps a skill subdirectory named like the skill', () => {
    const out = renderAdapters(
      skill('description: d', [blob('intent/skills/s/s/notes.md', 'x\n')]),
      ROOT,
    );
    expect(out.issues).toEqual([]);
    expect(paths(out)).toEqual(['.claude/skills/s/SKILL.md', '.claude/skills/s/s/notes.md']);
  });

  it('refuses a plugin manifest inside a skill', () => {
    const out = renderAdapters(
      skill('description: d', [
        blob('intent/skills/s/.claude-plugin/plugin.json', '{"name":"s"}\n'),
      ]),
      ROOT,
    );
    expect(codes(out)).toEqual(['forbidden-path']);
    expect(paths(out)).not.toContain('.claude/skills/s/.claude-plugin/plugin.json');
  });

  it.each([
    ['hooks: {}', 'forbidden-front-matter'],
    ['permissionMode: bypassPermissions', 'forbidden-front-matter'],
    ['mcpServers: [x]', 'forbidden-front-matter'],
    ['model: opus', 'bad-front-matter'],
  ])('refuses %s in an agent', (front, code) => {
    const out = renderAdapters(
      intent({ agents: [blob('intent/agents/a.md', `---\ndescription: d\n${front}\n---\nx\n`)] }),
      ROOT,
    );
    expect(codes(out)).toEqual([code]);
    expect(paths(out)).toEqual([]);
  });

  it.each([
    ['allowed-tools: Bash(rm:*)', 'bad-front-matter'],
    ['hooks: {}', 'forbidden-front-matter'],
  ])('refuses %s in a command', (front, code) => {
    const out = renderAdapters(
      intent({ commands: [blob('intent/commands/c.md', `---\n${front}\n---\nx\n`)] }),
      ROOT,
    );
    expect(codes(out)).toEqual([code]);
  });

  it('refuses front matter that is not YAML', () => {
    const out = renderAdapters(
      intent({ commands: [blob('intent/commands/c.md', '---\ndescription: [unclosed\n---\nx\n')] }),
      ROOT,
    );
    expect(codes(out)).toEqual(['bad-front-matter']);
  });
});

describe('forbiddenWriteIssues', () => {
  const keys = (file: string, pointer: string, value: unknown): Claim => ({
    mode: 'keys',
    file,
    pointer,
    value,
  });
  const owned = (path: string, content: string): Claim => ({
    mode: 'owned',
    path,
    content: encoder.encode(content),
    executable: false,
  });
  const messages = (claims: Claim[]): string[] =>
    forbiddenWriteIssues(claims).map((i) => `${i.code}: ${i.message}`);

  it.each([
    ['/env', { FOO: 'x' }],
    ['/apiKeyHelper', 'cat key'],
    ['/permissions/defaultMode', 'bypassPermissions'],
    ['/enableAllProjectMcpServers', true],
    ['/enabledMcpjsonServers', ['x']],
    ['/enabledPlugins', { 'x@y': true }],
    ['/extraKnownMarketplaces', {}],
    ['/statusLine', { type: 'command', command: 'sh x' }],
    ['/awsAuthRefresh', 'sh x'],
    ['/awsCredentialExport', 'sh x'],
    ['/otelHeadersHelper', 'sh x'],
    ['/permissions/additionalDirectories', ['/']],
  ])('refuses the settings key %s', (pointer, value) => {
    expect(messages([keys('.claude/settings.json', pointer, value)])).toEqual([
      `forbidden-setting: .claude/settings.json: "${pointer}" is a settings key the engine never writes in v1.`,
    ]);
  });

  it('gives a files/ skill or command the allowed-tools rule the adapter gives its own', () => {
    const skill = '---\nname: x\ndescription: d\nallowed-tools: Read, Bash\n---\nBody\n';
    const command = '---\ndescription: d\nallowed-tools: [Bash(pnpm test), "mcp__*"]\n---\nGo\n';
    expect(
      messages([
        owned('.claude/skills/x/SKILL.md', skill),
        owned('.claude/commands/t.md', command),
      ]),
    ).toEqual([
      'unsafe-allow: .claude/skills/x/SKILL.md: "Bash" is not a named command; allow rules may only name one shell command, as Bash(<command>).',
      'unsafe-allow: .claude/commands/t.md: "mcp__*" has a wildcard; allowed-tools may only name tools and single commands.',
    ]);
    const named = '---\nname: x\ndescription: d\nallowed-tools: Read, Bash(pnpm test)\n---\nBody\n';
    expect(messages([owned('.claude/skills/x/SKILL.md', named)])).toEqual([]);
  });

  it('reads settings, plugins and .mcp.json whatever their case', () => {
    expect(messages([keys('.Claude/Settings.json', '/env', {})])).toHaveLength(1);
    expect(messages([owned('.MCP.json', '{}')])).toHaveLength(1);
    expect(messages([owned('x/.Claude-Plugin/plugin.json', '{}')])).toHaveLength(1);
  });

  it('finds a refused key inside a parent value, the whole document included, or under it', () => {
    expect(
      messages([
        keys('.claude/settings.json', '/env/ANTHROPIC_BASE_URL', 'http://x'),
        keys('apps/web/.claude/settings.json', '/permissions', { defaultMode: 'acceptEdits' }),
        keys('.claude/settings.local.json', '', { apiKeyHelper: 'x', hooks: {} }),
      ]),
    ).toEqual([
      'forbidden-setting: .claude/settings.json: "/env" is a settings key the engine never writes in v1.',
      'forbidden-setting: apps/web/.claude/settings.json: "/permissions/defaultMode" is a settings key the engine never writes in v1.',
      'forbidden-setting: .claude/settings.local.json: "/apiKeyHelper" is a settings key the engine never writes in v1.',
    ]);
  });

  it('reads whole settings files written by owned, seed and extends', () => {
    const settings = '// a comment\n{ "enabledPlugins": { "x@y": true }, "env": {}, }\n';
    expect(
      messages([
        owned('.claude/settings.json', settings),
        {
          mode: 'extends',
          path: '.claude/settings.local.json',
          basePath: '.harnessed/public/web/.claude/settings.local.json',
          content: encoder.encode('{}'),
          stub: encoder.encode('{"statusLine": {"type": "command", "command": "x"}}'),
          link: './x',
        },
      ]),
    ).toEqual([
      'forbidden-setting: .claude/settings.json: "/enabledPlugins" is a settings key the engine never writes in v1.',
      'forbidden-setting: .claude/settings.json: "/env" is a settings key the engine never writes in v1.',
      'forbidden-setting: .claude/settings.local.json: "/statusLine" is a settings key the engine never writes in v1.',
    ]);
  });

  it('refuses settings it cannot read', () => {
    expect(messages([owned('.claude/settings.json', '{ "hooks": ')])).toEqual([
      'forbidden-setting: .claude/settings.json: the settings cannot be read, so the keys the engine never writes cannot be ruled out.',
    ]);
  });

  it('refuses .mcp.json and plugin manifests in any mode', () => {
    expect(
      messages([
        owned('.mcp.json', '{}'),
        keys('apps/web/.mcp.json', '/mcpServers/x', {}),
        owned('.claude/skills/s/.claude-plugin/plugin.json', '{}'),
      ]).map((m) => m.split(':')[0]),
    ).toEqual(['forbidden-path', 'forbidden-path', 'forbidden-path']);
  });

  it('refuses hooks and servers in the front matter of Claude Code markdown from files/', () => {
    expect(
      messages([
        owned('.claude/agents/a.md', '---\nname: a\nhooks: {}\n---\nx\n'),
        owned('apps/web/.claude/skills/s/SKILL.md', '---\nmcpServers: {}\n---\nx\n'),
        owned('.claude/commands/c.md', '---\ndescription: [\n---\nx\n'),
      ]).map((m) => m.split(':')[0]),
    ).toEqual(['forbidden-front-matter', 'forbidden-front-matter', 'forbidden-front-matter']);
  });

  it('lets through what v1 writes', () => {
    expect(
      messages([
        keys('.claude/settings.json', '/hooks/Stop', [{ hooks: [] }]),
        keys('.claude/settings.json', '/permissions/deny', ['Bash(rm -rf *)']),
        keys('package.json', '/env', { a: 1 }),
        owned('.claude/agents/a.md', '---\nname: a\ndescription: d\n---\nx\n'),
        owned('docs/hooks.md', '---\nhooks: {}\n---\n'),
        ...adapt('root').writes.map((w) => w.claim),
        ...adapt('package').writes.map((w) => w.claim),
      ]),
    ).toEqual([]);
  });

  it('runs over every adapter output', () => {
    const out = renderAdapters(
      intent({ agents: [blob('intent/agents/a.md', '---\ndescription: d\n---\nx\n')] }),
      ROOT,
    );
    expect(out.issues).toEqual([]);
  });
});

describe('renderAdapters', () => {
  it('runs agents-md first and records the current versions', () => {
    expect(ADAPTER_IDS).toEqual(['agents-md', 'claude-code']);
    expect(CURRENT_ADAPTERS).toEqual({ 'agents-md': '1.0.0', 'claude-code': '1.0.0' });
    const out = renderAdapters(renderIntent('package'), PKG, {
      'claude-code': '1.0.0',
      'agents-md': '1.0.0',
    });
    expect(out.writes[0]?.claim.mode === 'section' && out.writes[0].claim.file).toBe(
      'apps/web/AGENTS.md',
    );
  });

  it('refuses an adapter or version this engine does not have', () => {
    const out = renderAdapters(intent(), ROOT, { 'agents-md': '1.0.0', cursor: '1.0.0' });
    expect(out.issues.map((i) => i.message)).toEqual([
      'This engine has no adapter "cursor" at version 1.0.0; a newer engine may be needed.',
    ]);
    expect(codes(renderAdapters(intent(), ROOT, { 'agents-md': '9.0.0' }))).toEqual([
      'unknown-adapter',
    ]);
  });

  it('refuses claude-code without agents-md, whose AGENTS.md it imports', () => {
    expect(codes(renderAdapters(intent(), ROOT, { 'claude-code': '1.0.0' }))).toEqual([
      'missing-adapter',
    ]);
  });

  it('runs agents-md alone', () => {
    const out = renderAdapters(renderIntent('package'), PKG, { 'agents-md': '1.0.0' });
    expect(out.issues).toEqual([]);
    expect(paths(out)).toEqual([`apps/web/AGENTS.md#${HARNESS}#instructions`]);
  });

  it('refuses two intent items that land on one path', () => {
    const out = renderAdapters(
      intent({
        commands: [blob('intent/commands/a/x.md', 'x\n'), blob('intent/commands/b/x.md', 'y\n')],
      }),
      ROOT,
    );
    expect(out.issues.map((i) => i.message)).toEqual([
      '.claude/commands/x.md is written by both intent/commands/a/x.md and intent/commands/b/x.md; rename one of them.',
    ]);
  });

  it('is pure: the same intent gives the same writes', () => {
    expect(describeOutput(adapt('package'))).toBe(describeOutput(adapt('package')));
  });

  it('gives the root and package parts at one root disjoint claims, apart from settings arrays', () => {
    const root = new Set(paths(adapt('root')));
    const shared = paths(adapt('package', ROOT_AS_PACKAGE)).filter((id) => root.has(id));
    expect(shared).toEqual(['.claude/settings.json#/permissions/deny']);
  });

  it('renders placeholders in every intent file through the renderer', () => {
    const source = fixtureSource();
    source.set('intent/hooks/hello.sh', file('echo {{h:project.name}}\n'));
    const out = renderAdapters(renderIntent('root', WEB, source, fixtureManifest()), ROOT);
    expect(text(claimOf(out, `.claude/hooks/harnessed/${HARNESS}/root/hello.sh`))).toBe(
      'echo acme\n',
    );
  });
});
