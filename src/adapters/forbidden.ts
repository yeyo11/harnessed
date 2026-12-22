/**
 * What the engine never writes in v1, whoever asks (docs/plan.md, section 5): the settings keys of
 * past CVEs, MCP servers and plugins. The adapters never produce them, and this check runs over every
 * claim of an application, `files/` entries included, so a harness cannot write them another way.
 */

import { type ParseError, parse as parseJsonc } from 'jsonc-parser';
import {
  FORBIDDEN_SETTINGS_POINTERS,
  isForbiddenPath,
  isToolSettingsFile,
  pointerWithin,
} from '../format/executables.js';
import type { Claim } from '../modes/claims.js';
import { claimFile } from '../modes/claims.js';
import { resolvePointer } from '../validate/modes.js';
import { FORBIDDEN_FRONT_MATTER } from './claude-code.js';
import { readFrontMatter } from './front-matter.js';
import type { AdapterIssue } from './types.js';

/**
 * Settings keys that make Claude Code run a command of the repository's choosing, or reach outside
 * it, beyond those section 5 names: they are refused for the same reason `apiKeyHelper` is.
 */
export const COMMAND_SETTINGS_POINTERS: readonly string[] = [
  '/awsAuthRefresh',
  '/awsCredentialExport',
  '/otelHeadersHelper',
  '/statusLine',
  '/permissions/additionalDirectories',
];

export const REFUSED_SETTINGS_POINTERS: readonly string[] = [
  ...FORBIDDEN_SETTINGS_POINTERS,
  ...COMMAND_SETTINGS_POINTERS,
];

const decoder = new TextDecoder('utf-8', { fatal: false });

/** Pointers of `refused` that a value written at `pointer` sets. */
function refusedUnder(pointer: string, value: unknown): string[] {
  return REFUSED_SETTINGS_POINTERS.filter((refused) => {
    if (pointerWithin(pointer, refused)) return true;
    if (!pointerWithin(refused, pointer)) return false;
    return resolvePointer(value, refused.slice(pointer.length)).found;
  });
}

function wholeFileContents(claim: Claim): Uint8Array[] {
  switch (claim.mode) {
    case 'owned':
    case 'seed':
      return [claim.content];
    case 'extends':
      return claim.stub === undefined ? [claim.content] : [claim.content, claim.stub];
    default:
      return [];
  }
}

/** Markdown Claude Code reads front matter from, and acts on `hooks` or `mcpServers` in. */
function isClaudeMarkdown(path: string): boolean {
  return /(^|\/)\.claude\/(agents|commands|skills)\/.+\.md$/i.test(path);
}

export function forbiddenWriteIssues(claims: readonly Claim[]): AdapterIssue[] {
  const issues: AdapterIssue[] = [];
  for (const claim of claims) {
    const file = claimFile(claim);
    const paths = claim.mode === 'extends' ? [file, claim.basePath] : [file];
    for (const path of paths) {
      if (isForbiddenPath(path)) {
        issues.push({
          code: 'forbidden-path',
          item: path,
          message: `${path}: MCP servers are left out of v1; the engine never writes this file.`,
        });
      }
      if (path.split('/').includes('.claude-plugin')) {
        issues.push({
          code: 'forbidden-path',
          item: path,
          message: `${path}: a ".claude-plugin" directory loads as a plugin with its own hooks and servers; plugins are left out of v1.`,
        });
      }
    }

    if (isToolSettingsFile(file)) {
      const found = new Set<string>();
      if (claim.mode === 'keys') {
        for (const pointer of refusedUnder(claim.pointer, claim.value)) found.add(pointer);
      }
      for (const content of wholeFileContents(claim)) {
        const text = decoder.decode(content).replace(/^\uFEFF/, '');
        const errors: ParseError[] = [];
        const value: unknown =
          text.trim() === '' ? {} : parseJsonc(text, errors, { allowTrailingComma: true });
        if (errors.length > 0) {
          issues.push({
            code: 'forbidden-setting',
            item: file,
            message: `${file}: the settings cannot be read, so the keys the engine never writes cannot be ruled out.`,
          });
          continue;
        }
        for (const pointer of refusedUnder('', value)) found.add(pointer);
      }
      for (const pointer of [...found].sort()) {
        issues.push({
          code: 'forbidden-setting',
          item: file,
          message: `${file}: "${pointer}" is a settings key the engine never writes in v1.`,
        });
      }
    }

    if (isClaudeMarkdown(file)) {
      for (const content of wholeFileContents(claim)) {
        const fm = readFrontMatter(decoder.decode(content));
        if (!fm.ok) {
          issues.push({
            code: 'forbidden-front-matter',
            item: file,
            message: `${file}: ${fm.reason}, so hooks and servers in it cannot be ruled out.`,
          });
          continue;
        }
        const keys = FORBIDDEN_FRONT_MATTER.filter((k) => Object.hasOwn(fm.data, k));
        if (keys.length > 0) {
          issues.push({
            code: 'forbidden-front-matter',
            item: file,
            message: `${file}: ${keys.map((k) => `"${k}"`).join(', ')} in front matter would run or reach things outside the permissions manifest; the engine never writes it.`,
          });
        }
      }
    }
  }
  return issues;
}
