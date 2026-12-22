/**
 * `when` predicates (docs/plan.md, section 1.3): data, not expressions. A parameter, a detected tool
 * or the package manager, combined with `all`, `any` and `not`. A name that does not exist is an
 * error, never false: a typo must not silently switch a file off.
 */

import { DETECTED_FACTS } from '../detect/facts.js';
import type { Predicate } from '../format/types.js';
import type { RenderEnv } from './env.js';
import { PredicateError } from './issues.js';

export function evaluatePredicate(predicate: Predicate, env: RenderEnv): boolean {
  if ('param' in predicate) {
    if (!Object.hasOwn(env.params, predicate.param)) {
      throw new PredicateError(
        `"when" names the parameter "${predicate.param}", which does not exist.`,
      );
    }
    return env.params[predicate.param] === predicate.equals;
  }
  if ('detected' in predicate) {
    if (!Object.hasOwn(DETECTED_FACTS, predicate.detected)) {
      throw new PredicateError(
        `"when" asks whether "${predicate.detected}" is detected, which is not a fact the engine knows (${Object.keys(DETECTED_FACTS).join(', ')}).`,
      );
    }
    return env.detected.has(predicate.detected);
  }
  if ('pm' in predicate) return env.pm === predicate.pm;
  if ('all' in predicate) return predicate.all.every((p) => evaluatePredicate(p, env));
  if ('any' in predicate) return predicate.any.some((p) => evaluatePredicate(p, env));
  return !evaluatePredicate(predicate.not, env);
}
