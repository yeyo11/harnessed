/**
 * A harness provider over a library repository on this machine (docs/plan.md, section 8.1:
 * `harnesses/<name>/`, versions tagged `<name>@<version>`). It reads git objects, never a checkout,
 * so the pin is the commit and the harness directory's tree. Fetching, the index, the 7-day wait
 * and revocation are the libraries task's (E7); this is what the operations need without them.
 */

import { resolve as resolvePath } from 'node:path';
import { checkManifestSchema } from '../format/schemas.js';
import type { HarnessManifest } from '../format/types.js';
import { listDir, listTags, readBlob, readTree, resolveCommit, treeAt } from '../git/tree.js';
import type { LockSource } from '../lock/types.js';
import { validateHarness } from '../validate/index.js';
import { formatIssue } from '../validate/issues.js';
import { latestVersion } from './semver.js';
import { type HarnessProvider, type LoadedHarness, OperationError } from './types.js';

const HARNESSES = 'harnesses';

function nameOf(id: string): string {
  return id.slice(id.indexOf('/') + 1);
}

async function manifestAt(
  repo: string,
  commit: string,
  path: string,
): Promise<HarnessManifest | undefined> {
  const bytes = await readBlob(repo, commit, `${path}/harness.json`);
  if (bytes === undefined) return undefined;
  try {
    const checked = checkManifestSchema(JSON.parse(Buffer.from(bytes).toString('utf8')));
    return checked.ok ? checked.value : undefined;
  } catch {
    return undefined;
  }
}

/** The directory of `id` at `commit`: `harnesses/<name>` when its manifest says so, else a scan. */
async function findHarness(
  repo: string,
  commit: string,
  id: string,
): Promise<{ path: string; manifest: HarnessManifest } | undefined> {
  const direct = `${HARNESSES}/${nameOf(id)}`;
  const first = await manifestAt(repo, commit, direct);
  if (first?.id === id) return { path: direct, manifest: first };
  for (const name of await listDir(repo, commit, HARNESSES)) {
    const path = `${HARNESSES}/${name}`;
    const manifest = await manifestAt(repo, commit, path);
    if (manifest?.id === id) return { path, manifest };
  }
  return undefined;
}

export function gitLibrary(dir: string, label: string = resolvePath(dir)): HarnessProvider {
  const repo = resolvePath(dir);
  const head = async (): Promise<string> => {
    const commit = await resolveCommit(repo, 'HEAD');
    if (commit === undefined) {
      throw new OperationError(`The library at ${label} is not a git repository with a commit.`);
    }
    return commit;
  };

  async function at(commit: string, id: string): Promise<LoadedHarness> {
    const found = await findHarness(repo, commit, id);
    if (found === undefined) {
      throw new OperationError(`The library at ${label} has no harness "${id}".`);
    }
    const tree = await treeAt(repo, commit, found.path);
    if (tree === undefined) throw new OperationError(`Cannot read ${found.path} in ${label}.`);
    const source = await readTree(repo, tree);
    const result = validateHarness(source);
    if (!result.ok || result.manifest === undefined) {
      const lines = result.errors.map((issue) => `  ${formatIssue(issue)}`).join('\n');
      throw new OperationError(`${id} at ${commit.slice(0, 12)} does not validate:\n${lines}`);
    }
    return {
      manifest: result.manifest,
      source,
      pin: { library: label, path: found.path, commit, tree },
    };
  }

  async function versions(id: string): Promise<string[]> {
    const found = new Set<string>();
    const current = await findHarness(repo, await head(), id);
    if (current !== undefined) found.add(current.manifest.version);
    const prefix = `${nameOf(id)}@`;
    for (const tag of await listTags(repo, `${prefix}*`)) found.add(tag.slice(prefix.length));
    return [...found];
  }

  return {
    versions,

    async resolve(id, version) {
      const commit = await head();
      if (version === undefined) return at(commit, id);
      const current = await findHarness(repo, commit, id);
      if (current?.manifest.version === version) return at(commit, id);
      const tagged = await resolveCommit(repo, `refs/tags/${nameOf(id)}@${version}`);
      if (tagged === undefined) {
        const known = latestVersion(await versions(id));
        throw new OperationError(
          `The library at ${label} has no version ${version} of ${id}${known === undefined ? '' : ` (latest: ${known})`}.`,
        );
      }
      const loaded = await at(tagged, id);
      if (loaded.manifest.version !== version) {
        throw new OperationError(
          `The tag ${nameOf(id)}@${version} in ${label} holds version ${loaded.manifest.version} of ${id}.`,
        );
      }
      return loaded;
    },

    async load(pin: LockSource) {
      const commit = await resolveCommit(repo, pin.commit);
      if (commit !== pin.commit) {
        throw new OperationError(
          `The library at ${label} does not have commit ${pin.commit.slice(0, 12)}, which the lock pins.`,
        );
      }
      const tree = await treeAt(repo, commit, pin.path);
      if (tree !== pin.tree) {
        throw new OperationError(
          `${pin.path} at ${pin.commit.slice(0, 12)} is not the tree the lock pins (${pin.tree.slice(0, 12)}).`,
        );
      }
      const source = await readTree(repo, tree);
      const raw = source.get('harness.json');
      const checked =
        raw === undefined
          ? undefined
          : checkManifestSchema(JSON.parse(Buffer.from(raw.bytes).toString('utf8')));
      // The pinned version is re-rendered as it was; a newer validator's opinion of it does not
      // change what was applied, so only its manifest's shape is checked here.
      if (checked === undefined || !checked.ok) {
        throw new OperationError(
          `${pin.path} at ${pin.commit.slice(0, 12)} has no readable harness.json.`,
        );
      }
      return { manifest: checked.value, source, pin: { ...pin } };
    },
  };
}
