/**
 * Declining executable items (docs/plan.md, section 6.3): a declined item, and what only exists
 * for it, is left out while the rest is written; silence is never consent; the lock remembers the
 * decline, so `status` sees no drift and an update asks again only when the content changes.
 */

import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LOCK_FILE, type Lockfile } from '../lock/types.js';
import { type Consent, ConsentError, runOperation } from './execute.js';
import { gitLibrary } from './library.js';
import { type OperationPlan, planOperation } from './plan.js';
import { createProject } from './starter.js';
import { status } from './status.js';
import {
  APP,
  cleanup,
  commitAll,
  type HarnessSpec,
  isolateGit,
  json,
  newLibrary,
  newRepo,
  publish,
  read,
  temp,
} from './test-support/fixtures.js';
import type { Exec, ExecRequest } from './types.js';

beforeAll(isolateGit);
afterAll(cleanup);

const SCRIPT = '.claude/hooks/harnessed/public/gated/root/check.sh';
const STOP = 'settings-hook:.claude/settings.json#/hooks/Stop';
const LINT = 'package-script:package.json#/scripts/lint';
const VITEST = 'dependency:package.json#/devDependencies/vitest';
const BIOME = 'dependency:package.json#/devDependencies/@biomejs~1biome';
const FORMAT = ['pnpm', 'exec', 'biome', 'format', '--write', '.'];

interface GatedOptions {
  guide?: string;
  check?: string;
  blocking?: boolean;
  vitest?: string;
  /** A second before-stop hook, `lint.sh`. */
  second?: boolean;
}

/** A root harness with a file, a package script, two dependencies, a hook and a script. */
function gated(version: string, options: GatedOptions = {}): HarnessSpec {
  const vitest = options.vitest ?? '3.2.1';
  const second = options.second === true;
  const lint = { event: 'before-stop', script: 'intent/hooks/lint.sh' };
  return {
    id: 'public/gated',
    version,
    manifest: {
      files: {
        root: [
          { path: 'docs/guide.md', mode: 'owned' },
          { path: 'package.json', mode: 'keys', keys: ['/scripts/lint'] },
        ],
      },
      intent: {
        root: {
          instructions: ['intent/instructions/root.md'],
          hooks: [
            {
              event: 'before-stop',
              script: 'intent/hooks/check.sh',
              blocking: options.blocking ?? true,
            },
            ...(second ? [{ ...lint, blocking: true }] : []),
          ],
        },
      },
      dependencies: { root: { npm: { dev: { vitest, '@biomejs/biome': '2.3.4' } } } },
      scripts: [{ id: 'postapply', command: FORMAT, when: 'apply' }],
    },
    permissions: {
      hooks: [
        { event: 'before-stop', script: 'intent/hooks/check.sh', why: 'Typecheck' },
        ...(second ? [{ ...lint, why: 'Lint' }] : []),
      ],
      packageScripts: ['lint'],
      dependencies: { npm: [`vitest@${vitest}`, '@biomejs/biome@2.3.4'] },
      scripts: [{ id: 'postapply', command: FORMAT, when: 'apply' }],
    },
    files: {
      'files/root/docs/guide.md': options.guide ?? 'Read me.\n',
      'files/root/package.json': json({ scripts: { lint: 'biome check .' } }),
      'intent/instructions/root.md': 'Run the checks before you finish.\n',
      'intent/hooks/check.sh': options.check ?? 'pnpm typecheck\n',
      ...(second ? { 'intent/hooks/lint.sh': 'pnpm lint\n' } : {}),
    },
  };
}

const acceptAll = async (plan: OperationPlan): Promise<Consent> => ({
  planHash: plan.planHash,
  accepted: new Map(plan.items.map((item) => [item.id, item.hash])),
});

function recordingExec(): Exec & { calls: ExecRequest[] } {
  const calls: ExecRequest[] = [];
  const exec = async (request: ExecRequest) => {
    calls.push(request);
    return { code: 0, signal: null, stdout: '', stderr: '', timedOut: false };
  };
  return Object.assign(exec, { calls });
}

async function lockOf(repo: string): Promise<Lockfile> {
  return JSON.parse((await read(repo, LOCK_FILE)) ?? '{}') as Lockfile;
}

async function packageJson(repo: string): Promise<Record<string, Record<string, string>>> {
  return JSON.parse((await read(repo, 'package.json')) ?? '{}');
}

/** Applies `public/gated` with `--here`, declining `declined` and accepting everything else. */
async function applyDeclining(library: string, repo: string, declined: readonly string[]) {
  let shown: OperationPlan | undefined;
  const exec = recordingExec();
  const result = await runOperation(
    { op: 'apply', harness: 'public/gated' },
    {
      cwd: repo,
      here: true,
      provider: gitLibrary(library),
      exec,
      declined: new Set(declined),
      confirm: async (plan) => {
        shown = plan;
        return acceptAll(plan);
      },
    },
  );
  return { result, plan: shown as OperationPlan, exec };
}

describe('declining an item at apply', () => {
  it('leaves out a declined hook and its script, and writes the rest', async () => {
    const library = await newLibrary([gated('1.0.0')]);
    const repo = await newRepo(APP);
    const { result, plan, exec } = await applyDeclining(library, repo, [STOP]);
    expect(result.written).toBe(true);

    expect(plan.declined.map((d) => [d.id, d.reason, d.because])).toEqual([
      [`file:${SCRIPT}`, 'only-for', STOP],
      [STOP, 'declined', undefined],
    ]);
    const asked = plan.items.map((item) => item.id);
    expect(asked).not.toContain(STOP);
    expect(asked).not.toContain(`file:${SCRIPT}`);
    expect(asked).toEqual(expect.arrayContaining([LINT, VITEST, BIOME, 'script:postapply']));

    expect(await read(repo, SCRIPT)).toBeUndefined();
    expect(await read(repo, '.claude/settings.json')).toBeUndefined();
    expect(await read(repo, 'docs/guide.md')).toBe('Read me.\n');
    expect(await read(repo, 'AGENTS.md')).toContain('Run the checks before you finish.');
    const pkg = await packageJson(repo);
    expect(pkg.scripts?.lint).toBe('biome check .');
    expect(pkg.devDependencies).toEqual({ vitest: '3.2.1', '@biomejs/biome': '2.3.4' });
    expect(exec.calls.map((call) => call.argv)).toEqual([FORMAT]);

    const [app] = (await lockOf(repo)).applications;
    expect(app?.declined).toEqual([
      { id: `file:${SCRIPT}`, hash: expect.stringMatching(/^sha256:/), onlyFor: STOP },
      { id: STOP, hash: plan.declined[1]?.hash },
    ]);
    expect(app?.files.map((f) => f.path)).toEqual(['docs/guide.md']);
    expect(app?.exec.map((e) => e.id)).not.toContain(`file:${SCRIPT}`);
  });

  it('hashes the plan over what will be written', async () => {
    const library = await newLibrary([gated('1.0.0')]);
    const repo = await newRepo(APP);
    const options = { dir: repo, provider: gitLibrary(library) };
    const whole = await planOperation({ op: 'apply', harness: 'public/gated' }, options);
    const without = await planOperation(
      { op: 'apply', harness: 'public/gated' },
      { ...options, declined: new Set([STOP]) },
    );
    expect(without.planHash).not.toBe(whole.planHash);
    expect(without.writes.map((w) => w.path)).not.toContain('.claude/settings.json');
    expect(whole.declined).toEqual([]);
    expect(without.declineRequest).toEqual([STOP]);
  });

  it('leaves out a declined script with the hook entry that runs it', async () => {
    const library = await newLibrary([gated('1.0.0')]);
    const repo = await newRepo(APP);
    const { result, plan } = await applyDeclining(library, repo, [`file:${SCRIPT}`]);
    expect(result.written).toBe(true);
    expect(plan.declined.map((d) => [d.id, d.reason])).toEqual([[`file:${SCRIPT}`, 'declined']]);
    expect(plan.items.map((item) => item.id)).not.toContain(STOP);
    expect(await read(repo, SCRIPT)).toBeUndefined();
    expect(await read(repo, '.claude/settings.json')).toBeUndefined();
  });

  it('leaves out a declined dependency and keeps the other one', async () => {
    const library = await newLibrary([gated('1.0.0')]);
    const repo = await newRepo(APP);
    const { result } = await applyDeclining(library, repo, [VITEST]);
    expect(result.written).toBe(true);
    const pkg = await packageJson(repo);
    expect(pkg.devDependencies).toEqual({ '@biomejs/biome': '2.3.4' });
    const [app] = (await lockOf(repo)).applications;
    expect(app?.declined?.map((d) => d.id)).toEqual([VITEST]);
    expect(app?.keys.map((k) => k.pointer)).not.toContain('/devDependencies/vitest');

    // What was declined is not drift: it was never written, and the lock knows.
    await commitAll(repo, 'applied');
    const report = await status({ dir: repo, provider: gitLibrary(library) });
    expect(report.executableDrift).toBe(false);
    expect(report.applications[0]?.claims.every((c) => c.state === 'ok')).toBe(true);
  });

  it('does not run a declined script', async () => {
    const library = await newLibrary([gated('1.0.0')]);
    const repo = await newRepo(APP);
    const { result, exec } = await applyDeclining(library, repo, ['script:postapply']);
    expect(result.written).toBe(true);
    expect(result.plan.scripts).toEqual([]);
    expect(exec.calls).toEqual([]);
    const [app] = (await lockOf(repo)).applications;
    expect(app?.declined?.map((d) => d.id)).toEqual(['script:postapply']);
  });

  it('refuses an item neither accepted nor declined, and writes nothing', async () => {
    const library = await newLibrary([gated('1.0.0')]);
    const repo = await newRepo(APP);
    const attempt = runOperation(
      { op: 'apply', harness: 'public/gated' },
      {
        cwd: repo,
        here: true,
        provider: gitLibrary(library),
        exec: recordingExec(),
        declined: new Set([STOP]),
        confirm: async (plan) => ({
          planHash: plan.planHash,
          accepted: new Map(plan.items.filter((i) => i.id !== LINT).map((i) => [i.id, i.hash])),
        }),
      },
    );
    await expect(attempt).rejects.toThrow(ConsentError);
    await expect(attempt).rejects.toThrow(/neither accepted nor declined[\s\S]*scripts\/lint/);
    expect(await read(repo, 'docs/guide.md')).toBeUndefined();
    expect(await read(repo, LOCK_FILE)).toBeUndefined();
  });

  it('refuses an item both accepted and declined', async () => {
    const library = await newLibrary([gated('1.0.0')]);
    const repo = await newRepo(APP);
    const attempt = runOperation(
      { op: 'apply', harness: 'public/gated' },
      {
        cwd: repo,
        here: true,
        provider: gitLibrary(library),
        exec: recordingExec(),
        confirm: async (plan) => ({
          ...(await acceptAll(plan)),
          declined: new Set([LINT]),
          accepted: new Map([[LINT, 'sha256:x'], ...(await acceptAll(plan)).accepted]),
        }),
      },
    );
    await expect(attempt).rejects.toThrow(/both accepted and declined/);
    expect(await read(repo, LOCK_FILE)).toBeUndefined();
  });

  it('plans again when the person declines an item of the plan shown', async () => {
    const library = await newLibrary([gated('1.0.0')]);
    const repo = await newRepo(APP);
    const shown: OperationPlan[] = [];
    const result = await runOperation(
      { op: 'apply', harness: 'public/gated' },
      {
        cwd: repo,
        here: true,
        provider: gitLibrary(library),
        exec: recordingExec(),
        confirm: async (plan) => {
          shown.push(plan);
          const consent = await acceptAll(plan);
          return shown.length === 1
            ? { accepted: new Map(), declined: new Set([VITEST]) }
            : { ...consent, declined: new Set([VITEST]) };
        },
      },
    );
    expect(result.written).toBe(true);
    expect(shown).toHaveLength(2);
    expect(shown[1]?.declined.map((d) => d.id)).toEqual([VITEST]);
    expect((await packageJson(repo)).devDependencies).toEqual({ '@biomejs/biome': '2.3.4' });
  });
});

describe('declined items on update', () => {
  async function applied(declined: readonly string[]) {
    const library = await newLibrary([gated('1.0.0')]);
    const repo = await newRepo(APP);
    const { result } = await applyDeclining(library, repo, declined);
    expect(result.written).toBe(true);
    await commitAll(repo, 'applied');
    return { library, repo };
  }

  async function planUpdate(library: string, repo: string): Promise<OperationPlan> {
    return planOperation(
      { op: 'update', harness: 'public/gated' },
      { dir: repo, provider: gitLibrary(library) },
    );
  }

  it('does not ask again for a dependency declined with the same content', async () => {
    const { library, repo } = await applied([VITEST]);
    await publish(library, [gated('1.1.0', { guide: 'Read me twice.\n' })]);
    const plan = await planUpdate(library, repo);
    expect(plan.ok).toBe(true);
    expect(plan.stops).toEqual([]);
    expect(plan.declined.map((d) => [d.id, d.reason])).toEqual([[VITEST, 'declined-earlier']]);
    expect(plan.items.map((item) => item.id)).not.toContain(VITEST);
    const result = await runOperation(
      { op: 'update', harness: 'public/gated' },
      { cwd: repo, here: true, provider: gitLibrary(library), confirm: acceptAll },
    );
    expect(result.written).toBe(true);
    expect(await read(repo, 'docs/guide.md')).toBe('Read me twice.\n');
    expect((await packageJson(repo)).devDependencies).toEqual({ '@biomejs/biome': '2.3.4' });
    expect((await lockOf(repo)).applications[0]?.declined?.map((d) => d.id)).toEqual([VITEST]);
  });

  it('asks again for a declined dependency whose version changed', async () => {
    const { library, repo } = await applied([VITEST]);
    await publish(library, [gated('1.1.0', { vitest: '3.3.0' })]);
    const plan = await planUpdate(library, repo);
    expect(plan.ok).toBe(true);
    expect(plan.declined).toEqual([]);
    const item = plan.items.find((i) => i.id === VITEST);
    expect(item?.content).toBe('3.3.0');
    const result = await runOperation(
      { op: 'update', harness: 'public/gated' },
      { cwd: repo, here: true, provider: gitLibrary(library), confirm: acceptAll },
    );
    expect(result.written).toBe(true);
    expect((await packageJson(repo)).devDependencies?.vitest).toBe('3.3.0');
    expect((await lockOf(repo)).applications[0]?.declined).toBeUndefined();
  });

  it('keeps a declined hook and its script out, and offers both again when the hook changes', async () => {
    const { library, repo } = await applied([STOP]);
    await publish(library, [gated('1.1.0', { guide: 'Read me twice.\n' })]);
    const same = await planUpdate(library, repo);
    expect(same.ok).toBe(true);
    expect(same.declined.map((d) => [d.id, d.reason])).toEqual([
      [`file:${SCRIPT}`, 'only-for'],
      [STOP, 'declined-earlier'],
    ]);
    expect(same.writes.map((w) => w.path).sort()).toEqual(['docs/guide.md', LOCK_FILE]);
    const updated = await runOperation(
      { op: 'update', harness: 'public/gated' },
      { cwd: repo, here: true, provider: gitLibrary(library), confirm: acceptAll },
    );
    expect(updated.written).toBe(true);
    await commitAll(repo, 'updated');

    await publish(library, [gated('1.2.0', { guide: 'Read me twice.\n', blocking: false })]);
    const changed = await planUpdate(library, repo);
    expect(changed.ok).toBe(true);
    expect(changed.declined).toEqual([]);
    expect(changed.items.map((item) => item.id)).toEqual(
      expect.arrayContaining([STOP, `file:${SCRIPT}`]),
    );
  });

  it('keeps the other hook of an event when one script is declined, in status and on update', async () => {
    const library = await newLibrary([gated('1.0.0', { second: true })]);
    const repo = await newRepo(APP);
    const lintScript = SCRIPT.replace('check.sh', 'lint.sh');
    const { result } = await applyDeclining(library, repo, [`file:${lintScript}`]);
    expect(result.written).toBe(true);
    const settings = (await read(repo, '.claude/settings.json')) ?? '';
    expect(settings).toContain('check.sh');
    expect(settings).not.toContain('lint.sh');
    expect(await read(repo, SCRIPT)).toBe('pnpm typecheck\n');
    expect(await read(repo, lintScript)).toBeUndefined();

    // The team adds a Stop hook of its own: the harness's entries are compared one by one, against
    // the base rendered again without what was declined.
    const parsed = JSON.parse(settings);
    parsed.hooks.Stop.push({ hooks: [{ type: 'command', command: 'echo team' }] });
    await writeFile(join(repo, '.claude/settings.json'), json(parsed));
    await commitAll(repo, 'applied');
    const report = await status({ dir: repo, provider: gitLibrary(library) });
    expect(report.executableDrift).toBe(false);
    const stop = report.applications[0]?.claims.find((c) => c.claim.endsWith('#/hooks/Stop'));
    expect(stop?.state).toBe('ok');

    await publish(library, [gated('1.1.0', { second: true, guide: 'Read me twice.\n' })]);
    const plan = await planUpdate(library, repo);
    expect(plan.stops).toEqual([]);
    expect(plan.declined.map((d) => [d.id, d.reason])).toEqual([
      [`file:${lintScript}`, 'declined-earlier'],
    ]);
    expect(plan.writes.map((w) => w.path).sort()).toEqual(['docs/guide.md', LOCK_FILE]);
  });

  it('refuses, plainly, to decline a changed hook event that also holds the team hooks', async () => {
    const library = await newLibrary([gated('1.0.0')]);
    const team = { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo team' }] }] } };
    const repo = await newRepo({ ...APP, '.claude/settings.json': json(team) });
    const { result } = await applyDeclining(library, repo, []);
    expect(result.written).toBe(true);
    await commitAll(repo, 'applied');
    await publish(library, [gated('1.1.0', { blocking: false })]);
    await expect(
      planOperation(
        { op: 'update', harness: 'public/gated' },
        { dir: repo, provider: gitLibrary(library), declined: new Set([STOP]) },
      ),
    ).rejects.toThrow(/cannot be honoured[\s\S]*accept it instead/);
  });

  it('removes a harness without touching what was declined', async () => {
    const { library, repo } = await applied([STOP, VITEST]);
    const result = await runOperation(
      { op: 'remove', harness: 'public/gated' },
      { cwd: repo, here: true, provider: gitLibrary(library), confirm: acceptAll },
    );
    expect(result.written).toBe(true);
    expect(result.plan.stops).toEqual([]);
    expect(await read(repo, 'docs/guide.md')).toBeUndefined();
    expect(await read(repo, LOCK_FILE)).toBe(
      json({ applications: [], lockVersion: 1, renderer: 1, roots: [] }),
    );
  });
});

describe('declining create', () => {
  const starter: HarnessSpec = {
    id: 'public/starter',
    version: '1.0.0',
    manifest: {
      create: {
        command: ['pnpm', 'dlx', 'create-thing@1.2.3', '{{h:project.name}}'],
        network: true,
        expects: ['package.json'],
      },
      files: { root: [{ path: 'AGENTS.md', mode: 'section', section: 'notes' }] },
    },
    permissions: {
      create: {
        command: ['pnpm', 'dlx', 'create-thing@1.2.3', '{{h:project.name}}'],
        network: true,
      },
    },
    files: { 'files/root/AGENTS.md': 'Use pnpm.\n' },
  };

  it('stops new, and runs nothing', async () => {
    const library = await newLibrary([starter]);
    const dir = join(await temp(), 'my-app');
    const exec = recordingExec();
    const result = await createProject({
      dir,
      harness: 'public/starter',
      provider: gitLibrary(library),
      exec,
      confirmCreate: async () => ({ accepted: new Map(), declined: new Set(['create']) }),
    });
    expect(result).toMatchObject({ created: false, reason: 'declined' });
    expect(exec.calls).toEqual([]);
    expect(await read(dir, 'package.json')).toBeUndefined();

    const upfront = await createProject({
      dir,
      harness: 'public/starter',
      provider: gitLibrary(library),
      exec,
      declined: new Set(['create']),
    });
    expect(upfront).toMatchObject({ created: false, reason: 'declined' });
    expect(exec.calls).toEqual([]);
  });
});
