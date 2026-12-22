/**
 * The template filler: `{{h:name}}` and nothing else (docs/plan.md, section 1.3). No filters, no
 * expressions, no loops. Everything that is not a token is copied as it is, so `${{ github.ref }}`
 * in a workflow and `{{ }}` in Handlebars or JSX are safe. The renderer is versioned
 * (`RENDERER_VERSION`): the lock records which one made a base, and a change to what it outputs
 * bumps it, so old bases can still be re-rendered.
 */

import { BUILT_INS, PACKAGE_BUILT_INS, scanPlaceholders } from '../format/placeholders.js';
import { describeHiddenChar, findHiddenText } from '../validate/hidden-text.js';
import { type RenderEnv, valueToText } from './env.js';
import type { RenderIssue } from './issues.js';

export const RENDERER_VERSION = 1;

/** The most hidden characters one issue names; the count says the rest. */
const MAX_NAMED = 3;

function unavailable(name: string, env: RenderEnv): string {
  if (PACKAGE_BUILT_INS.includes(name)) {
    return env.part === 'root'
      ? `{{h:${name}}} has no value in the root part, which is applied once for every package.`
      : `{{h:${name}}} needs a target package and none was given.`;
  }
  return `{{h:${name}}} has no value: the package manager of this repository is unknown (no "packageManager" field and no lockfile).`;
}

/** Text with every token filled. Single pass: a value that contains `{{h:` is not expanded again. */
export function fillTemplate(
  text: string,
  env: RenderEnv,
  file?: string,
): { text: string; issues: RenderIssue[] } {
  const issues: RenderIssue[] = [];
  const at = file === undefined ? {} : { file };
  let out = '';
  let from = 0;
  for (const token of scanPlaceholders(text)) {
    if (!token.wellFormed) {
      issues.push({
        code: 'malformed-placeholder',
        message: `"{{h:${token.name}" is not a placeholder: write {{h:name}} with a parameter or built-in name.`,
        ...at,
      });
      continue;
    }
    let value: string | undefined;
    if (BUILT_INS.includes(token.name)) {
      value = env.builtins[token.name];
      if (value === undefined) {
        issues.push({ code: 'unavailable-builtin', message: unavailable(token.name, env), ...at });
        continue;
      }
    } else if (Object.hasOwn(env.params, token.name)) {
      value = valueToText(env.params[token.name] as string | number | boolean);
    } else {
      issues.push({
        code: 'unknown-placeholder',
        message: `{{h:${token.name}}} names no parameter of this harness and no built-in (${BUILT_INS.join(', ')}).`,
        ...at,
      });
      continue;
    }
    out += text.slice(from, token.index) + value;
    from = token.index + token.length;
  }
  return { text: out + text.slice(from), issues };
}

/** Hidden text in text that is about to be written (docs/plan.md, section 6.4). */
export function hiddenTextIssues(text: string, file: string): RenderIssue[] {
  const hidden = findHiddenText(text);
  if (hidden.length === 0) return [];
  const named = hidden
    .slice(0, MAX_NAMED)
    .map((h) => `${describeHiddenChar(h)} at line ${h.line}, column ${h.column}`)
    .join('; ');
  const more = hidden.length > MAX_NAMED ? ` and ${hidden.length - MAX_NAMED} more` : '';
  return [
    {
      code: 'hidden-text',
      file,
      message: `${file} would contain invisible text: ${named}${more}. A reviewer cannot see it but a model reads it.`,
    },
  ];
}
