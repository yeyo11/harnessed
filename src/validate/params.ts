import { BUILT_INS } from '../format/placeholders.js';
import type { ParamSpec, Predicate } from '../format/types.js';
import { type Context, fileEntries, intentOf, PARTS } from './context.js';

/** Why a value does not fit the parameter, or `undefined` when it does. */
export function paramValueProblem(spec: ParamSpec, value: unknown): string | undefined {
  switch (spec.type) {
    case 'boolean':
      return typeof value === 'boolean' ? undefined : 'must be true or false';
    case 'integer':
      if (typeof value !== 'number' || !Number.isInteger(value)) return 'must be an integer';
      if (spec.minimum !== undefined && value < spec.minimum)
        return `must be ${spec.minimum} or more`;
      if (spec.maximum !== undefined && value > spec.maximum)
        return `must be ${spec.maximum} or less`;
      return undefined;
    case 'string': {
      if (typeof value !== 'string') return 'must be a string';
      if (spec.enum !== undefined && !spec.enum.includes(value)) {
        return `must be one of: ${spec.enum.join(', ')}`;
      }
      if (spec.maxLength !== undefined && [...value].length > spec.maxLength) {
        return `must be at most ${spec.maxLength} characters`;
      }
      if (spec.pattern !== undefined) {
        const regex = compilePattern(spec.pattern);
        if (regex !== undefined && !regex.test(value)) return `must match ${spec.pattern}`;
      }
      return undefined;
    }
  }
}

/** As in JSON Schema, a pattern is not anchored unless it says so with ^ and $. */
function compilePattern(pattern: string): RegExp | undefined {
  try {
    return new RegExp(pattern, 'u');
  } catch {
    return undefined;
  }
}

function* predicateParams(predicate: Predicate): Generator<{ param: string; equals: unknown }> {
  if ('param' in predicate) yield predicate;
  else if ('all' in predicate) for (const p of predicate.all) yield* predicateParams(p);
  else if ('any' in predicate) for (const p of predicate.any) yield* predicateParams(p);
  else if ('not' in predicate) yield* predicateParams(predicate.not);
}

export function checkParams(ctx: Context): void {
  const { manifest, issues } = ctx;
  const params = manifest.params ?? {};
  const at = { file: 'harness.json' };

  for (const [name, spec] of Object.entries(params)) {
    if (BUILT_INS.includes(name)) {
      issues.error('reserved-param', `parameter "${name}" has the name of a built-in.`, at);
    }
    if (spec.type === 'string' && spec.pattern !== undefined) {
      if (compilePattern(spec.pattern) === undefined) {
        issues.error(
          'bad-param',
          `parameter "${name}" has a pattern that is not a valid regular expression.`,
          at,
        );
      }
    }
    if (spec.type === 'integer' && spec.minimum !== undefined && spec.maximum !== undefined) {
      if (spec.minimum > spec.maximum) {
        issues.error('bad-param', `parameter "${name}" has a minimum above its maximum.`, at);
      }
    }
    const problem = paramValueProblem(spec, spec.default);
    if (problem !== undefined) {
      issues.error('bad-param', `parameter "${name}" has a default that ${problem}.`, at);
    }
  }

  const predicates: [string, Predicate][] = [];
  for (const part of PARTS) {
    for (const entry of fileEntries(manifest, part)) {
      if (entry.when !== undefined) predicates.push([`files.${part} "${entry.path}"`, entry.when]);
    }
    for (const hook of intentOf(manifest, part).hooks ?? []) {
      if (hook.when !== undefined) predicates.push([`hook ${hook.script}`, hook.when]);
    }
  }
  for (const [label, predicate] of predicates) {
    for (const { param, equals } of predicateParams(predicate)) {
      const spec = params[param];
      if (spec === undefined) {
        issues.error(
          'unknown-param',
          `${label} has a "when" on parameter "${param}", which harness.json does not declare.`,
          at,
        );
        continue;
      }
      const problem = paramValueProblem(spec, equals);
      if (problem !== undefined) {
        issues.error(
          'unknown-param',
          `${label} compares parameter "${param}" with a value that ${problem}, so it can never match.`,
          at,
        );
      }
    }
  }
}
