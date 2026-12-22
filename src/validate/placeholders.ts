import { BUILT_INS, PACKAGE_BUILT_INS, scanPlaceholders } from '../format/placeholders.js';
import type { Part } from '../format/types.js';
import {
  type Context,
  fileEntries,
  intentOf,
  partsInScope,
  positionOf,
  sourcePath,
} from './context.js';

/** Every harness file an intent of the part refers to, skills' files included. */
function intentFiles(ctx: Context, part: Part): string[] {
  const intent = intentOf(ctx.manifest, part);
  const files = [
    ...(intent.instructions ?? []),
    ...(intent.rules ?? []),
    ...(intent.agents ?? []),
    ...(intent.commands ?? []),
    ...(intent.hooks ?? []).map((h) => h.script),
  ];
  for (const skill of intent.skills ?? []) {
    const dir = skill.endsWith('/') ? skill : `${skill}/`;
    for (const path of ctx.source.keys()) if (path.startsWith(dir)) files.push(path);
  }
  return files;
}

export function checkPlaceholders(ctx: Context): void {
  const { manifest, issues } = ctx;
  const known = new Set([...BUILT_INS, ...Object.keys(manifest.params ?? {})]);

  const checkText = (file: string, text: string, part: Part | undefined): void => {
    for (const token of scanPlaceholders(text)) {
      const at = { file, ...positionOf(text, token.index) };
      if (!token.wellFormed) {
        issues.error(
          'malformed-placeholder',
          `"{{h:${token.name}" is not a placeholder: write {{h:name}} with a parameter or built-in name.`,
          at,
        );
      } else if (!known.has(token.name)) {
        issues.error(
          'unknown-placeholder',
          `{{h:${token.name}}} names no parameter of harness.json and no built-in (${BUILT_INS.join(', ')}).`,
          at,
        );
      } else if (part === 'root' && PACKAGE_BUILT_INS.includes(token.name)) {
        issues.error(
          'placeholder-unavailable',
          `{{h:${token.name}}} has no value in the root part, which is applied once for every package.`,
          at,
        );
      }
    }
  };

  for (const part of partsInScope(manifest)) {
    for (const entry of fileEntries(manifest, part)) {
      for (const path of entry.stub === undefined ? [entry.path] : [entry.path, entry.stub]) {
        const file = sourcePath(part, path);
        const text = ctx.text(file);
        if (text === undefined) continue;
        if (entry.template === true) {
          checkText(file, text, part);
        } else if (scanPlaceholders(text).some((t) => t.wellFormed)) {
          issues.warn(
            'placeholder-in-plain-file',
            'contains {{h:…}} but is not marked "template": true, so it is written as it is.',
            { file },
          );
        }
      }
    }
    for (const file of new Set(intentFiles(ctx, part))) {
      const text = ctx.text(file);
      if (text !== undefined) checkText(file, text, part);
    }
  }

  const commands: [string, string[]][] = [];
  if (manifest.create !== undefined) commands.push(['create.command', manifest.create.command]);
  for (const script of manifest.scripts ?? []) {
    commands.push([`script "${script.id}"`, script.command]);
  }
  for (const [label, argv] of commands) {
    for (const arg of argv) {
      for (const token of scanPlaceholders(arg)) {
        if (!token.wellFormed || !known.has(token.name)) {
          issues.error(
            token.wellFormed ? 'unknown-placeholder' : 'malformed-placeholder',
            `${label} uses "${arg}", whose placeholder names no parameter and no built-in.`,
            { file: 'harness.json' },
          );
        }
      }
    }
  }
}
