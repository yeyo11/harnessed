/**
 * Rendering one part of a harness at one target: its `files/` tree and its neutral intent, with the
 * answers filled in and every `when` decided. Pure: the same source, manifest and environment give
 * the same bytes, which is what lets a base be re-rendered from a pinned commit and checked by hash.
 */

import { createHash } from 'node:crypto';
import type {
  FileEntry,
  HarnessManifest,
  HarnessSource,
  HookIntent,
  Intent,
  Mode,
  SourceFile,
} from '../format/types.js';
import { decodeText } from '../validate/context.js';
import { joinPath } from '../workspace/reader.js';
import type { RenderEnv } from './env.js';
import { PredicateError, type RenderIssue } from './issues.js';
import { evaluatePredicate } from './predicate.js';
import { fillTemplate, hiddenTextIssues } from './template.js';

const encoder = new TextEncoder();

/** `sha256:<hex>`, the form the lock and the consent hashes use. */
export function sha256Of(bytes: Uint8Array): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

export interface RenderedBlob {
  /** Harness-relative source path. */
  path: string;
  bytes: Uint8Array;
  /** The content as text; `undefined` for a binary file. */
  text: string | undefined;
  hash: string;
  executable: boolean;
}

export interface RenderedFile {
  /** Destination relative to the part's root, as the manifest says. */
  path: string;
  /** Destination relative to the repository. */
  destination: string;
  mode: Mode;
  bytes: Uint8Array;
  hash: string;
  /** The source file's executable bit, or the manifest's declaration. */
  executable: boolean;
  entry: FileEntry;
  /** Mode `extends`: the team's stub, seeded at `destination` of its own. */
  stub?: { path: string; destination: string; bytes: Uint8Array; hash: string };
}

export interface RenderedIntent {
  instructions: RenderedBlob[];
  rules: RenderedBlob[];
  agents: RenderedBlob[];
  commands: RenderedBlob[];
  skills: { name: string; files: RenderedBlob[] }[];
  /** Only the hooks whose `when` holds. */
  hooks: { hook: HookIntent; script: RenderedBlob }[];
  permissions: { deny: string[]; allow: string[] };
}

export interface RenderedPart {
  files: RenderedFile[];
  /** Entries of the manifest whose `when` is false here, by `path`. */
  skipped: string[];
  intent: RenderedIntent;
  /** Empty when the render can be used; otherwise nothing of it should be written. */
  issues: RenderIssue[];
}

function sourceOf(
  source: HarnessSource,
  path: string,
  issues: RenderIssue[],
): SourceFile | undefined {
  const file = source.get(path);
  if (file === undefined) {
    issues.push({ code: 'missing-file', file: path, message: `${path} is not in the harness.` });
  } else if (file.symlink) {
    issues.push({
      code: 'missing-file',
      file: path,
      message: `${path} is a symbolic link; harness files must be regular files.`,
    });
    return undefined;
  }
  return file;
}

/**
 * The file's bytes after templating (when asked) and the hidden-text check. A binary file is
 * copied as it is and cannot be a template.
 */
function renderBytes(
  file: SourceFile,
  path: string,
  template: boolean,
  env: RenderEnv,
  issues: RenderIssue[],
): Uint8Array | undefined {
  const text = decodeText(file.bytes);
  if (text === undefined) {
    if (template) {
      issues.push({
        code: 'not-text',
        file: path,
        message: `${path} is marked as a template but is not UTF-8 text.`,
      });
      return undefined;
    }
    return file.bytes;
  }
  let out = text;
  if (template) {
    const filled = fillTemplate(text, env, path);
    issues.push(...filled.issues);
    if (filled.issues.length > 0) return undefined;
    out = filled.text;
  }
  const hidden = hiddenTextIssues(out, path);
  issues.push(...hidden);
  if (hidden.length > 0) return undefined;
  return template ? encoder.encode(out) : file.bytes;
}

function blobOf(
  source: HarnessSource,
  path: string,
  env: RenderEnv,
  issues: RenderIssue[],
): RenderedBlob | undefined {
  const file = sourceOf(source, path, issues);
  if (file === undefined) return undefined;
  // Everything the adapters receive is filled: validate treats a placeholder in the intent as live.
  const bytes = renderBytes(file, path, decodeText(file.bytes) !== undefined, env, issues);
  if (bytes === undefined) return undefined;
  return {
    path,
    bytes,
    text: decodeText(bytes),
    hash: sha256Of(bytes),
    executable: file.executable,
  };
}

/** Whether the `when` holds; `undefined` (with an issue) when it names something that does not exist. */
function decide(
  when: FileEntry['when'],
  env: RenderEnv,
  path: string,
  issues: RenderIssue[],
): boolean | undefined {
  if (when === undefined) return true;
  try {
    return evaluatePredicate(when, env);
  } catch (error) {
    if (!(error instanceof PredicateError)) throw error;
    issues.push({ code: 'bad-predicate', file: path, message: `${path}: ${error.message}` });
    return undefined;
  }
}

function renderFiles(
  source: HarnessSource,
  manifest: HarnessManifest,
  env: RenderEnv,
  issues: RenderIssue[],
  skipped: string[],
): RenderedFile[] {
  const files: RenderedFile[] = [];
  for (const entry of manifest.files?.[env.part] ?? []) {
    const from = `files/${env.part}/${entry.path}`;
    issues.push(...hiddenTextIssues(entry.path, `${from} (its path)`));
    const wanted = decide(entry.when, env, from, issues);
    if (wanted !== true) {
      if (wanted === false) skipped.push(entry.path);
      continue;
    }
    const file = sourceOf(source, from, issues);
    if (file === undefined) continue;
    const bytes = renderBytes(file, from, entry.template === true, env, issues);
    if (bytes === undefined) continue;
    const rendered: RenderedFile = {
      path: entry.path,
      destination: joinPath(env.base, entry.path),
      mode: entry.mode,
      bytes,
      hash: sha256Of(bytes),
      executable: entry.executable === true || file.executable,
      entry,
    };
    if (entry.stub !== undefined) {
      const stubFrom = `files/${env.part}/${entry.stub}`;
      const stubFile = sourceOf(source, stubFrom, issues);
      const stubBytes =
        stubFile === undefined
          ? undefined
          : renderBytes(stubFile, stubFrom, entry.template === true, env, issues);
      if (stubBytes === undefined) continue;
      rendered.stub = {
        path: entry.stub,
        destination: joinPath(env.base, entry.stub),
        bytes: stubBytes,
        hash: sha256Of(stubBytes),
      };
    }
    files.push(rendered);
  }
  return files.sort((a, b) =>
    a.destination < b.destination ? -1 : a.destination > b.destination ? 1 : 0,
  );
}

function renderIntent(
  source: HarnessSource,
  intent: Intent,
  env: RenderEnv,
  issues: RenderIssue[],
): RenderedIntent {
  const many = (paths: string[] | undefined): RenderedBlob[] =>
    (paths ?? []).flatMap((p) => {
      const blob = blobOf(source, p, env, issues);
      return blob === undefined ? [] : [blob];
    });

  const skills: RenderedIntent['skills'] = [];
  for (const skill of intent.skills ?? []) {
    const dir = skill.endsWith('/') ? skill : `${skill}/`;
    const paths = [...source.keys()].filter((p) => p.startsWith(dir)).sort();
    const files = many(paths);
    skills.push({ name: dir.slice(0, -1).slice(dir.slice(0, -1).lastIndexOf('/') + 1), files });
  }

  const hooks: RenderedIntent['hooks'] = [];
  for (const hook of intent.hooks ?? []) {
    if (decide(hook.when, env, hook.script, issues) !== true) continue;
    const script = blobOf(source, hook.script, env, issues);
    if (script !== undefined) hooks.push({ hook, script });
  }

  return {
    instructions: many(intent.instructions),
    rules: many(intent.rules),
    agents: many(intent.agents),
    commands: many(intent.commands),
    skills,
    hooks,
    permissions: {
      deny: [...(intent.permissions?.deny ?? [])],
      allow: [...(intent.permissions?.allow ?? [])],
    },
  };
}

/**
 * Renders the part named by `env.part`. The caller decides what to do with `issues`: a render that
 * has any must not be written, but all of them are collected so a person sees them at once.
 */
export function renderPart(
  source: HarnessSource,
  manifest: HarnessManifest,
  env: RenderEnv,
): RenderedPart {
  const issues: RenderIssue[] = [];
  const skipped: string[] = [];
  const files = renderFiles(source, manifest, env, issues, skipped);
  const intent = renderIntent(source, manifest.intent?.[env.part] ?? {}, env, issues);
  return { files, skipped, intent, issues };
}
