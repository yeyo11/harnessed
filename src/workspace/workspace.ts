/**
 * Which directories of a repository a harness can target (docs/plan.md, section 3). The root is
 * always a target; the members come from the workspace definitions of pnpm, npm, yarn, bun, Cargo
 * and Go. Nx and Turborepo define no members of their own: they read the package managers'.
 */

import { parse as parseYaml } from 'yaml';
import type { PackageManager, Part } from '../format/types.js';
import { expandBraces, expandGlob, matchesGlobOrAncestor, matchGlob } from './glob.js';
import {
  type ProjectManifest,
  readCargoToml,
  readGoMod,
  readGoWorkUses,
  readPackageJson,
} from './manifests.js';
import { cleanPath, joinPath, pathToRoot, type RepoReader } from './reader.js';

export type WorkspaceKind = PackageManager | 'cargo' | 'go';

export interface WorkspaceMember {
  /** Repository-relative directory; `.` when the definition lists the root itself. */
  path: string;
  /** The manifest's own name; the directory's name when the manifest has none. */
  name: string;
}

export interface WorkspaceDefinition {
  kind: WorkspaceKind;
  /** The file that declares it: `pnpm-workspace.yaml`, `package.json`, `Cargo.toml`, `go.work`. */
  file: string;
  /** The patterns as declared, exclusions included (`!` prefix, or Cargo's `exclude`). */
  patterns: string[];
  members: WorkspaceMember[];
}

export interface WorkspaceTarget {
  /** `.` for the root. */
  path: string;
  name: string;
  /**
   * The parts a harness applies here: the root has `root`, and `package` too when no workspace
   * defines members or one lists `.` as a member.
   */
  parts: Part[];
  /** The path from the target back to the root, for `package.rootRel`. */
  rootRel: string;
  /** The definitions that list this directory as a member (for the root, only by listing `.`). */
  workspaces: WorkspaceKind[];
}

export interface Workspace {
  packageManager: PackageManager | undefined;
  definitions: WorkspaceDefinition[];
  /** The root first, then the members sorted by path. */
  targets: WorkspaceTarget[];
}

const PACKAGE_MANAGERS: readonly PackageManager[] = ['pnpm', 'npm', 'yarn', 'bun'];
const LOCKFILES: readonly [string, PackageManager][] = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['package-lock.json', 'npm'],
  ['yarn.lock', 'yarn'],
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
];

function packageManagerOf(
  reader: RepoReader,
  field: string | undefined,
  hasPnpmFile: boolean,
): PackageManager | undefined {
  const named = field?.split('@')[0];
  const fromField = PACKAGE_MANAGERS.find((pm) => pm === named);
  if (fromField !== undefined) return fromField;
  for (const [file, pm] of LOCKFILES) if (reader.kindOf(file) === 'file') return pm;
  return hasPnpmFile ? 'pnpm' : undefined;
}

function basenameOf(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

/**
 * Directories that match the positive patterns, hold the manifest and no exclusion removes. `.` is
 * a member like any other when it is listed and holds the manifest: a single app that lists only
 * itself (what TanStack Start creates) and a root that is also a package among others both mean it.
 */
function membersOf(
  reader: RepoReader,
  patterns: string[],
  excluded: string[],
  manifestFile: string,
  isExcluded: (pattern: string, path: string) => boolean,
  nameOf: (path: string) => string | undefined,
): WorkspaceMember[] {
  const paths = new Set<string>();
  for (const raw of patterns) {
    // Braces first, so `{.,apps/*}` lists the root too.
    for (const alternative of expandBraces(raw)) {
      const pattern = cleanPath(alternative);
      if (pattern === undefined) continue;
      for (const dir of pattern === '.' ? ['.'] : expandGlob(reader, '.', pattern, 'dir')) {
        if (reader.kindOf(joinPath(dir, manifestFile)) === 'file') paths.add(dir);
      }
    }
  }
  return [...paths]
    .filter(
      (path) =>
        !excluded.some((pattern) => (pattern === '.' ? path === '.' : isExcluded(pattern, path))),
    )
    .sort()
    .map((path) => ({
      path,
      name: nameOf(path) ?? (path === '.' ? (reader.rootName ?? 'root') : basenameOf(path)),
    }));
}

/** `!pattern` entries are exclusions, in the package managers' lists. */
function splitNegations(entries: string[]): { include: string[]; exclude: string[] } {
  const include: string[] = [];
  const exclude: string[] = [];
  for (const entry of entries) {
    if (entry.startsWith('!')) exclude.push(cleanPath(entry.slice(1)) ?? entry.slice(1));
    else include.push(entry);
  }
  return { include, exclude };
}

function pnpmPatterns(reader: RepoReader): string[] {
  const text = reader.readText('pnpm-workspace.yaml');
  if (text === undefined) return [];
  let data: unknown;
  try {
    data = parseYaml(text);
  } catch {
    return [];
  }
  const packages =
    typeof data === 'object' && data !== null && 'packages' in data ? data.packages : undefined;
  return Array.isArray(packages) ? packages.filter((p): p is string => typeof p === 'string') : [];
}

function nameOfNpm(reader: RepoReader, path: string): string | undefined {
  return readPackageJson(reader, path)?.name;
}

export function detectWorkspace(reader: RepoReader): Workspace {
  const rootPackage = readPackageJson(reader, '.');
  const definitions: WorkspaceDefinition[] = [];

  // pnpm reads only pnpm-workspace.yaml. A file with settings and no `packages` (as this
  // repository's own) declares no members, so it is not a workspace: one directory is not a monorepo.
  const pnpm = splitNegations(pnpmPatterns(reader));
  const hasPnpmWorkspace = pnpm.include.length > 0;
  const pm = packageManagerOf(
    reader,
    rootPackage?.packageManager,
    reader.kindOf('pnpm-workspace.yaml') === 'file',
  );
  if (hasPnpmWorkspace) {
    definitions.push({
      kind: 'pnpm',
      file: 'pnpm-workspace.yaml',
      patterns: [...pnpm.include, ...pnpm.exclude.map((e) => `!${e}`)],
      members: membersOf(reader, pnpm.include, pnpm.exclude, 'package.json', matchGlob, (p) =>
        nameOfNpm(reader, p),
      ),
    });
  }

  const npm = splitNegations(rootPackage?.workspaces ?? []);
  if (npm.include.length > 0 && pm !== 'pnpm') {
    // The same `workspaces` key serves npm, yarn and bun; the manager decides what it is called.
    const kind: WorkspaceKind = pm === 'yarn' || pm === 'bun' ? pm : 'npm';
    definitions.push({
      kind,
      file: 'package.json',
      patterns: [...npm.include, ...npm.exclude.map((e) => `!${e}`)],
      members: membersOf(reader, npm.include, npm.exclude, 'package.json', matchGlob, (p) =>
        nameOfNpm(reader, p),
      ),
    });
  }

  const cargo = readCargoToml(reader, '.')?.workspace;
  if (cargo !== undefined && cargo.members.length > 0) {
    definitions.push({
      kind: 'cargo',
      file: 'Cargo.toml',
      patterns: [...cargo.members, ...cargo.exclude.map((e) => `!${e}`)],
      members: membersOf(
        reader,
        cargo.members,
        cargo.exclude.map((e) => cleanPath(e) ?? e),
        'Cargo.toml',
        matchesGlobOrAncestor,
        (p) => readCargoToml(reader, p)?.name,
        // A virtual manifest has no [package], so listing `.` in it names no package.
      ).filter((m) => m.path !== '.' || readCargoToml(reader, '.')?.name !== undefined),
    });
  }

  const uses = readGoWorkUses(reader);
  if (uses !== undefined && uses.length > 0) {
    definitions.push({
      kind: 'go',
      file: 'go.work',
      patterns: uses,
      members: membersOf(reader, uses, [], 'go.mod', matchGlob, (p) => {
        const module = readGoMod(reader, p)?.name;
        return module === undefined ? undefined : basenameOf(module);
      }),
    });
  }

  return {
    packageManager: pm,
    definitions,
    targets: targetsOf(definitions, rootNameOf(reader, rootPackage, definitions)),
  };
}

function rootNameOf(
  reader: RepoReader,
  rootPackage: ProjectManifest | undefined,
  definitions: WorkspaceDefinition[],
): string {
  const manifest =
    rootPackage?.name !== undefined
      ? rootPackage
      : definitions.some((d) => d.kind === 'cargo')
        ? readCargoToml(reader, '.')
        : readGoMod(reader, '.');
  return manifest?.name ?? reader.rootName ?? 'root';
}

function targetsOf(definitions: WorkspaceDefinition[], rootName: string): WorkspaceTarget[] {
  // The root is a package too when nothing else is, or when a definition lists it (`.`).
  const listing = definitions.filter((d) => d.members.some((m) => m.path === '.'));
  const root: WorkspaceTarget = {
    path: '.',
    name: rootName,
    parts: definitions.length === 0 || listing.length > 0 ? ['root', 'package'] : ['root'],
    rootRel: '.',
    workspaces: listing.map((d) => d.kind),
  };
  const members = new Map<string, WorkspaceTarget>();
  for (const definition of definitions) {
    for (const member of definition.members) {
      if (member.path === '.') continue;
      const known = members.get(member.path);
      if (known === undefined) {
        members.set(member.path, {
          path: member.path,
          name: member.name,
          parts: ['package'],
          rootRel: pathToRoot(member.path),
          workspaces: [definition.kind],
        });
      } else {
        known.workspaces.push(definition.kind);
      }
    }
  }
  return [root, ...[...members.values()].sort((a, b) => (a.path < b.path ? -1 : 1))];
}
