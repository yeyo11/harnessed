/**
 * Turning the answers a person (or Claudio's form) gave into the values a render uses. Answers are
 * recorded in the lock and reused by `update`, so a value that was valid when recorded is checked
 * again against the version's own spec.
 */

import { BUILT_INS } from '../format/placeholders.js';
import type { ParamSpec } from '../format/types.js';
import { findHiddenText } from '../validate/hidden-text.js';
import { paramValueProblem } from '../validate/params.js';
import type { ParamValue } from './env.js';
import type { RenderIssue } from './issues.js';

export interface ResolvedParams {
  /** One value per declared parameter: the answer, or the default. */
  values: Record<string, ParamValue>;
  /** The parameters nobody answered, so a caller can say which ones took their default. */
  defaulted: string[];
  issues: RenderIssue[];
}

/** A line break or other control character would let an answer add lines to a file it fills. */
const CONTROL = /\p{Cc}/u;

function answerProblem(spec: ParamSpec, value: unknown): string | undefined {
  const problem = paramValueProblem(spec, value);
  if (problem !== undefined) return problem;
  if (typeof value !== 'string') return undefined;
  if (CONTROL.test(value)) return 'must not contain a line break or other control character';
  const hidden = findHiddenText(value, 1)[0];
  return hidden === undefined
    ? undefined
    : 'must not contain zero-width, bidirectional, tag or other invisible format characters';
}

export function resolveParams(
  specs: Readonly<Record<string, ParamSpec>> | undefined,
  answers: Readonly<Record<string, unknown>> = {},
): ResolvedParams {
  const declared = specs ?? {};
  const values: Record<string, ParamValue> = {};
  const defaulted: string[] = [];
  const issues: RenderIssue[] = [];

  for (const name of Object.keys(answers).sort()) {
    if (!(name in declared)) {
      const builtin = BUILT_INS.includes(name) ? ' (a built-in; the engine fills it)' : '';
      issues.push({
        code: 'unknown-answer',
        file: name,
        message: `"${name}" is not a parameter of this harness${builtin}.`,
      });
    }
  }
  for (const [name, spec] of Object.entries(declared).sort(([a], [b]) => (a < b ? -1 : 1))) {
    const given = Object.hasOwn(answers, name);
    const value = given ? answers[name] : spec.default;
    const problem = answerProblem(spec, value);
    if (problem !== undefined) {
      issues.push({
        code: 'bad-answer',
        file: name,
        message: `The answer for "${name}" ${problem}.`,
      });
      continue;
    }
    values[name] = value as ParamValue;
    if (!given) defaulted.push(name);
  }
  return { values, defaulted, issues };
}
