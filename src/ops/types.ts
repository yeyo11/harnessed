/**
 * The seams of the operations: where harnesses come from (libraries, task E7), how the neutral
 * intent becomes files (adapters, E6) and how a command runs (execution, E5). The operations take
 * them as arguments, so each can be replaced, and tests can give their own.
 */

import type { HarnessManifest, HarnessSource, Part, Revocation } from '../format/types.js';
import type { LockSource } from '../lock/types.js';
import type { RenderedIntent } from '../render/part.js';

/** One harness at one pinned commit, read and checked. */
export interface LoadedHarness {
  manifest: HarnessManifest;
  source: HarnessSource;
  pin: LockSource;
}

export interface HarnessProvider {
  /** The versions of a harness that can be offered. */
  versions(id: string): Promise<string[]>;
  /** A harness at `version`, or at its latest version. Validated: a harness with errors is refused. */
  resolve(id: string, version?: string): Promise<LoadedHarness>;
  /** The harness exactly as the lock pinned it; refuses a tree that differs from the pin. */
  load(pin: LockSource): Promise<LoadedHarness>;
  /**
   * The revocation of the library's index that covers an applied version, if any. A provider with
   * no index (a directory read as it is) has no such method.
   */
  revocation?(id: string, version: string, commit: string): Promise<Revocation | undefined>;
}

export interface AdapterContext {
  harness: string;
  part: Part;
  /** The application's target, repository-relative (`.` for the root). */
  target: string;
  /** Where the part's paths start: `.` for the root part, the target for the package part. */
  base: string;
  /** The path from `base` back to the repository root. */
  rootRel: string;
}

export interface AdapterFile {
  /** Repository-relative: a package's hooks go to the root's settings (docs/plan.md, section 3.2). */
  path: string;
  mode: 'owned' | 'seed' | 'section';
  content: Uint8Array | string;
  /** Mode `section`: the name after `#` in the markers. */
  section?: string;
  executable?: boolean;
}

export interface AdapterKey {
  /** Repository-relative structured file. */
  file: string;
  pointer: string;
  value: unknown;
}

export interface AdapterOutput {
  files: AdapterFile[];
  keys: AdapterKey[];
  /** What the tool cannot express; shown in the plan, never dropped silently. */
  warnings: { item: string; reason: string }[];
}

/** docs/plan.md, section 5, over the renderer's output. */
export interface Adapter {
  id: string;
  version: string;
  render(intent: RenderedIntent, ctx: AdapterContext): AdapterOutput;
}

export interface ExecRequest {
  /** Program and arguments; never a shell line. */
  argv: readonly string[];
  cwd: string;
  timeoutMs: number;
}

export interface ExecResult {
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** Runs one command: argv only, a timeout, output captured, an environment with no credentials. */
export type Exec = (request: ExecRequest) => Promise<ExecResult>;

/** A plain-English refusal of an operation, meant to be shown as it is. */
export class OperationError extends Error {
  override readonly name = 'OperationError';
}
