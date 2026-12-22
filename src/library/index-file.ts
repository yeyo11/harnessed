/**
 * `index.json` (docs/plan.md, section 8.1): reading the one a library publishes, and building one
 * locally for a library without CI (`harnessed library index`). Building reads git objects at the
 * library's `HEAD` and its `<name>@<version>` tags, never a checkout.
 */

import { CURRENT_ADAPTERS } from '../adapters/index.js';
import type {
  HarnessManifest,
  IndexHarness,
  IndexVersion,
  LibraryIndex,
  Revocation,
} from '../format/types.js';
import { gitText } from '../git/git.js';
import { listDir, listTags, readBlob, resolveCommit, treeAt } from '../git/tree.js';
import { manifestAt } from '../ops/library.js';
import { compareVersions, parseVersion } from '../ops/semver.js';
import { OperationError } from '../ops/types.js';
import { validateIndex } from '../validate/index.js';
import { formatIssue } from '../validate/issues.js';

export const INDEX_FILE = 'index.json';
const MAX_INDEX_BYTES = 4 * 1024 * 1024;

/** The library's index at `commit`, parsed and validated; refuses one that is not. */
export async function readIndex(
  repo: string,
  commit: string,
  label: string,
): Promise<LibraryIndex> {
  const bytes = await readBlob(repo, commit, INDEX_FILE);
  if (bytes === undefined) {
    throw new OperationError(
      `The library ${label} has no ${INDEX_FILE}. Its owner generates it with "harnessed library index" (or its CI does) and commits it.`,
    );
  }
  if (bytes.length > MAX_INDEX_BYTES) {
    throw new OperationError(`The ${INDEX_FILE} of ${label} is larger than 4 MiB.`);
  }
  let data: unknown;
  try {
    data = JSON.parse(Buffer.from(bytes).toString('utf8'));
  } catch {
    throw new OperationError(`The ${INDEX_FILE} of ${label} is not valid JSON.`);
  }
  const result = validateIndex(data);
  if (!result.ok || result.index === undefined) {
    const lines = result.errors.map((issue) => `  ${formatIssue(issue)}`).join('\n');
    throw new OperationError(`The ${INDEX_FILE} of ${label} is not valid:\n${lines}`);
  }
  return result.index;
}

/** Last matching rule wins, as on GitHub; only whole-directory patterns of `harnesses/` count. */
export function ownersOf(codeowners: string, path: string): string[] {
  let owners: string[] = [];
  for (const raw of codeowners.split('\n')) {
    const line = raw.replace(/#.*$/, '').trim();
    if (line === '') continue;
    const [pattern = '', ...who] = line.split(/\s+/);
    const clean = pattern.replace(/^\//, '').replace(/\/(\*\*)?$/, '');
    if (clean === path || clean === 'harnesses/*' || clean === '*' || clean === '**') owners = who;
  }
  return owners;
}

async function codeowners(repo: string, commit: string): Promise<string> {
  for (const file of ['CODEOWNERS', '.github/CODEOWNERS', 'docs/CODEOWNERS']) {
    const bytes = await readBlob(repo, commit, file);
    if (bytes !== undefined) return Buffer.from(bytes).toString('utf8');
  }
  return '';
}

/** The UTC time of a commit in the form the index uses. */
async function commitTime(repo: string, commit: string): Promise<string> {
  const seconds = Number(await gitText(['log', '-1', '--format=%ct', commit], { cwd: repo }));
  return new Date(seconds * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export interface BuildIndexOptions {
  /** The library repository (its `HEAD` and tags are read). */
  dir: string;
  namespace: string;
  name: string;
  /** For a harness CODEOWNERS does not cover. */
  maintainers?: readonly string[];
  /** Keeps the revocations of the index that is being replaced; the only hand-edited part. */
  revoked?: readonly Revocation[];
}

interface Found {
  manifest: HarnessManifest;
  commit: string;
  tree: string;
}

/**
 * The index of a library: every harness directory under `harnesses/`, each version being a
 * `<name>@<version>` tag (and `HEAD` when its version is not tagged yet), published at the tagged
 * commit's time. Deterministic: sorted, so a regenerated index differs only by what changed.
 */
export async function buildIndex(options: BuildIndexOptions): Promise<LibraryIndex> {
  const { dir, namespace } = options;
  const head = await resolveCommit(dir, 'HEAD');
  if (head === undefined) {
    throw new OperationError(
      `${dir} is not a git repository with a commit; commit the library first.`,
    );
  }
  const owners = await codeowners(dir, head);
  const harnesses: IndexHarness[] = [];
  for (const name of (await listDir(dir, head, 'harnesses')).sort()) {
    const path = `harnesses/${name}`;
    if ((await treeAt(dir, head, path)) === undefined) continue;
    const id = `${namespace}/${name}`;
    const found = new Map<string, Found>();
    const add = async (commit: string, expected: string | undefined): Promise<void> => {
      const manifest = await manifestAt(dir, commit, path);
      const where = `${path} at ${commit.slice(0, 12)}`;
      if (manifest === undefined) {
        throw new OperationError(`${where} has no readable harness.json.`);
      }
      if (manifest.id !== id) {
        throw new OperationError(
          `${where} is "${manifest.id}", but the library's namespace makes it "${id}".`,
        );
      }
      if (expected !== undefined && manifest.version !== expected) {
        throw new OperationError(
          `The tag ${name}@${expected} holds version ${manifest.version} of ${id}.`,
        );
      }
      if (found.has(manifest.version)) return;
      const tree = await treeAt(dir, commit, path);
      if (tree === undefined) throw new OperationError(`Cannot read ${where}.`);
      found.set(manifest.version, { manifest, commit, tree });
    };
    for (const tag of await listTags(dir, `${name}@*`)) {
      const version = tag.slice(name.length + 1);
      if (parseVersion(version) === undefined) {
        throw new OperationError(`The tag ${tag} does not end in a semantic version.`);
      }
      const commit = await resolveCommit(dir, `refs/tags/${tag}`);
      if (commit === undefined) throw new OperationError(`The tag ${tag} names no commit.`);
      await add(commit, version);
    }
    await add(head, undefined);

    const versions: IndexVersion[] = [];
    for (const item of found.values()) {
      versions.push({
        version: item.manifest.version,
        commit: item.commit,
        tree: item.tree,
        publishedAt: await commitTime(dir, item.commit),
        engines: item.manifest.engines,
        adapters: { ...CURRENT_ADAPTERS },
      });
    }
    versions.sort((a, b) => {
      const [x, y] = [parseVersion(a.version), parseVersion(b.version)];
      return x === undefined || y === undefined ? 0 : compareVersions(x, y);
    });
    const latest = found.get(versions[versions.length - 1]?.version ?? '');
    if (latest === undefined) continue;
    const maintainers = ownersOf(owners, path);
    const chosen = maintainers.length > 0 ? maintainers : [...(options.maintainers ?? [])];
    if (chosen.length === 0) {
      throw new OperationError(
        `${id} has no maintainer: add ${path}/ to the library's CODEOWNERS, or pass --maintainer.`,
      );
    }
    harnesses.push({
      id,
      path,
      summary: latest.manifest.summary,
      stacks: latest.manifest.stacks,
      detect: latest.manifest.detect ?? [],
      maintainers: chosen,
      versions,
    });
  }
  const index: LibraryIndex = {
    schema: 1,
    library: { name: options.name, namespace },
    harnesses,
    revoked: [...(options.revoked ?? [])],
  };
  const checked = validateIndex(index);
  if (!checked.ok) {
    const lines = checked.errors.map((issue) => `  ${formatIssue(issue)}`).join('\n');
    throw new OperationError(`The index would not be valid:\n${lines}`);
  }
  return index;
}

export function serializeIndex(index: LibraryIndex): string {
  return `${JSON.stringify(index, null, 2)}\n`;
}
