/**
 * The property of docs/plan.md, task E3: no sequence of local edits and updates loses a local line
 * (or a local value) without a reported conflict. Lines and values are unique tokens: `t…` are the
 * team's, `h…` the harness's, so "lost" and "resurrected" can be checked exactly.
 */

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { ClaimRecords } from '../lock/types.js';
import type { Claim } from './claims.js';
import { type ApplicationPlan, planApply, planUpdate } from './plan.js';
import { locate, markersFor } from './section.js';
import { answers, key, owned, Repo, section } from './test-support/repo.js';

const RUNS = 150;
/**
 * A fixed seed by default: the coverage check below needs each outcome several times, which a random
 * seed sometimes misses (a run once produced "merged" only 5 times). Set HARNESSED_PROPERTY_SEED to
 * explore other sequences; a failure prints its seed and path to replay it.
 */
const SEED = Number(process.env.HARNESSED_PROPERTY_SEED ?? 20261223);

/** What the runs went through, so a property that never merges or conflicts fails loudly. */
const seen = new Map<string, number>();
function tally(plan: ApplicationPlan): void {
  const kinds = plan.ok ? plan.outcomes.map((o) => o.kind) : ['conflict'];
  for (const kind of kinds) seen.set(kind, (seen.get(kind) ?? 0) + 1);
}
function expectExercised(...kinds: string[]): void {
  for (const kind of kinds)
    expect(seen.get(kind) ?? 0, `no run produced "${kind}"`).toBeGreaterThan(5);
  seen.clear();
}
const TIMEOUT = 120_000;

type LineEdit = { op: 'insert' | 'delete' | 'replace'; at: number };
type Answer = 'none' | 'ours' | 'theirs';
type Step =
  | { kind: 'team'; edits: LineEdit[]; finalNewline: boolean }
  | { kind: 'team-delete' }
  | { kind: 'release'; edits: LineEdit[]; answer: Answer };

const lineEdit = fc.record({
  op: fc.constantFrom('insert', 'delete', 'replace') as fc.Arbitrary<LineEdit['op']>,
  at: fc.nat(40),
});

const steps = (withDelete: boolean): fc.Arbitrary<Step[]> =>
  fc.array(
    fc.oneof(
      {
        weight: 5,
        arbitrary: fc.record({
          kind: fc.constant('team' as const),
          edits: fc.array(lineEdit, { minLength: 1, maxLength: 4 }),
          finalNewline: fc.boolean(),
        }),
      },
      {
        weight: withDelete ? 1 : 0,
        arbitrary: fc.record({ kind: fc.constant('team-delete' as const) }),
      },
      {
        weight: 5,
        arbitrary: fc.record({
          kind: fc.constant('release' as const),
          edits: fc.array(lineEdit, { minLength: 1, maxLength: 4 }),
          answer: fc.constantFrom('none', 'ours', 'theirs') as fc.Arbitrary<Answer>,
        }),
      },
    ),
    { minLength: 1, maxLength: 12 },
  );

/** Applies edits to a list of lines, inventing fresh tokens with `prefix`. */
function editLines(lines: string[], edits: LineEdit[], fresh: () => string): string[] {
  const out = [...lines];
  for (const { op, at } of edits) {
    if (op === 'insert') out.splice(at % (out.length + 1), 0, fresh());
    else if (out.length > 0 && op === 'delete') out.splice(at % out.length, 1);
    else if (out.length > 0) out[at % out.length] = fresh();
  }
  return out;
}

const tokens = (text: string | undefined) =>
  (text ?? '').split(/\r?\n/).filter((line) => line !== '');
const joinLines = (lines: string[], finalNewline = true) =>
  lines.length === 0 ? '' : `${lines.join('\n')}${finalNewline ? '\n' : ''}`;

function counter(prefix: string): () => string {
  let n = 0;
  return () => `${prefix}${n++}`;
}

/** What an update may do to the team's lines when it reports no conflict. */
function checkClean(before: string[], after: string[], base: string[], next: string[]) {
  const afterSet = new Set(after);
  // Every line the team has (its own and the harness lines it kept) survives unless the new
  // version deliberately dropped a harness line the team had left untouched.
  for (const line of before) {
    if (line.startsWith('t')) expect(afterSet, `local line ${line} lost`).toContain(line);
  }
  // A line the team deleted is not brought back.
  for (const line of base) {
    if (!before.includes(line) && next.includes(line)) {
      expect(afterSet, `deleted line ${line} brought back`).not.toContain(line);
    }
  }
}

// ---------------------------------------------------------------------------------------------

describe('property: no local line is lost without a reported conflict', () => {
  it(
    'owned files',
    async () => {
      await fc.assert(
        fc.asyncProperty(steps(true), async (plan) => {
          const team = counter('t');
          const harness = counter('h');
          const path = 'file.txt';
          let applied = ['h-a', 'h-b', 'h-c', 'h-d'];
          let latest = applied;
          const repo = new Repo();
          const first = await planApply({
            read: repo.read,
            claims: [owned(path, joinLines(applied))],
          });
          repo.write(first);
          let record = first.record as ClaimRecords;

          for (const step of plan) {
            if (step.kind === 'team') {
              repo.put(
                path,
                joinLines(editLines(tokens(repo.text(path)), step.edits, team), step.finalNewline),
              );
              continue;
            }
            if (step.kind === 'team-delete') {
              repo.delete(path);
              continue;
            }
            latest = editLines(latest, step.edits, harness);
            const before = repo.snapshot();
            const result = await update(
              repo,
              [owned(path, joinLines(applied))],
              [owned(path, joinLines(latest))],
              record,
            );
            if (!result.ok) {
              expect(result.conflicts.length).toBeGreaterThan(0);
              expect(result.writes).toEqual([]);
              expect(repo.snapshot()).toEqual(before);
              if (step.answer === 'none') continue;
              const settled = await update(
                repo,
                [owned(path, joinLines(applied))],
                [owned(path, joinLines(latest))],
                record,
                step.answer,
              );
              expect(settled.ok).toBe(true);
              if (step.answer === 'ours') expect(repo.snapshot()).toEqual(before);
              record = settled.record as ClaimRecords;
              applied = latest;
              continue;
            }
            if (before[path] === undefined) {
              expect(repo.files.has(path), 'a file the team deleted came back').toBe(false);
            } else {
              checkClean(tokens(before[path]), tokens(repo.text(path)), applied, latest);
            }
            record = result.record as ClaimRecords;
            applied = latest;
          }
        }),
        { numRuns: RUNS, seed: SEED },
      );
      expectExercised('updated', 'merged', 'conflict', 'resolved', 'kept');
    },
    TIMEOUT,
  );

  it(
    'sections, with the team text around the block never touched',
    async () => {
      const claim = (lines: string[]) => section('AGENTS.md', joinLines(lines));
      const markers = markersFor(claim([]));
      const outside = (text: string) => {
        const found = locate(text, markers);
        if (found.state !== 'present') return text;
        return [
          found.lines.slice(0, found.begin + 1).join(''),
          found.lines.slice(found.end).join(''),
        ];
      };
      await fc.assert(
        fc.asyncProperty(
          steps(false),
          fc.array(lineEdit, { maxLength: 3 }),
          async (plan, aroundEdits) => {
            const team = counter('t');
            const harness = counter('h');
            let applied = ['h-a', 'h-b', 'h-c'];
            let latest = applied;
            const repo = new Repo({ 'AGENTS.md': '# Team\nnotes\n' });
            const first = await planApply({ read: repo.read, claims: [claim(applied)] });
            repo.write(first);
            let record = first.record as ClaimRecords;
            // The team writes around the block once; those bytes must survive every update.
            const text = repo.text('AGENTS.md') ?? '';
            const found = locate(text, markers);
            if (found.state !== 'present') throw new Error('block expected');
            const head = editLines(
              tokens(found.lines.slice(0, found.begin).join('')),
              aroundEdits,
              team,
            );
            repo.put(
              'AGENTS.md',
              `${joinLines(head)}${found.lines.slice(found.begin).join('')}team footer\n`,
            );

            for (const step of plan) {
              const current = repo.text('AGENTS.md') ?? '';
              const block = locate(current, markers);
              if (block.state !== 'present') throw new Error('block expected');
              if (step.kind === 'team') {
                const lines = editLines(tokens(block.content), step.edits, team);
                const rebuilt = [
                  ...block.lines.slice(0, block.begin + 1),
                  joinLines(lines),
                  ...block.lines.slice(block.end),
                ].join('');
                repo.put('AGENTS.md', rebuilt);
                continue;
              }
              if (step.kind !== 'release') continue;
              latest = editLines(latest, step.edits, harness);
              const surrounding = outside(current);
              const result = await update(repo, [claim(applied)], [claim(latest)], record);
              if (!result.ok) {
                expect(result.writes).toEqual([]);
                expect(repo.text('AGENTS.md')).toBe(current);
                if (step.answer === 'none') continue;
                const settled = await update(
                  repo,
                  [claim(applied)],
                  [claim(latest)],
                  record,
                  step.answer,
                );
                expect(settled.ok).toBe(true);
                record = settled.record as ClaimRecords;
                applied = latest;
                expect(outside(repo.text('AGENTS.md') ?? '')).toEqual(surrounding);
                continue;
              }
              const after = locate(repo.text('AGENTS.md') ?? '', markers);
              if (after.state !== 'present') throw new Error('block lost');
              checkClean(tokens(block.content), tokens(after.content), applied, latest);
              expect(outside(repo.text('AGENTS.md') ?? '')).toEqual(surrounding);
              record = result.record as ClaimRecords;
              applied = latest;
            }
          },
        ),
        { numRuns: RUNS, seed: SEED },
      );
      expectExercised('updated', 'merged', 'conflict', 'resolved');
    },
    TIMEOUT,
  );

  it(
    'keys, values and array entries',
    async () => {
      const FILE = 'settings.json';
      type Harness = { a: string; b: string; list: string[] };
      const claims = (h: Harness): Claim[] => [
        key(FILE, '/a', h.a),
        key(FILE, '/nested/b', h.b),
        key(FILE, '/list', h.list),
      ];
      const teamStep = fc.record({
        kind: fc.constant('team' as const),
        target: fc.constantFrom('a', 'b', 'list-add', 'list-remove', 'delete-a', 'own-key'),
        at: fc.nat(10),
      });
      const releaseStep = fc.record({
        kind: fc.constant('release' as const),
        target: fc.constantFrom('a', 'b', 'list-add', 'list-remove'),
        at: fc.nat(10),
        answer: fc.constantFrom('none', 'ours', 'theirs') as fc.Arbitrary<Answer>,
      });
      await fc.assert(
        fc.asyncProperty(
          fc.array(fc.oneof(teamStep, releaseStep), { minLength: 1, maxLength: 14 }),
          async (plan) => {
            const team = counter('t');
            const harness = counter('h');
            let applied: Harness = { a: 'h-a', b: 'h-b', list: ['h-1', 'h-2'] };
            let latest = applied;
            const repo = new Repo({
              [FILE]: '{\n  // team settings\n  "mine": "t-x",\n  "list": ["t-y"]\n}\n',
            });
            const first = await planApply({ read: repo.read, claims: claims(applied) });
            repo.write(first);
            let record = first.record as ClaimRecords;
            const read = () =>
              JSON.parse((repo.text(FILE) ?? '').replace(/^\s*\/\/.*$/gm, '')) as Record<
                string,
                unknown
              > & { nested?: { b?: string }; list?: string[] };

            for (const step of plan) {
              const doc = read();
              if (step.kind === 'team') {
                const list = doc.list ?? [];
                if (step.target === 'a') doc.a = team();
                if (step.target === 'delete-a') delete doc.a;
                if (step.target === 'b') doc.nested = { ...doc.nested, b: team() };
                if (step.target === 'list-add') doc.list = [...list, team()];
                if (step.target === 'list-remove' && list.length > 0)
                  doc.list = list.filter((_, i) => i !== step.at % list.length);
                if (step.target === 'own-key') doc[`own-${team()}`] = team();
                repo.put(FILE, `${JSON.stringify(doc, null, 2)}\n`);
                continue;
              }
              const next = { ...latest, list: [...latest.list] };
              if (step.target === 'a') next.a = harness();
              if (step.target === 'b') next.b = harness();
              if (step.target === 'list-add') next.list.push(harness());
              if (step.target === 'list-remove' && next.list.length > 0)
                next.list.splice(step.at % next.list.length, 1);
              latest = next;
              const before = repo.text(FILE);
              const result = await update(repo, claims(applied), claims(latest), record);
              if (!result.ok) {
                expect(result.writes).toEqual([]);
                expect(repo.text(FILE)).toBe(before);
                const answer = step.answer;
                if (answer === 'none') continue;
                const given = Object.fromEntries(result.conflicts.map((c) => [c.claim, answer]));
                const settled = await update(repo, claims(applied), claims(latest), record, given);
                expect(settled.ok).toBe(true);
                record = settled.record as ClaimRecords;
                applied = latest;
                continue;
              }
              // Every team value, team key and team array entry is still there.
              const after = read();
              for (const [name, value] of Object.entries(doc)) {
                if (typeof value === 'string' && value.startsWith('t'))
                  expect(after[name], `team value at /${name} lost`).toBe(value);
              }
              if (doc.nested?.b?.startsWith('t')) expect(after.nested?.b).toBe(doc.nested.b);
              for (const entry of doc.list ?? []) {
                if (entry.startsWith('t'))
                  expect(after.list ?? [], `team entry ${entry} lost`).toContain(entry);
              }
              // A value the team removed stays removed when the harness did not change it.
              if (!('a' in doc) && latest.a === applied.a) expect(after).not.toHaveProperty('a');
              record = result.record as ClaimRecords;
              applied = latest;
            }
          },
        ),
        { numRuns: RUNS, seed: SEED },
      );
      expectExercised('updated', 'unchanged', 'kept', 'conflict', 'resolved');
    },
    TIMEOUT,
  );
});

async function update(
  repo: Repo,
  base: Claim[],
  claims: Claim[],
  previous: ClaimRecords,
  answer?: 'ours' | 'theirs' | Record<string, 'ours' | 'theirs'>,
): Promise<ApplicationPlan> {
  const given =
    answer === undefined
      ? {}
      : typeof answer === 'string'
        ? Object.fromEntries(claims.map((claim) => [claimKey(claim), answer]))
        : answer;
  const plan = await planUpdate({
    read: repo.read,
    base,
    claims,
    previous,
    resolutions: answers(given),
  });
  tally(plan);
  if (plan.ok) repo.write(plan);
  return plan;
}

function claimKey(claim: Claim): string {
  if (claim.mode === 'section') return `${claim.file}#${claim.id}`;
  if (claim.mode === 'keys') return `${claim.file}#${claim.pointer}`;
  return claim.mode === 'extends' ? claim.basePath : claim.path;
}
