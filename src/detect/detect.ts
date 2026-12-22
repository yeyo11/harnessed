/**
 * Stack detection (docs/plan.md, section 7): declarative facts about each target, evaluated without
 * a model, so a recommendation is reproducible and carries its evidence.
 */

import type {
  Detector,
  Ecosystem,
  FileEntry,
  HarnessManifest,
  Mode,
  Part,
} from '../format/types.js';
import { expandGlob, hasGlobChars } from '../workspace/glob.js';
import { type DependencyRef, readManifest } from '../workspace/manifests.js';
import { cleanPath, joinPath, type RepoReader } from '../workspace/reader.js';
import type { Workspace, WorkspaceTarget } from '../workspace/workspace.js';
import { DETECTED_FACTS } from './facts.js';

export interface Evidence {
  kind: 'file' | 'dependency' | 'workspace';
  /** What was looked for: a path or glob, a dependency name, a workspace kind. */
  subject: string;
  /** The fact was `{ not: … }`: it holds when nothing was found. */
  negated: boolean;
  /** Whether this fact is satisfied (found, or for a negated one not found). */
  holds: boolean;
  /** What was found, repository-relative or described: empty when nothing was. */
  found: string[];
  /** A sentence for a person: "package.json exists", "no nest-cli.json". */
  text: string;
}

export interface DetectResult {
  /** Every fact holds. A list with no facts matches nothing: there is nothing to base a match on. */
  matched: boolean;
  evidence: Evidence[];
}

/** The most paths a fact lists as found; a glob can match hundreds. */
const MAX_FOUND = 5;

/** Paths in `base` that match a path or glob; a path outside the repository matches nothing. */
export function findFiles(reader: RepoReader, base: string, pattern: string): string[] {
  const clean = cleanPath(pattern);
  if (clean === undefined || clean === '.') return [];
  if (hasGlobChars(clean)) return expandGlob(reader, base, clean, 'any');
  const path = joinPath(base, clean);
  const kind = reader.kindOf(path);
  return kind === 'file' || kind === 'dir' ? [path] : [];
}

export interface DependencyHit extends DependencyRef {
  /** The manifest it was read from. */
  file: string;
}

export function findDependency(
  reader: RepoReader,
  dir: string,
  ecosystem: Ecosystem,
  name: string,
): DependencyHit | undefined {
  const manifest = readManifest(reader, ecosystem, dir);
  const dependency = manifest?.dependencies.get(name);
  return manifest === undefined || dependency === undefined
    ? undefined
    : { ...dependency, file: manifest.file };
}

function describeDependency(hit: DependencyHit): string {
  return `${hit.file} ${hit.where}${hit.spec === undefined ? '' : ` ${hit.spec}`}`;
}

function evaluateOne(
  reader: RepoReader,
  workspace: Workspace,
  target: WorkspaceTarget,
  detector: Detector,
): Evidence {
  if ('not' in detector) {
    const inner = evaluateOne(reader, workspace, target, detector.not);
    return {
      ...inner,
      negated: !inner.negated,
      holds: !inner.holds,
      text: inner.holds ? `${inner.subject} is present (required absent)` : `no ${inner.subject}`,
    };
  }
  if ('file' in detector) {
    const found = findFiles(reader, target.path, detector.file);
    return {
      kind: 'file',
      subject: detector.file,
      negated: false,
      holds: found.length > 0,
      found: found.slice(0, MAX_FOUND),
      text: found.length > 0 ? `${detector.file} exists` : `${detector.file} not found`,
    };
  }
  if ('dependency' in detector) {
    // The plan names npm first; a detector without an ecosystem is an npm dependency.
    const ecosystem = detector.ecosystem ?? 'npm';
    const hit = findDependency(reader, target.path, ecosystem, detector.dependency);
    return {
      kind: 'dependency',
      subject: detector.dependency,
      negated: false,
      holds: hit !== undefined,
      found: hit === undefined ? [] : [describeDependency(hit)],
      text:
        hit === undefined
          ? `${detector.dependency} is not a ${ecosystem} dependency`
          : `${detector.dependency} is a ${ecosystem} dependency (${describeDependency(hit)})`,
    };
  }
  const holds = workspace.definitions.some((d) => d.kind === detector.workspace);
  return {
    kind: 'workspace',
    subject: detector.workspace,
    negated: false,
    holds,
    found: holds
      ? workspace.definitions.filter((d) => d.kind === detector.workspace).map((d) => d.file)
      : [],
    text: holds ? `${detector.workspace} workspace` : `not a ${detector.workspace} workspace`,
  };
}

/** Every fact is evaluated, so a caller can show which ones failed as well as which matched. */
export function evaluateDetectors(
  reader: RepoReader,
  workspace: Workspace,
  target: WorkspaceTarget,
  detectors: readonly Detector[],
): DetectResult {
  const evidence = detectors.map((d) => evaluateOne(reader, workspace, target, d));
  return { matched: evidence.length > 0 && evidence.every((e) => e.holds), evidence };
}

/** The names of the tool facts (`DETECTED_FACTS`) that hold at the target or at the root. */
export function detectedFacts(reader: RepoReader, target: WorkspaceTarget): Set<string> {
  const places = target.path === '.' ? ['.'] : [target.path, '.'];
  const found = new Set<string>();
  for (const [name, fact] of Object.entries(DETECTED_FACTS)) {
    const holds = places.some(
      (dir) =>
        (fact.files ?? []).some((file) => findFiles(reader, dir, file).length > 0) ||
        (Object.entries(fact.dependencies ?? {}) as [Ecosystem, string[]][]).some(
          ([ecosystem, names]) =>
            names.some((dep) => findDependency(reader, dir, ecosystem, dep) !== undefined),
        ),
    );
    if (holds) found.add(name);
  }
  return found;
}

/** What a harness reads about itself to be recommended, and to say what it would meet. */
export type DetectableHarness = Pick<HarnessManifest, 'id' | 'scope'> &
  Partial<Pick<HarnessManifest, 'detect' | 'files' | 'intent'>>;

export interface ExistingPath {
  /** Repository-relative. */
  path: string;
  part: Part;
  /** Why the harness would touch it. */
  reason: 'file' | 'instructions' | 'settings';
  /** The mode of the harness's entry for it; absent for the adapters' well-known files. */
  mode?: Mode;
}

export interface Recommendation {
  harness: string;
  /** The parts that apply at this target. */
  parts: Part[];
  evidence: Evidence[];
  /** Files already in the repository that the harness would write into or beside. */
  existing: ExistingPath[];
}

export interface TargetDetection {
  target: WorkspaceTarget;
  /** The tool facts that hold here (`DETECTED_FACTS`). */
  facts: string[];
  recommendations: Recommendation[];
}

function partsOf(scope: HarnessManifest['scope']): Part[] {
  return scope === 'both' ? ['root', 'package'] : [scope];
}

function existingFor(
  reader: RepoReader,
  harness: DetectableHarness,
  target: WorkspaceTarget,
  parts: Part[],
): ExistingPath[] {
  const out: ExistingPath[] = [];
  const seen = new Set<string>();
  const note = (path: string, part: Part, reason: ExistingPath['reason'], mode?: Mode): void => {
    const key = `${part}:${path}`;
    if (seen.has(key) || reader.kindOf(path) !== 'file') return;
    seen.add(key);
    out.push(mode === undefined ? { path, part, reason } : { path, part, reason, mode });
  };
  for (const part of parts) {
    // The root part writes at the repository root, the package part at the target.
    const base = part === 'root' ? '.' : target.path;
    const entries: FileEntry[] = harness.files?.[part] ?? [];
    for (const entry of entries) {
      note(joinPath(base, entry.path), part, 'file', entry.mode);
      if (entry.stub !== undefined) note(joinPath(base, entry.stub), part, 'file', entry.mode);
    }
    const intent = harness.intent?.[part];
    if ((intent?.instructions?.length ?? 0) + (intent?.rules?.length ?? 0) > 0) {
      note(joinPath(base, 'AGENTS.md'), part, 'instructions');
      note(joinPath(base, 'CLAUDE.md'), part, 'instructions');
    }
    // Hooks and permissions of every part land in the root's settings (section 3.2).
    if ((intent?.hooks?.length ?? 0) > 0 || intent?.permissions !== undefined) {
      note('.claude/settings.json', part, 'settings');
    }
  }
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/**
 * For each target of the workspace, the harnesses whose `detect` facts all hold there and whose
 * scope has a part to apply at that target, each with its evidence.
 */
export function detectStacks(
  reader: RepoReader,
  workspace: Workspace,
  harnesses: readonly DetectableHarness[],
): TargetDetection[] {
  return workspace.targets.map((target) => {
    const recommendations: Recommendation[] = [];
    for (const harness of harnesses) {
      const wanted = partsOf(harness.scope);
      const parts = target.parts.filter((p) => wanted.includes(p));
      if (parts.length === 0) continue;
      const result = evaluateDetectors(reader, workspace, target, harness.detect ?? []);
      if (!result.matched) continue;
      recommendations.push({
        harness: harness.id,
        parts,
        evidence: result.evidence,
        existing: existingFor(reader, harness, target, parts),
      });
    }
    recommendations.sort((a, b) => (a.harness < b.harness ? -1 : a.harness > b.harness ? 1 : 0));
    return {
      target,
      facts: [...detectedFacts(reader, target)].sort(),
      recommendations,
    };
  });
}
