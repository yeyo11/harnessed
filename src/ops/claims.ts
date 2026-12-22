/**
 * From a rendered part to the claims the modes plan over: the `files/` entries, what the adapters
 * make of the intent, and the dependencies as `keys` of the package manifest. Paths become
 * repository-relative here.
 */

import { posix } from 'node:path';
import { forbiddenWriteIssues } from '../adapters/forbidden.js';
import { isForbiddenPath } from '../format/executables.js';
import { structuredFormatFor } from '../format/markers.js';
import type { HarnessManifest, Part } from '../format/types.js';
import { type Claim, claimFile, claimId, extendsLayout, extendsLinkId } from '../modes/claims.js';
import { EditError, parseStructured, pathPointer } from '../modes/editors/structured.js';
import { decodeText } from '../modes/editors/text.js';
import type { Resolution } from '../modes/run.js';
import type { RenderedPart } from '../render/part.js';
import { resolvePointer } from '../validate/modes.js';
import { joinPath } from '../workspace/reader.js';
import { unsafeRepositoryPath } from './files.js';
import { type Adapter, type AdapterContext, OperationError } from './types.js';

export interface PartContext extends AdapterContext {}

export interface BuiltPart {
  claims: Claim[];
  warnings: string[];
  adapters: Record<string, string>;
}

function text(bytes: Uint8Array, where: string): string {
  const out = decodeText(bytes);
  if (out === undefined) throw new OperationError(`${where} is a section but is not UTF-8 text.`);
  return out;
}

/** The dependencies of a part as `keys` claims on its `package.json` or `Cargo.toml`. */
function dependencyClaims(
  manifest: HarnessManifest,
  part: Part,
  base: string,
  warnings: string[],
): Claim[] {
  const claims: Claim[] = [];
  const deps = manifest.dependencies?.[part] ?? {};
  const add = (file: string, group: string, map: Record<string, string> | undefined): void => {
    for (const [name, version] of Object.entries(map ?? {}).sort(([a], [b]) => (a < b ? -1 : 1))) {
      claims.push({
        mode: 'keys',
        file: joinPath(base, file),
        pointer: pathPointer([group, name]),
        value: version,
      });
    }
  };
  add('package.json', 'dependencies', deps.npm?.prod);
  add('package.json', 'devDependencies', deps.npm?.dev);
  add('Cargo.toml', 'dependencies', deps.cargo?.prod);
  add('Cargo.toml', 'dev-dependencies', deps.cargo?.dev);
  if (deps.go !== undefined) {
    const names = [...Object.keys(deps.go.prod ?? {}), ...Object.keys(deps.go.dev ?? {})];
    if (names.length > 0) {
      warnings.push(
        `Go dependencies (${names.join(', ')}) are not written to go.mod by this version; add them with "go get".`,
      );
    }
  }
  return claims;
}

function keysClaims(
  path: string,
  destination: string,
  bytes: Uint8Array,
  pointers: readonly string[],
): Claim[] {
  const source = decodeText(bytes);
  if (source === undefined)
    throw new OperationError(`${path} must be UTF-8 text to own keys in it.`);
  let document: unknown;
  try {
    // The harness's copy only carries values; it is read with the destination's format.
    document = parseStructured(destination, source);
  } catch (error) {
    throw new OperationError(error instanceof EditError ? error.message : String(error));
  }
  return pointers.map((pointer) => {
    const found = resolvePointer(document, pointer);
    if (!found.found) throw new OperationError(`${path} has no value at "${pointer}".`);
    return { mode: 'keys', file: destination, pointer, value: found.value };
  });
}

/** The claims of one part at one target. */
export function buildPart(
  manifest: HarnessManifest,
  rendered: RenderedPart,
  ctx: PartContext,
  adapters: readonly Adapter[],
): BuiltPart {
  const claims: Claim[] = [];
  const warnings: string[] = [];
  for (const file of rendered.files) {
    switch (file.mode) {
      case 'owned':
      case 'seed':
        claims.push({
          mode: file.mode,
          path: file.destination,
          content: file.bytes,
          executable: file.executable,
        });
        break;
      case 'section':
        claims.push({
          mode: 'section',
          file: file.destination,
          id: `${manifest.id}#${file.entry.section ?? ''}`,
          content: text(file.bytes, file.destination),
        });
        break;
      case 'keys':
        claims.push(...keysClaims(file.path, file.destination, file.bytes, file.entry.keys ?? []));
        break;
      case 'extends': {
        const layout = extendsLayout({ target: ctx.base, harness: manifest.id, path: file.path });
        const claim: Claim = { mode: 'extends', ...layout, content: file.bytes };
        // The stub file of the tree is seeded at the config's path (section 1.1), not at its own.
        if (file.stub !== undefined) claim.stub = file.stub.bytes;
        claims.push(claim);
        break;
      }
    }
  }
  const versions: Record<string, string> = {};
  for (const adapter of adapters) {
    versions[adapter.id] = adapter.version;
    const out = adapter.render(rendered.intent, ctx);
    for (const warning of out.warnings)
      warnings.push(`${adapter.id}: ${warning.item}: ${warning.reason}`);
    for (const file of out.files) {
      const content =
        typeof file.content === 'string' ? new TextEncoder().encode(file.content) : file.content;
      if (file.mode === 'section') {
        claims.push({
          mode: 'section',
          file: file.path,
          id: `${manifest.id}#${file.section ?? adapter.id}`,
          content: typeof file.content === 'string' ? file.content : text(content, file.path),
        });
      } else {
        claims.push({
          mode: file.mode,
          path: file.path,
          content,
          executable: file.executable === true,
        });
      }
    }
    for (const key of out.keys)
      claims.push({ mode: 'keys', file: key.file, pointer: key.pointer, value: key.value });
  }
  claims.push(...dependencyClaims(manifest, ctx.part, ctx.base, warnings));
  for (const claim of claims) {
    const paths = claim.mode === 'extends' ? [claim.path, claim.basePath] : [claimFile(claim)];
    for (const file of paths) {
      const unsafe = unsafeRepositoryPath(file);
      if (isForbiddenPath(file) || unsafe !== undefined) {
        throw new OperationError(
          `${manifest.id} would write ${file}, which the engine never writes${unsafe === undefined ? '' : `: ${unsafe}`}.`,
        );
      }
    }
    if (claim.mode === 'keys' && structuredFormatFor(claim.file) === undefined) {
      throw new OperationError(
        `${claim.file} is not a JSON, YAML or TOML file, so keys cannot be set in it.`,
      );
    }
  }
  // Every claim, `files/` entries included, goes through the check the adapters' own output gets:
  // a harness cannot write a refused settings key, a plugin or a widening front matter another way.
  const forbidden = forbiddenWriteIssues(claims);
  if (forbidden.length > 0) {
    throw new OperationError(
      `${manifest.id} would write what the engine never writes:\n${forbidden.map((i) => `  ${i.message}`).join('\n')}`,
    );
  }
  return { claims, warnings, adapters: versions };
}

// ---------------------------------------------------------------------------------------------
// Claims of different applications on one path (docs/plan.md, section 1.4).

/** What a claim holds, for comparing with other applications' claims. */
export type Hold =
  | { kind: 'file'; path: string }
  | { kind: 'config'; path: string }
  | { kind: 'section'; file: string; id: string }
  | { kind: 'key'; file: string; pointer: string };

export function holdsOf(claim: Claim): Hold[] {
  switch (claim.mode) {
    case 'owned':
    case 'seed':
      return [{ kind: 'file', path: claim.path }];
    case 'extends':
      return [
        { kind: 'file', path: claim.basePath },
        { kind: 'config', path: claim.path },
      ];
    case 'section':
      return [{ kind: 'section', file: claim.file, id: claim.id }];
    case 'keys':
      return [{ kind: 'key', file: claim.file, pointer: claim.pointer }];
  }
}

function fileOf(hold: Hold): string {
  return hold.kind === 'file' || hold.kind === 'config' ? hold.path : hold.file;
}

function within(pointer: string, ancestor: string): boolean {
  return pointer === ancestor || pointer.startsWith(`${ancestor}/`);
}

/** Whether two holds of different applications collide. */
export function collide(a: Hold, b: Hold): boolean {
  if (fileOf(a) !== fileOf(b)) return false;
  if (a.kind === 'file' || b.kind === 'file') return true;
  if (a.kind === 'key' && b.kind === 'key') {
    return within(a.pointer, b.pointer) || within(b.pointer, a.pointer);
  }
  // Sections side by side, keys beside sections, and two configs extending two bases compose.
  return false;
}

export function describeHold(hold: Hold): string {
  switch (hold.kind) {
    case 'file':
    case 'config':
      return hold.path;
    case 'section':
      return `${hold.file} (section ${hold.id})`;
    case 'key':
      return `${hold.file}#${hold.pointer}`;
  }
}

/** Two claims of one application on overlapping keys would fight each other. */
export function checkOwnClaims(harness: string, claims: readonly Claim[]): void {
  const holds = claims.flatMap(holdsOf).filter((hold) => hold.kind === 'key');
  for (let i = 0; i < holds.length; i++) {
    for (let j = i + 1; j < holds.length; j++) {
      const a = holds[i] as Hold;
      const b = holds[j] as Hold;
      if (collide(a, b)) {
        throw new OperationError(
          `${harness} claims both ${describeHold(a)} and ${describeHold(b)}, which overlap.`,
        );
      }
    }
  }
}

// ---------------------------------------------------------------------------------------------
// `--resolve`: answers given by path or by claim id.

/**
 * The resolutions for these claims, keyed by claim id as the modes want them. An answer may name
 * the claim id (`package.json#/scripts/lint`) or the file (`apps/web/AGENTS.md`), which then
 * answers every claim in it. `used` collects the answers that matched something.
 */
export function resolutionsFor(
  claims: readonly Claim[],
  answers: ReadonlyMap<string, Resolution>,
  used: Set<string>,
): Map<string, Resolution> {
  const out = new Map<string, Resolution>();
  const pick = (id: string, ...keys: string[]): void => {
    for (const key of [id, ...keys]) {
      const answer = answers.get(key);
      if (answer !== undefined) {
        out.set(id, answer);
        used.add(key);
        return;
      }
    }
  };
  for (const claim of claims) {
    pick(claimId(claim), claimFile(claim));
    if (claim.mode === 'extends') pick(extendsLinkId(claim), claim.path);
  }
  return out;
}

/** The base directory and path back to the root of a part at a target. */
export function partPlace(part: Part, target: string): { base: string; rootRel: string } {
  const base = part === 'root' ? '.' : target;
  const rootRel = base === '.' ? '.' : posix.relative(base, '.') || '.';
  return { base, rootRel };
}
