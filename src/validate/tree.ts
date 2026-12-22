import { fileSystemAliasReason } from '../format/executables.js';
import type { Part } from '../format/types.js';
import { type Context, fileEntries, intentOf, PARTS, partsInScope, sourcePath } from './context.js';

/** Why a destination path is unsafe, or `undefined` when it is a plain path inside its root. */
export function unsafePathReason(path: string): string | undefined {
  if (path.startsWith('/')) return 'is absolute';
  if (path.includes('\\')) return 'contains a backslash';
  const segments = path.split('/');
  if (segments.some((s) => s === '' || s === '.')) return 'has an empty or "." segment';
  if (segments.includes('..')) return 'leaves its root with ".."';
  if (segments.some((s) => s.toLowerCase() === '.git')) return 'writes into .git';
  if (segments[0]?.toLowerCase() === '.harnessed') {
    return 'writes into .harnessed/, which the engine reserves';
  }
  return fileSystemAliasReason(path);
}

const TOP_LEVEL_FILES = new Set(['harness.json', 'permissions.json', 'README.md']);
const TOP_LEVEL_DIRS = ['files/root/', 'files/package/', 'intent/', 'evals/', 'fixtures/'];
const INTENT_KINDS = ['instructions', 'rules', 'skills', 'agents', 'commands', 'hooks'] as const;
/** Harness files a person or a model reads, so they must be text the hidden-text check can see. */
const MUST_BE_TEXT_PREFIXES = ['intent/', 'evals/'];

/**
 * Binary files skip the hidden-text check, so a text file must not pass as one: a NUL byte in an
 * AGENTS.md would otherwise carry hidden instructions past it.
 */
const BINARY_EXTENSIONS = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'avif',
  'ico',
  'bmp',
  'woff',
  'woff2',
  'ttf',
  'otf',
  'eot',
  'pdf',
  'zip',
  'gz',
  'tgz',
  'wasm',
  'mp3',
  'mp4',
  'webm',
  'ogg',
  'wav',
]);

function mayBeBinary(path: string, mode: string, template: boolean | undefined): boolean {
  if (template === true || (mode !== 'owned' && mode !== 'seed')) return false;
  const dot = path.lastIndexOf('.');
  return dot !== -1 && BINARY_EXTENSIONS.has(path.slice(dot + 1).toLowerCase());
}

type IntentListKind = 'instructions' | 'rules' | 'agents' | 'commands';
const MARKDOWN_KINDS: readonly IntentListKind[] = ['instructions', 'rules', 'agents', 'commands'];

export function checkTree(ctx: Context): void {
  const { source, manifest, issues } = ctx;
  const inScope = new Set(partsInScope(manifest));

  for (const [path, file] of source) {
    if (file.symlink) {
      issues.error('symlink', 'is a symbolic link; a harness holds plain files only.', {
        file: path,
      });
      continue;
    }
    const known = TOP_LEVEL_FILES.has(path) || TOP_LEVEL_DIRS.some((d) => path.startsWith(d));
    if (!known) {
      issues.error(
        'undeclared-file',
        'is not part of the harness format (harness.json, permissions.json, README.md, files/, intent/, evals/, fixtures/); remove it.',
        { file: path },
      );
    }
    const mustBeText =
      TOP_LEVEL_FILES.has(path) || MUST_BE_TEXT_PREFIXES.some((p) => path.startsWith(p));
    if (mustBeText && ctx.text(path) === undefined) {
      issues.error('not-text', 'must be UTF-8 text.', { file: path });
    }
  }

  for (const part of PARTS) checkFilesOfPart(ctx, part, inScope.has(part));
  checkIntentFiles(ctx, inScope);
  for (const part of PARTS) {
    if (inScope.has(part)) continue;
    for (const field of ['intent', 'checks', 'dependencies'] as const) {
      if (manifest[field]?.[part] !== undefined) {
        issues.error(
          'part-out-of-scope',
          `declares ${field} for the ${part} part, but its scope is "${manifest.scope}".`,
          { file: 'harness.json' },
        );
      }
    }
    for (const script of manifest.scripts ?? []) {
      if (script.part === part) {
        issues.error(
          'part-out-of-scope',
          `script "${script.id}" runs in the ${part} part, but the scope is "${manifest.scope}".`,
          { file: 'harness.json' },
        );
      }
    }
  }
}

function checkFilesOfPart(ctx: Context, part: Part, inScope: boolean): void {
  const { source, manifest, issues } = ctx;
  const entries = fileEntries(manifest, part);
  if (!inScope && entries.length > 0) {
    issues.error(
      'part-out-of-scope',
      `lists files for the ${part} part, but its scope is "${manifest.scope}".`,
      { file: 'harness.json' },
    );
  }
  const declared = new Set<string>();
  for (const entry of entries) {
    for (const path of entry.stub === undefined ? [entry.path] : [entry.path, entry.stub]) {
      const reason = unsafePathReason(path);
      if (reason !== undefined) {
        issues.error('unsafe-path', `files.${part} path "${path}" ${reason}.`, {
          file: 'harness.json',
        });
        continue;
      }
      if (declared.has(path)) {
        issues.error('duplicate-path', `files.${part} lists "${path}" more than once.`, {
          file: 'harness.json',
        });
        continue;
      }
      declared.add(path);
      const where = sourcePath(part, path);
      if (!source.has(where)) {
        issues.error('missing-file', `lists ${where}, which does not exist.`, {
          file: 'harness.json',
        });
      } else if (ctx.text(where) === undefined && !mayBeBinary(path, entry.mode, entry.template)) {
        issues.error(
          'not-text',
          'must be UTF-8 text: only owned or seed files with a binary extension (an image, a font, an archive) may be binary.',
          { file: where },
        );
      }
    }
  }
  const prefix = `files/${part}/`;
  for (const path of source.keys()) {
    if (!path.startsWith(prefix)) continue;
    if (!declared.has(path.slice(prefix.length))) {
      issues.error(
        'undeclared-file',
        `is not listed in harness.json files.${part}; every written file needs an entry with its mode.`,
        { file: path },
      );
    }
  }
}

function checkIntentFiles(ctx: Context, inScope: ReadonlySet<Part>): void {
  const { source, manifest, issues } = ctx;
  const referenced = new Set<string>();
  const skillDirs = new Set<string>();

  const expectUnder = (path: string, kind: string, part: Part): boolean => {
    const dir = `intent/${kind}/`;
    const rest = path.slice(dir.length);
    if (!path.startsWith(dir) || rest === '' || unsafePathReason(rest) !== undefined) {
      issues.error('unsafe-path', `intent.${part}.${kind} path "${path}" must be inside ${dir}.`, {
        file: 'harness.json',
      });
      return false;
    }
    return true;
  };

  for (const part of PARTS) {
    if (!inScope.has(part)) continue;
    const intent = intentOf(manifest, part);
    for (const kind of MARKDOWN_KINDS) {
      for (const path of intent[kind] ?? []) {
        if (!expectUnder(path, kind, part)) continue;
        if (!path.endsWith('.md')) {
          issues.error('schema', `intent.${part}.${kind} path "${path}" must be a .md file.`, {
            file: 'harness.json',
          });
        }
        referenced.add(path);
        if (!source.has(path)) {
          issues.error('missing-file', `lists ${path}, which does not exist.`, {
            file: 'harness.json',
          });
        }
      }
    }
    for (const path of intent.skills ?? []) {
      if (!expectUnder(path, 'skills', part)) continue;
      const dir = path.endsWith('/') ? path.slice(0, -1) : path;
      skillDirs.add(`${dir}/`);
      if (!source.has(`${dir}/SKILL.md`)) {
        issues.error('missing-file', `skill ${dir} has no SKILL.md.`, { file: 'harness.json' });
      }
    }
    for (const hook of intent.hooks ?? []) {
      if (!expectUnder(hook.script, 'hooks', part)) continue;
      referenced.add(hook.script);
      if (!source.has(hook.script)) {
        issues.error('missing-file', `hook script ${hook.script} does not exist.`, {
          file: 'harness.json',
        });
      }
    }
  }

  for (const path of source.keys()) {
    if (!path.startsWith('intent/')) continue;
    const kind = path.split('/')[1];
    if (!INTENT_KINDS.some((k) => k === kind)) {
      issues.error(
        'undeclared-file',
        `is not in a known intent directory (${INTENT_KINDS.join(', ')}).`,
        { file: path },
      );
      continue;
    }
    const inSkill = [...skillDirs].some((dir) => path.startsWith(dir));
    if (!referenced.has(path) && !inSkill) {
      issues.error(
        'undeclared-file',
        'is not referenced by harness.json intent; list it or remove it.',
        {
          file: path,
        },
      );
    }
  }
}
