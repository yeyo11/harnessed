/** Why a render cannot proceed. Plain English, one sentence, naming the file where there is one. */

export type RenderIssueCode =
  /** A `{{h:` that is not followed by a valid name and `}}`. */
  | 'malformed-placeholder'
  | 'unknown-placeholder'
  /** A built-in with no value here: `package.*` in the root part, or `pm` when it is unknown. */
  | 'unavailable-builtin'
  | 'unknown-answer'
  | 'bad-answer'
  | 'hidden-text'
  /** A `when` that names a parameter or a detected fact that does not exist. */
  | 'bad-predicate'
  | 'missing-file'
  | 'not-text';

export interface RenderIssue {
  code: RenderIssueCode;
  message: string;
  /** Harness-relative path, or the parameter's name for an answer. */
  file?: string;
}

/** Thrown only by `evaluatePredicate`; the render functions turn it into an issue. */
export class PredicateError extends Error {}
