/**
 * Adapters (docs/plan.md, section 5): each turns the neutral intent of one part at one target into
 * claims, the same claims `src/modes` plans for `files/` entries. They are part of the engine,
 * versioned and pure: the lock records each adapter's version, and an old base is re-rendered by the
 * version that made it, so a change to what an adapter writes is a new version.
 */

import type { Part } from '../format/types.js';
import type { KeysClaim, OwnedClaim, SectionClaim } from '../modes/claims.js';
import type { RenderedIntent } from '../render/part.js';

export type AdapterId = 'agents-md' | 'claude-code';

export interface AdapterContext {
  /** The harness id, `<namespace>/<name>`: it names section markers and the engine's directories. */
  harness: string;
  part: Part;
  /** Repository-relative, forward-slash, `.` for the root: where the part is applied. */
  target: string;
}

export type AdapterClaim = OwnedClaim | SectionClaim | KeysClaim;

export interface AdapterWrite {
  claim: AdapterClaim;
  /** The intent items behind it, as harness paths, so the plan can say where a write comes from. */
  from: string[];
}

/** Something a tool cannot express: shown in the plan, never dropped silently. */
export interface AdapterWarning {
  adapter: AdapterId;
  /** The harness path of the intent item. */
  item: string;
  reason: string;
}

export type AdapterIssueCode =
  | 'unknown-adapter'
  | 'missing-adapter'
  | 'bad-front-matter'
  | 'forbidden-front-matter'
  | 'forbidden-path'
  | 'forbidden-setting'
  | 'unsafe-allow'
  | 'bad-hook'
  | 'bad-path'
  | 'duplicate-write';

/** Something the engine refuses to write: a render with any issue must not be written. */
export interface AdapterIssue {
  code: AdapterIssueCode;
  adapter?: AdapterId;
  /** The harness path of the intent item, or the repository path of the write. */
  item?: string;
  message: string;
}

export interface AdapterOutput {
  writes: AdapterWrite[];
  warnings: AdapterWarning[];
  issues: AdapterIssue[];
}

export interface Adapter {
  id: AdapterId;
  version: string;
  render(intent: RenderedIntent, ctx: AdapterContext): AdapterOutput;
}
