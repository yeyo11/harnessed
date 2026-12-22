/**
 * The `section` mode (docs/plan.md, section 1.2): one marked block inside a file the team owns. Only
 * the block's lines are ever merged; every byte outside the markers is left as it is.
 */

import { commentSyntaxFor, sectionMarkers } from '../format/markers.js';
import { sha256 } from '../lock/hash.js';
import type { LockSectionRecord } from '../lock/types.js';
import { normalizeBlock, type SectionClaim } from './claims.js';
import { detectEol, splitBom, splitLines } from './editors/text.js';
import { type ClaimRef, ResolutionError, type Run, resolutionText } from './run.js';
import { refOf } from './whole.js';

export class SectionError extends Error {
  override readonly name = 'SectionError';
}

export function markersFor(claim: Pick<SectionClaim, 'file' | 'id'>): {
  begin: string;
  end: string;
} {
  const syntax = commentSyntaxFor(claim.file);
  if (syntax.kind !== 'comment') {
    throw new SectionError(`${claim.file} has no comment syntax, so it cannot hold a section.`);
  }
  const hash = claim.id.indexOf('#');
  if (hash <= 0) throw new SectionError(`"${claim.id}" is not "<harness>#<section>".`);
  return sectionMarkers(claim.id.slice(0, hash), claim.id.slice(hash + 1), syntax.style);
}

export type Located =
  | { state: 'absent' }
  | { state: 'broken'; begins: number; ends: number }
  /** `begin` and `end` are the marker lines' indexes; `content` is LF-normalized. */
  | { state: 'present'; lines: string[]; begin: number; end: number; content: string };

/** Finds the block in a file's text (without its byte order mark). */
export function locate(text: string, markers: { begin: string; end: string }): Located {
  const lines = splitLines(text);
  const begins: number[] = [];
  const ends: number[] = [];
  for (const [index, line] of lines.entries()) {
    const trimmed = line.trim();
    if (trimmed === markers.begin) begins.push(index);
    else if (trimmed === markers.end) ends.push(index);
  }
  if (begins.length === 0 && ends.length === 0) return { state: 'absent' };
  const [begin] = begins;
  const [end] = ends;
  if (begins.length !== 1 || ends.length !== 1 || begin === undefined || end === undefined) {
    return { state: 'broken', begins: begins.length, ends: ends.length };
  }
  if (end < begin) return { state: 'broken', begins: 1, ends: 1 };
  const content = normalizeBlock(lines.slice(begin + 1, end).join(''));
  return { state: 'present', lines, begin, end, content };
}

function withEol(content: string, eol: string): string {
  return eol === '\n' ? content : content.replaceAll('\n', eol);
}

/** The marker line keeps its own line end; a marker on the last line without one gets the file's. */
function endWith(line: string, eol: string): string {
  return line.endsWith('\n') ? line : `${line}${eol}`;
}

function replaceBlock(found: Extract<Located, { state: 'present' }>, content: string, eol: string) {
  const { lines, begin, end } = found;
  return [
    ...lines.slice(0, begin),
    endWith(lines[begin] ?? '', eol),
    withEol(normalizeBlock(content), eol),
    ...lines.slice(end),
  ].join('');
}

function block(markers: { begin: string; end: string }, content: string, eol: string): string {
  return `${markers.begin}${eol}${withEol(normalizeBlock(content), eol)}${markers.end}${eol}`;
}

/** Appends the block at the end of the file, after a blank line. */
function insertBlock(text: string, markers: { begin: string; end: string }, content: string) {
  const eol = detectEol(text);
  if (text === '') return block(markers, content, eol);
  let out = text.endsWith('\n') ? text : `${text}${eol}`;
  const lines = splitLines(out);
  if ((lines.at(-1) ?? '').trim() !== '') out += eol;
  return out + block(markers, content, eol);
}

/** Takes the block out, with the blank line insertBlock put before it when it is the last thing. */
function removeBlock(found: Extract<Located, { state: 'present' }>): string {
  const { lines, begin, end } = found;
  let from = begin;
  const atEnd = end === lines.length - 1;
  if (atEnd && from > 0 && (lines[from - 1] ?? '').trim() === '') from -= 1;
  return [...lines.slice(0, from), ...lines.slice(end + 1)].join('');
}

interface SectionFile {
  bom: string;
  body: string;
  executable: boolean;
}

async function readSectionFile(
  run: Run,
  ref: ClaimRef,
): Promise<SectionFile | 'binary' | undefined> {
  const current = await run.readText(ref.path);
  if (current === undefined || current === 'binary') return current;
  const { bom, body } = splitBom(current.text);
  return { bom, body, executable: current.executable };
}

function record(claim: SectionClaim, created: boolean): LockSectionRecord {
  const out: LockSectionRecord = {
    file: claim.file,
    id: claim.id,
    base: sha256(normalizeBlock(claim.content)),
  };
  if (created) out.created = true;
  return out;
}

const BROKEN = (found: { begins: number; ends: number }) =>
  `its markers are broken (${found.begins} begin and ${found.ends} end marker${found.ends === 1 ? '' : 's'}, or out of order); fix them by hand or resolve with ours or a merged file`;

export async function applySection(run: Run, claim: SectionClaim): Promise<void> {
  const ref = refOf(claim);
  const markers = markersFor(claim);
  const created = (await run.original(claim.file)) === undefined;
  const file = await readSectionFile(run, ref);
  if (file === 'binary') {
    run.outcome(ref, 'skipped', 'is not UTF-8 text, so the section was left out', true);
    run.drop(ref);
    return;
  }
  if (file === undefined) {
    await run.writeText(claim.file, block(markers, claim.content, '\n'), false);
    run.records.sections.push(record(claim, created));
    run.outcome(ref, 'created', 'file created with the section');
    return;
  }
  const found = locate(file.body, markers);
  const eol = detectEol(file.body);
  if (found.state === 'absent') {
    const text = insertBlock(file.body, markers, claim.content);
    await run.writeText(claim.file, file.bom + text, file.executable);
    run.records.sections.push(record(claim, created));
    run.outcome(ref, 'created', 'section added');
    return;
  }
  if (found.state === 'broken') {
    return resolveBroken(run, ref, claim, found, created);
  }
  if (found.content === normalizeBlock(claim.content)) {
    run.records.sections.push(record(claim, created));
    run.outcome(ref, 'unchanged', 'the section is already there');
    return;
  }
  const chosen = run.decide(
    ref,
    `${claim.file} already has this section with other content: keep yours (skip), replace it, or adopt it`,
    ['ours', 'theirs', 'adopt'],
    'ours',
  );
  if (chosen === 'ours') {
    run.drop(ref);
    run.outcome(ref, 'skipped', 'the section exists with other content; kept yours', true);
    return;
  }
  if (chosen === 'adopt') {
    run.records.sections.push(record(claim, created));
    run.outcome(ref, 'adopted', 'kept your section as the current version', true);
    return;
  }
  const content = chosen === 'theirs' ? claim.content : resolutionText(chosen);
  await run.writeText(claim.file, file.bom + replaceBlock(found, content, eol), file.executable);
  run.records.sections.push(record(claim, created));
  run.outcome(ref, 'replaced', 'section replaced with the harness version', true);
}

async function resolveBroken(
  run: Run,
  ref: ClaimRef,
  claim: SectionClaim,
  found: { begins: number; ends: number },
  created: boolean,
): Promise<void> {
  const answer = run.conflictResolution(ref.id);
  if (answer === 'ours') {
    run.drop(ref);
    run.outcome(
      ref,
      'resolved',
      'broken markers: left the file as it is and gave up the section',
      true,
    );
    return;
  }
  if (answer === 'theirs') {
    throw new ResolutionError(
      `"${ref.id}" has broken markers, so there is no block to replace; answer ours or a merged file.`,
    );
  }
  if (answer !== undefined) {
    // The merged file must hold the block again, well formed, or the next update stops once more.
    const text = resolutionText(answer);
    if (locate(splitBom(text).body, markersFor(claim)).state !== 'present') {
      throw new SettledError(ref.id);
    }
    const current = await run.read(claim.file);
    await run.writeText(claim.file, text, current?.executable ?? false);
    run.records.sections.push(record(claim, created));
    run.outcome(ref, 'resolved', 'written with your merged file', true);
    return;
  }
  run.conflict(ref, {
    kind: 'markers',
    detail: BROKEN(found),
    options: ['ours', 'content'],
  });
}

class SettledError extends SectionError {
  constructor(id: string) {
    super(
      `The merged file given for "${id}" must contain the section between its two markers once.`,
    );
  }
}

export async function updateSection(
  run: Run,
  base: SectionClaim,
  next: SectionClaim,
  previous: LockSectionRecord | undefined,
): Promise<void> {
  const ref = refOf(next);
  const created = previous?.created === true;
  const file = await readSectionFile(run, ref);
  if (file === 'binary') {
    run.outcome(ref, 'kept', 'is no longer text; left as it is', true);
    run.records.sections.push(record(next, created));
    return;
  }
  const found =
    file === undefined ? ({ state: 'absent' } as const) : locate(file.body, markersFor(next));
  if (file === undefined || found.state === 'absent') {
    run.records.sections.push(record(next, created));
    run.outcome(ref, 'kept', 'you removed the section; it stays removed', true);
    return;
  }
  if (found.state === 'broken') return resolveBroken(run, ref, next, found, created);
  const baseText = normalizeBlock(base.content);
  const nextText = normalizeBlock(next.content);
  const eol = detectEol(file.body);
  const write = (content: string) =>
    run.writeText(next.file, file.bom + replaceBlock(found, content, eol), file.executable);
  if (found.content === nextText) {
    run.outcome(ref, 'unchanged', 'already as the new version has it');
  } else if (found.content === baseText) {
    await write(nextText);
    run.outcome(ref, 'updated', 'section replaced with the new version');
  } else if (nextText === baseText) {
    run.outcome(ref, 'kept', 'your edits kept; the harness did not change the section');
  } else {
    const merged = await run.merge(
      Buffer.from(baseText, 'utf8'),
      Buffer.from(found.content, 'utf8'),
      Buffer.from(nextText, 'utf8'),
    );
    if (merged.clean) {
      await write(Buffer.from(merged.content).toString('utf8'));
      run.outcome(ref, 'merged', 'your edits and the new version merged');
    } else {
      const answer = run.conflictResolution(ref.id);
      if (answer === undefined) {
        run.conflict(ref, {
          kind: 'content',
          detail: `you and the new version both changed the same lines of the section (${merged.conflicts} conflicting hunk${merged.conflicts === 1 ? '' : 's'})`,
          options: ['ours', 'theirs', 'content'],
          merged: Buffer.from(merged.content).toString('utf8'),
        });
        return;
      }
      if (answer === 'theirs') await write(nextText);
      else if (answer !== 'ours') await write(resolutionText(answer));
      run.outcome(
        ref,
        'resolved',
        answer === 'ours'
          ? 'conflict resolved: kept yours'
          : answer === 'theirs'
            ? 'conflict resolved: took the harness version'
            : 'conflict resolved with your merged content',
        true,
      );
    }
  }
  run.records.sections.push(record(next, created));
}

export async function removeSection(
  run: Run,
  base: SectionClaim,
  previous: LockSectionRecord | undefined,
): Promise<void> {
  const ref = refOf(base);
  const file = await readSectionFile(run, ref);
  if (file === undefined || file === 'binary') {
    run.outcome(ref, 'unchanged', 'already gone');
    return;
  }
  const found = locate(file.body, markersFor(base));
  if (found.state === 'absent') {
    run.outcome(ref, 'unchanged', 'already gone');
  } else if (found.state === 'broken') {
    run.outcome(ref, 'kept', `${BROKEN(found).split(';')[0]}; the file was left as it is`, true);
  } else if (found.content !== normalizeBlock(base.content)) {
    run.outcome(ref, 'kept', 'you edited the section, so it was kept with its markers', true);
  } else {
    const text = removeBlock(found);
    if (text === '' && file.bom === '' && previous?.created === true) {
      await run.write(base.file, undefined);
      run.outcome(
        ref,
        'deleted',
        'section removed; the file it created was left empty, so it was deleted',
      );
    } else {
      await run.writeText(base.file, file.bom + text, file.executable);
      run.outcome(ref, 'deleted', 'section removed');
    }
  }
}
