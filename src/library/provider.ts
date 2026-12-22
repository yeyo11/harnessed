/**
 * Harness providers over libraries the person configured (docs/plan.md, section 8): the library is
 * fetched by git into the cache, its `index.json` says which versions exist, which commit and tree
 * each one is, when it was published and which are revoked, and a version is read from git objects
 * at the indexed commit, so the index cannot hand over content it does not name.
 */

import type { IndexHarness, LibraryIndex, Revocation } from '../format/types.js';
import { resolveCommit } from '../git/tree.js';
import type { LockSource } from '../lock/types.js';
import { loadAtCommit, loadPinned } from '../ops/library.js';
import { latestVersion } from '../ops/semver.js';
import { type HarnessProvider, type LoadedHarness, OperationError } from '../ops/types.js';
import { cacheRepoPath, fetchLibrary, HEAD_REF, hasCache } from './fetch.js';
import { readIndex } from './index-file.js';
import { checkLibraryUrl, PUBLIC_LIBRARY_URL, PUBLIC_NAMESPACE, sameLibrary } from './url.js';
import {
  DEFAULT_WAIT_DAYS,
  describeRevocation,
  revocationFor,
  type VersionInfo,
  versionInfos,
} from './wait.js';

/** One configured library. */
export interface LibrarySettings {
  url: string;
  /** Learned from the library's index when it was added; every harness id of it starts with it. */
  namespace: string;
  /** Days a version waits after publication before it is offered. Default 7; 0 offers at once. */
  waitDays?: number;
}

export interface LibraryOptions {
  cacheDir: string;
  /**
   * `online` (default) fetches the library once, the first time the index is needed; `cached`
   * never touches the network and reads what an earlier fetch left.
   */
  mode?: 'online' | 'cached';
  now?: () => Date;
  /** Receives what the person should know and the engine does not stop for. */
  warn?: (text: string) => void;
  fetchTimeoutMs?: number;
}

/** A provider that also tells what the library holds and what it is waiting on. */
export interface LibraryProvider extends HarnessProvider {
  readonly settings: LibrarySettings;
  index(): Promise<LibraryIndex>;
  /** Every version of a harness with its state: offered, waiting out the delay, or revoked. */
  versionInfos(id: string): Promise<VersionInfo[]>;
  revocation(id: string, version: string, commit: string): Promise<Revocation | undefined>;
}

export function waitDaysOf(settings: LibrarySettings): number {
  return settings.waitDays ?? DEFAULT_WAIT_DAYS;
}

/** Fetches a library and reads its index, to learn its namespace before it is configured. */
export async function inspectLibrary(
  url: string,
  options: Pick<LibraryOptions, 'cacheDir' | 'fetchTimeoutMs'>,
): Promise<{ index: LibraryIndex; commit: string }> {
  const address = checkLibraryUrl(url);
  const repo = await fetchLibrary(options.cacheDir, address, {
    ...(options.fetchTimeoutMs === undefined ? {} : { timeoutMs: options.fetchTimeoutMs }),
  });
  const commit = await resolveCommit(repo, HEAD_REF);
  if (commit === undefined) throw new OperationError(`The library ${address} has no commit.`);
  const index = await readIndex(repo, commit, address);
  if (index.library.namespace === PUBLIC_NAMESPACE && !sameLibrary(address, PUBLIC_LIBRARY_URL)) {
    throw new OperationError(
      `The library ${address} claims the namespace "public", which only ${PUBLIC_LIBRARY_URL} may use.`,
    );
  }
  return { index, commit };
}

interface Loaded {
  repo: string;
  index: LibraryIndex;
}

function harnessOf(index: LibraryIndex, id: string, label: string): IndexHarness {
  const found = index.harnesses.find((h) => h.id === id);
  if (found === undefined) throw new OperationError(`The library ${label} has no harness "${id}".`);
  return found;
}

export function openLibrary(settings: LibrarySettings, options: LibraryOptions): LibraryProvider {
  const url = checkLibraryUrl(settings.url);
  const waitDays = waitDaysOf(settings);
  const now = options.now ?? (() => new Date());
  const warn = options.warn ?? (() => undefined);
  const mode = options.mode ?? 'online';
  const repo = cacheRepoPath(options.cacheDir, url);
  let state: Promise<Loaded> | undefined;

  const notFetched = (): OperationError =>
    new OperationError(
      `The library ${url} is not in the local cache yet; run a command that fetches it (without --offline).`,
    );

  async function open(): Promise<Loaded> {
    if (mode === 'online') {
      await fetchLibrary(options.cacheDir, url, {
        ...(options.fetchTimeoutMs === undefined ? {} : { timeoutMs: options.fetchTimeoutMs }),
      });
    } else if (!(await hasCache(repo))) {
      throw notFetched();
    }
    const head = await resolveCommit(repo, HEAD_REF);
    if (head === undefined) throw notFetched();
    const index = await readIndex(repo, head, url);
    if (index.library.namespace !== settings.namespace) {
      throw new OperationError(
        `The library ${url} is configured with the namespace "${settings.namespace}", but its index says "${index.library.namespace}". Remove it and add it again if that is intended.`,
      );
    }
    if (index.library.namespace === PUBLIC_NAMESPACE && !sameLibrary(url, PUBLIC_LIBRARY_URL)) {
      throw new OperationError(
        `The library ${url} uses the namespace "public", which only ${PUBLIC_LIBRARY_URL} may use.`,
      );
    }
    return { repo, index };
  }
  const ensure = (): Promise<Loaded> => {
    state ??= open();
    return state;
  };

  async function infos(id: string): Promise<VersionInfo[]> {
    const { index } = await ensure();
    return versionInfos(index, harnessOf(index, id, url), waitDays, now());
  }

  const provider: LibraryProvider = {
    settings,

    async index() {
      return (await ensure()).index;
    },

    versionInfos: infos,

    async versions(id) {
      return (await infos(id)).filter((v) => v.state === 'offered').map((v) => v.version);
    },

    async resolve(id, version): Promise<LoadedHarness> {
      const { repo: cache, index } = await ensure();
      const harness = harnessOf(index, id, url);
      const all = versionInfos(index, harness, waitDays, now());
      let chosen: VersionInfo | undefined;
      if (version === undefined) {
        const offered = all.filter((v) => v.state === 'offered');
        const latest = latestVersion(offered.map((v) => v.version));
        chosen = offered.find((v) => v.version === latest);
        if (chosen === undefined) {
          const waiting = all
            .filter((v) => v.state === 'waiting')
            .sort((a, b) => Date.parse(a.offeredAt) - Date.parse(b.offeredAt))[0];
          const hint =
            waiting === undefined
              ? all.length > 0
                ? ' Every version is revoked.'
                : ''
              : ` ${waiting.version} is offered from ${waiting.offeredAt.slice(0, 10)}; name it as ${id}@${waiting.version} to take it sooner.`;
          throw new OperationError(`${id} has no version that can be offered yet.${hint}`);
        }
      } else {
        chosen = all.find((v) => v.version === version);
        if (chosen === undefined) {
          const known = latestVersion(all.map((v) => v.version));
          throw new OperationError(
            `The library ${url} has no version ${version} of ${id}${known === undefined ? '' : ` (latest: ${known})`}.`,
          );
        }
        if (chosen.state === 'revoked' && chosen.revocation !== undefined) {
          throw new OperationError(
            `${id} ${version} is revoked: ${describeRevocation(chosen.revocation)}`,
          );
        }
        if (chosen.state === 'waiting') {
          warn(
            `${id} ${version} was published on ${chosen.publishedAt.slice(0, 10)}; new versions are offered after ${waitDays} days (from ${chosen.offeredAt.slice(0, 10)}). Using it because you named it.`,
          );
        }
      }
      const loaded = await loadAtCommit(cache, url, chosen.commit, id, harness.path);
      if (loaded.pin.tree !== chosen.tree) {
        throw new OperationError(
          `The index of ${url} says ${id} ${chosen.version} has the tree ${chosen.tree.slice(0, 12)}, but its commit holds ${loaded.pin.tree.slice(0, 12)}. Nothing was applied.`,
        );
      }
      if (loaded.manifest.version !== chosen.version) {
        throw new OperationError(
          `The index of ${url} lists ${id} ${chosen.version}, but its commit holds version ${loaded.manifest.version}.`,
        );
      }
      return loaded;
    },

    async load(pin: LockSource) {
      if (await hasCache(repo)) {
        try {
          return await loadPinned(repo, url, pin);
        } catch (error) {
          if (mode === 'cached' || !(error instanceof OperationError)) throw error;
        }
      } else if (mode === 'cached') {
        throw notFetched();
      }
      return loadPinned((await ensure()).repo, url, pin);
    },

    async revocation(id, version, commit) {
      const { index } = await ensure();
      return revocationFor(index, id, version, commit);
    },
  };
  return provider;
}

function namespaceOf(id: string): string {
  return id.slice(0, id.indexOf('/'));
}

/**
 * The libraries a person configured as one provider: a harness id goes to the library of its
 * namespace, and a lock's pin goes to the library whose address it names. Two libraries with one
 * namespace, or one address twice, are refused here.
 */
export function librariesProvider(
  libraries: readonly LibrarySettings[],
  options: LibraryOptions,
): HarnessProvider & { libraries: readonly LibraryProvider[] } {
  const byNamespace = new Map<string, LibraryProvider>();
  const opened: LibraryProvider[] = [];
  for (const settings of libraries) {
    const library = openLibrary(settings, options);
    const clash = byNamespace.get(settings.namespace);
    if (clash !== undefined) {
      throw new OperationError(
        `The libraries ${clash.settings.url} and ${settings.url} both use the namespace "${settings.namespace}"; remove one of them.`,
      );
    }
    for (const other of opened) {
      if (sameLibrary(other.settings.url, settings.url)) {
        throw new OperationError(`The library ${settings.url} is configured twice.`);
      }
    }
    byNamespace.set(settings.namespace, library);
    opened.push(library);
  }
  const forId = (id: string): LibraryProvider => {
    const library = byNamespace.get(namespaceOf(id));
    if (library === undefined) {
      const known = [...byNamespace.keys()].join(', ');
      throw new OperationError(
        `No library with the namespace "${namespaceOf(id)}" is configured${known === '' ? '' : ` (configured: ${known})`}. Add one with "harnessed library add <address>".`,
      );
    }
    return library;
  };
  return {
    libraries: opened,
    versions: async (id) => forId(id).versions(id),
    resolve: async (id, version) => forId(id).resolve(id, version),
    revocation: async (id, version, commit) => forId(id).revocation(id, version, commit),
    async load(pin) {
      const library = opened.find((l) => sameLibrary(l.settings.url, pin.library));
      if (library === undefined) {
        throw new OperationError(
          `The lock was applied from the library ${pin.library}, which is not one of your configured libraries. Add it with "harnessed library add ${pin.library}", or pass --library <directory>.`,
        );
      }
      return library.load(pin);
    },
  };
}
