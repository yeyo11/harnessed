/**
 * The little that is read from a directory's own manifest: its name and what it depends on. One
 * reader per ecosystem, all tolerant: a manifest that is absent or does not parse is `undefined`,
 * because detection must describe a half-broken repository, not refuse it.
 */

import type { Ecosystem } from '../format/types.js';
import type { RepoReader } from './reader.js';
import { joinPath } from './reader.js';
import { scanToml, tomlString, tomlStrings } from './toml.js';

export interface DependencyRef {
  name: string;
  /** The version requirement as written, when there is one. */
  spec: string | undefined;
  /** Where it is declared: `devDependencies`, `dev-dependencies`, `require (indirect)`. */
  where: string;
}

export interface ProjectManifest {
  ecosystem: Ecosystem;
  /** Repository-relative path of the manifest file. */
  file: string;
  name: string | undefined;
  dependencies: Map<string, DependencyRef>;
}

export const MANIFEST_FILE: Record<Ecosystem, string> = {
  npm: 'package.json',
  cargo: 'Cargo.toml',
  go: 'go.mod',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

const NPM_DEPENDENCY_KEYS = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
] as const;

export interface PackageJson extends ProjectManifest {
  packageManager: string | undefined;
  /** The `workspaces` patterns, either form (`[...]` or `{ packages: [...] }`). */
  workspaces: string[];
}

export function readPackageJson(reader: RepoReader, dir: string): PackageJson | undefined {
  const file = joinPath(dir, MANIFEST_FILE.npm);
  const text = reader.readText(file);
  if (text === undefined) return undefined;
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(data)) return undefined;
  const dependencies = new Map<string, DependencyRef>();
  for (const where of NPM_DEPENDENCY_KEYS) {
    const group = data[where];
    if (!isRecord(group)) continue;
    for (const [name, spec] of Object.entries(group)) {
      if (!dependencies.has(name)) {
        dependencies.set(name, { name, spec: typeof spec === 'string' ? spec : undefined, where });
      }
    }
  }
  const workspaces = data.workspaces;
  return {
    ecosystem: 'npm',
    file,
    name: typeof data.name === 'string' ? data.name : undefined,
    dependencies,
    packageManager: typeof data.packageManager === 'string' ? data.packageManager : undefined,
    workspaces: isRecord(workspaces) ? stringList(workspaces.packages) : stringList(workspaces),
  };
}

const CARGO_DEPENDENCY_TABLES = new Set(['dependencies', 'dev-dependencies', 'build-dependencies']);

/**
 * The position of the dependency table in a table path, when the path is one: `dependencies`,
 * `workspace.dependencies` and `target.<cfg>.dependencies`, each of them also as `[….<name>]`.
 */
function cargoDependencyTable(path: string[]): number | undefined {
  for (const at of [0, 1, 2]) {
    const name = path[at];
    if (name === undefined || !CARGO_DEPENDENCY_TABLES.has(name)) continue;
    const lead = path[0];
    if (at === 0 || (at === 1 && lead === 'workspace') || (at === 2 && lead === 'target'))
      return at;
  }
  return undefined;
}

export interface CargoManifest extends ProjectManifest {
  workspace: { members: string[]; exclude: string[] } | undefined;
}

export function readCargoToml(reader: RepoReader, dir: string): CargoManifest | undefined {
  const file = joinPath(dir, MANIFEST_FILE.cargo);
  const text = reader.readText(file);
  if (text === undefined) return undefined;
  const { tables, entries } = scanToml(text);

  const dependencies = new Map<string, DependencyRef>();
  const add = (path: string[], name: string, spec: string | undefined, at: number): void => {
    if (!dependencies.has(name)) {
      dependencies.set(name, { name, spec, where: path.slice(0, at + 1).join('.') });
    }
  };
  for (const path of tables) {
    const at = cargoDependencyTable(path);
    const name = at === undefined ? undefined : path[at + 1];
    if (at !== undefined && name !== undefined) add(path, name, undefined, at);
  }
  for (const entry of entries) {
    const at = cargoDependencyTable(entry.table);
    if (at === undefined) continue;
    const spec = tomlString(entry.raw);
    if (entry.table.length === at + 1) {
      const name = entry.key[0];
      if (name !== undefined) add(entry.table, name, entry.key.length === 1 ? spec : undefined, at);
    } else {
      const name = entry.table[at + 1];
      if (name !== undefined && entry.key.join('.') === 'version') add(entry.table, name, spec, at);
    }
  }

  const value = (table: string, key: string): string | undefined =>
    entries.find((e) => e.table.length === 1 && e.table[0] === table && e.key.join('.') === key)
      ?.raw;
  const hasWorkspace = tables.some((t) => t[0] === 'workspace' && t.length === 1);
  const members = tomlStrings(value('workspace', 'members') ?? '') ?? [];
  const exclude = tomlStrings(value('workspace', 'exclude') ?? '') ?? [];
  const name = tomlString(value('package', 'name') ?? '');
  return {
    ecosystem: 'cargo',
    file,
    name,
    dependencies,
    workspace:
      hasWorkspace || members.length > 0 || exclude.length > 0 ? { members, exclude } : undefined,
  };
}

interface GoDirective {
  verb: string;
  args: string[];
  indirect: boolean;
}

function goWord(word: string): string {
  const quoted = /^(["`])(.*)\1$/.exec(word);
  return quoted?.[2] ?? word;
}

/** The directives of a `go.mod` or `go.work`: `verb args` lines and `verb ( … )` blocks. */
function goDirectives(text: string): GoDirective[] {
  const out: GoDirective[] = [];
  let block: string | undefined;
  for (const line of text.split('\n')) {
    const comment = line.indexOf('//');
    const code = (comment === -1 ? line : line.slice(0, comment)).trim();
    const indirect = comment !== -1 && /^\/\/\s*indirect\b/.test(line.slice(comment));
    if (code === '') continue;
    const words = code.split(/\s+/).map(goWord);
    if (block !== undefined) {
      if (code === ')') block = undefined;
      else out.push({ verb: block, args: words, indirect });
    } else if (words[1] === '(' && words.length === 2) {
      block = words[0];
    } else if (words[0] !== undefined) {
      out.push({ verb: words[0], args: words.slice(1), indirect });
    }
  }
  return out;
}

export function readGoMod(reader: RepoReader, dir: string): ProjectManifest | undefined {
  const file = joinPath(dir, MANIFEST_FILE.go);
  const text = reader.readText(file);
  if (text === undefined) return undefined;
  const directives = goDirectives(text);
  const dependencies = new Map<string, DependencyRef>();
  for (const d of directives) {
    const name = d.args[0];
    if (d.verb === 'require' && name !== undefined) {
      dependencies.set(name, {
        name,
        spec: d.args[1],
        where: d.indirect ? 'require (indirect)' : 'require',
      });
    }
  }
  return {
    ecosystem: 'go',
    file,
    name: directives.find((d) => d.verb === 'module')?.args[0],
    dependencies,
  };
}

/** The directories `go.work` lists with `use`, as written. */
export function readGoWorkUses(reader: RepoReader): string[] | undefined {
  const text = reader.readText('go.work');
  if (text === undefined) return undefined;
  return goDirectives(text)
    .filter((d) => d.verb === 'use' && d.args[0] !== undefined)
    .map((d) => d.args[0] ?? '');
}

export function readManifest(
  reader: RepoReader,
  ecosystem: Ecosystem,
  dir: string,
): ProjectManifest | undefined {
  if (ecosystem === 'npm') return readPackageJson(reader, dir);
  return ecosystem === 'cargo' ? readCargoToml(reader, dir) : readGoMod(reader, dir);
}
