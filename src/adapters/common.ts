/** Helpers both adapters use to place what they write. */

import type { Part } from '../format/types.js';
import type { RenderedBlob, RenderedIntent } from '../render/part.js';
import { joinPath } from '../workspace/reader.js';
import type { AdapterContext } from './types.js';

export { joinPath };

/** The section the part's instructions go into: the root part and a package part may share a directory. */
export function instructionsSection(part: Part): string {
  return part === 'root' ? 'root-instructions' : 'instructions';
}

/** The text of an intent file; the renderer already refused anything that is not UTF-8 text. */
export function textOf(blob: RenderedBlob): string {
  return blob.text ?? '';
}

/** The path below an intent directory (`intent/rules/a/b.md` → `a/b.md`). */
export function below(path: string, dir: string): string {
  const prefix = dir.endsWith('/') ? dir : `${dir}/`;
  return path.startsWith(prefix)
    ? path.slice(prefix.length)
    : path.slice(path.lastIndexOf('/') + 1);
}

export function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

/** The name of an intent markdown file: its file name without `.md`. */
export function markdownName(path: string): string {
  return baseName(path).replace(/\.md$/i, '');
}

/**
 * Where the engine puts a harness part's own files of a kind (`rules`, `hooks`), relative to the
 * target: under the harness's full id, so two namespaces never share a path, and under the part,
 * since a repository without a workspace applies both parts at its root.
 */
export function engineRel(ctx: AdapterContext, kind: string, rest: string): string {
  return `.claude/${kind}/harnessed/${ctx.harness}/${ctx.part}/${rest}`;
}

/** A control character in a path would break the hook command line it ends up in. */
export function hasControl(text: string): boolean {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the point is to find them
  return /[\u0000-\u001f\u007f]/.test(text);
}

/**
 * A skill's directory in the harness, with its trailing slash: the shortest directory named after
 * the skill that holds a SKILL.md and every file of the skill. `undefined` without such a SKILL.md.
 */
export function skillDir(skill: RenderedIntent['skills'][number]): string | undefined {
  const candidates = skill.files
    .filter((b) => baseName(b.path) === 'SKILL.md')
    .map((b) => b.path.slice(0, -'SKILL.md'.length))
    .filter((dir) => dir.endsWith(`/${skill.name}/`))
    .filter((dir) => skill.files.every((b) => b.path.startsWith(dir)))
    .sort((a, b) => a.length - b.length);
  return candidates[0];
}
