/**
 * The state of one planned operation on one application: the files as they were, the files as the
 * plan leaves them, and what it found. Claims that share a file see each other's edits, so several
 * sections or keys in one file compose in order.
 */

import type { Mode } from '../format/types.js';
import type { ClaimRecords } from '../lock/types.js';
import { bytesEqual, type MergeOptions, type MergeResult, mergeFile } from '../merge/merge-file.js';
import { EditError, editorFor, parseStructured } from './editors/structured.js';
import { decodeText, encodeText } from './editors/text.js';

export interface FileState {
  content: Uint8Array;
  executable: boolean;
}

/** Reads a repository file as it is before the operation; `undefined` when it does not exist. */
export type ReadFile = (path: string) => FileState | undefined | Promise<FileState | undefined>;

/**
 * The person's answer for one claim. For a conflict: `ours` keeps the team's content, `theirs`
 * takes the harness's, `content` is the merged result. For an existing path at apply (a decision):
 * `skip` (= `ours`, the default) keeps the team's and drops the claim, `replace` (= `theirs`)
 * writes the harness's, `adopt` keeps the team's as the current version and the harness's as base.
 * For `keys`, `content` is the value as JSON text.
 */
export type Resolution =
  'ours' | 'theirs' | 'skip' | 'replace' | 'adopt' | { content: string | Uint8Array };

export type NormalResolution = 'ours' | 'theirs' | 'adopt' | { content: string | Uint8Array };

export class ResolutionError extends Error {
  override readonly name = 'ResolutionError';
}

export interface FileChange {
  path: string;
  /** Absent when the operation creates the file. */
  before?: FileState;
  /** Absent when the operation deletes the file. */
  after?: FileState;
}

export type OutcomeKind =
  | 'created'
  | 'unchanged'
  | 'updated'
  | 'merged'
  | 'replaced'
  | 'adopted'
  | 'skipped'
  | 'kept'
  | 'deleted'
  | 'resolved';

export interface Outcome {
  claim: string;
  mode: Mode;
  path: string;
  kind: OutcomeKind;
  /** Plain English, for the plan and the commit message. */
  detail: string;
  /** The person should read it: their content was kept, a file they deleted stays deleted, … */
  attention: boolean;
}

export interface Decision {
  claim: string;
  mode: Mode;
  path: string;
  detail: string;
  options: NormalResolution[];
  chosen: NormalResolution;
  /** True when the person did not answer and the default was taken. */
  defaulted: boolean;
}

export type ConflictKind = 'content' | 'value' | 'markers' | 'structure' | 'unreadable';

export interface Conflict {
  claim: string;
  mode: Mode;
  path: string;
  kind: ConflictKind;
  detail: string;
  /** The answers that can settle it. */
  options: ('ours' | 'theirs' | 'content')[];
  /** Whole files and sections: the merge with conflict markers, when it is text. */
  merged?: string;
  /** Keys: the three values. */
  values?: { base: unknown; current: unknown; next: unknown };
}

export interface ClaimRef {
  id: string;
  mode: Mode;
  path: string;
}

export interface RunOptions {
  read: ReadFile;
  resolutions?: ReadonlyMap<string, Resolution>;
  merge?: MergeOptions;
}

export type StructuredRead =
  | { kind: 'absent' }
  | { kind: 'unreadable'; detail: string }
  | { kind: 'ok'; text: string; value: unknown; executable: boolean };

export class Run {
  readonly outcomes: Outcome[] = [];
  readonly decisions: Decision[] = [];
  readonly conflicts: Conflict[] = [];
  readonly records: Required<ClaimRecords> = {
    files: [],
    sections: [],
    keys: [],
    seeds: [],
    dropped: [],
  };
  private readonly originals = new Map<string, FileState | undefined>();
  private readonly current = new Map<string, FileState | undefined>();
  private readonly prunes: (() => void | Promise<void>)[] = [];

  constructor(private readonly options: RunOptions) {}

  async original(path: string): Promise<FileState | undefined> {
    if (!this.originals.has(path)) this.originals.set(path, await this.options.read(path));
    return this.originals.get(path);
  }

  async read(path: string): Promise<FileState | undefined> {
    if (this.current.has(path)) return this.current.get(path);
    return this.original(path);
  }

  async write(path: string, state: FileState | undefined): Promise<void> {
    await this.original(path);
    this.current.set(path, state);
  }

  async readText(
    path: string,
  ): Promise<{ text: string; executable: boolean } | 'binary' | undefined> {
    const state = await this.read(path);
    if (state === undefined) return undefined;
    const text = decodeText(state.content);
    return text === undefined ? 'binary' : { text, executable: state.executable };
  }

  async writeText(path: string, text: string, executable: boolean): Promise<void> {
    await this.write(path, { content: encodeText(text), executable });
  }

  async readStructured(path: string, original = false): Promise<StructuredRead> {
    const state = original ? await this.original(path) : await this.read(path);
    if (state === undefined) return { kind: 'absent' };
    if (editorFor(path) === undefined) {
      return { kind: 'unreadable', detail: `${path} is not a JSON, YAML or TOML file` };
    }
    const text = decodeText(state.content);
    if (text === undefined) return { kind: 'unreadable', detail: `${path} is not UTF-8 text` };
    try {
      return { kind: 'ok', text, value: parseStructured(path, text), executable: state.executable };
    } catch (error) {
      return {
        kind: 'unreadable',
        detail: error instanceof EditError ? error.message.replace(/\.$/, '') : String(error),
      };
    }
  }

  resolution(id: string): NormalResolution | undefined {
    const answer = this.options.resolutions?.get(id);
    if (answer === 'skip') return 'ours';
    if (answer === 'replace') return 'theirs';
    return answer;
  }

  /** The answer to a conflict; `adopt` is refused, since there is nothing new to adopt. */
  conflictResolution(id: string): Exclude<NormalResolution, 'adopt'> | undefined {
    const answer = this.resolution(id);
    if (answer === 'adopt') {
      throw new ResolutionError(
        `"${id}" has a conflict; answer ours, theirs or a file with the merged content ("adopt" is for an existing file at apply).`,
      );
    }
    return answer;
  }

  /** Records a decision, taking the person's answer or the default. */
  decide(
    ref: ClaimRef,
    detail: string,
    options: NormalResolution[],
    fallback: NormalResolution,
  ): NormalResolution {
    const answer = this.resolution(ref.id);
    if (answer === 'adopt' && !options.includes('adopt')) {
      throw new ResolutionError(`"${ref.id}" cannot be adopted; answer ours or theirs.`);
    }
    const chosen = answer ?? fallback;
    this.decisions.push({
      claim: ref.id,
      mode: ref.mode,
      path: ref.path,
      detail,
      options,
      chosen,
      defaulted: answer === undefined,
    });
    return chosen;
  }

  outcome(ref: ClaimRef, kind: OutcomeKind, detail: string, attention = false): void {
    this.outcomes.push({ claim: ref.id, mode: ref.mode, path: ref.path, kind, detail, attention });
  }

  conflict(ref: ClaimRef, conflict: Omit<Conflict, 'claim' | 'mode' | 'path'>): void {
    this.conflicts.push({ claim: ref.id, mode: ref.mode, path: ref.path, ...conflict });
  }

  drop(ref: ClaimRef): void {
    this.records.dropped.push({ claim: ref.id, reason: 'skipped' });
  }

  merge(base: Uint8Array, current: Uint8Array, next: Uint8Array): Promise<MergeResult> {
    return mergeFile(base, current, next, this.options.merge);
  }

  /** Work that must run after every claim of the operation, such as pruning emptied containers. */
  later(task: () => void | Promise<void>): void {
    this.prunes.push(task);
  }

  async finish(): Promise<FileChange[]> {
    for (const task of this.prunes) await task();
    const changes: FileChange[] = [];
    for (const [path, after] of this.current) {
      const before = this.originals.get(path);
      if (before === undefined && after === undefined) continue;
      if (
        before !== undefined &&
        after !== undefined &&
        before.executable === after.executable &&
        bytesEqual(before.content, after.content)
      ) {
        continue;
      }
      const change: FileChange = { path };
      if (before !== undefined) change.before = before;
      if (after !== undefined) change.after = after;
      changes.push(change);
    }
    return changes;
  }
}

/** The bytes a `content` resolution carries. */
export function resolutionBytes(answer: { content: string | Uint8Array }): Uint8Array {
  return typeof answer.content === 'string' ? encodeText(answer.content) : answer.content;
}

export function resolutionText(answer: { content: string | Uint8Array }): string {
  return typeof answer.content === 'string'
    ? answer.content
    : Buffer.from(answer.content).toString('utf8');
}
