/**
 * The person's list of libraries (the CLI's own; Claudio keeps its own list and passes it to
 * `librariesProvider`). A small JSON file in the user's configuration directory, with no secret in
 * it: an address with a password is refused.
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { OperationError } from '../ops/types.js';
import type { LibrarySettings } from './provider.js';
import { checkLibraryUrl, PUBLIC_LIBRARY_URL, PUBLIC_NAMESPACE, sameLibrary } from './url.js';

export interface LibraryConfig {
  version: 1;
  libraries: LibrarySettings[];
}

export interface Paths {
  configFile: string;
  cacheDir: string;
}

/** `HARNESSED_CONFIG_DIR` and `HARNESSED_CACHE_DIR`, else the platform's usual user directories. */
export function defaultPaths(
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
): Paths {
  const home = env.HOME ?? env.USERPROFILE ?? homedir();
  const windows = platform === 'win32';
  const config =
    env.HARNESSED_CONFIG_DIR ??
    join(
      windows
        ? (env.APPDATA ?? join(home, 'AppData', 'Roaming'))
        : (env.XDG_CONFIG_HOME ?? join(home, '.config')),
      'harnessed',
    );
  const cache =
    env.HARNESSED_CACHE_DIR ??
    join(
      windows
        ? (env.LOCALAPPDATA ?? join(home, 'AppData', 'Local'))
        : (env.XDG_CACHE_HOME ?? join(home, '.cache')),
      'harnessed',
    );
  return { configFile: join(config, 'libraries.json'), cacheDir: cache };
}

const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const MAX_WAIT_DAYS = 365;

function checkSettings(value: unknown, where: string): LibrarySettings {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new OperationError(`${where} is not an object.`);
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== 'url' && key !== 'namespace' && key !== 'waitDays') {
      throw new OperationError(`${where} has an unknown field "${key}".`);
    }
  }
  const { url, namespace, waitDays } = record;
  if (typeof url !== 'string') throw new OperationError(`${where} has no "url".`);
  if (typeof namespace !== 'string' || !SLUG.test(namespace) || namespace.length > 64) {
    throw new OperationError(
      `${where} has no valid "namespace" (lower-case letters, digits, dashes).`,
    );
  }
  if (
    waitDays !== undefined &&
    (typeof waitDays !== 'number' ||
      !Number.isInteger(waitDays) ||
      waitDays < 0 ||
      waitDays > MAX_WAIT_DAYS)
  ) {
    throw new OperationError(
      `${where}: "waitDays" must be a whole number from 0 to ${MAX_WAIT_DAYS}.`,
    );
  }
  const settings: LibrarySettings = { url: checkLibraryUrl(url), namespace };
  if (waitDays !== undefined) settings.waitDays = waitDays;
  return settings;
}

/** The namespace `public` belongs to the public library alone; two libraries never share one. */
export function checkLibraries(libraries: readonly LibrarySettings[]): void {
  const seen = new Map<string, string>();
  for (const library of libraries) {
    if (library.namespace === PUBLIC_NAMESPACE && !sameLibrary(library.url, PUBLIC_LIBRARY_URL)) {
      throw new OperationError(
        `${library.url} cannot use the namespace "public": it belongs to ${PUBLIC_LIBRARY_URL}.`,
      );
    }
    const clash = seen.get(library.namespace);
    if (clash !== undefined) {
      throw new OperationError(
        `The libraries ${clash} and ${library.url} both use the namespace "${library.namespace}"; remove one of them.`,
      );
    }
    seen.set(library.namespace, library.url);
  }
}

export async function readConfig(file: string): Promise<LibraryConfig> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, libraries: [] };
    throw new OperationError(`Cannot read ${file}: ${(error as Error).message}`);
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new OperationError(`${file} is not valid JSON. Fix it, or delete it to start again.`);
  }
  const record = data as { version?: unknown; libraries?: unknown } | null;
  if (typeof record !== 'object' || record === null || record.version !== 1) {
    throw new OperationError(
      `${file} is not a libraries file of this version (expected "version": 1).`,
    );
  }
  if (!Array.isArray(record.libraries))
    throw new OperationError(`${file} has no "libraries" list.`);
  const libraries = record.libraries.map((item, at) =>
    checkSettings(item, `${file}, library ${at + 1}`),
  );
  checkLibraries(libraries);
  return { version: 1, libraries };
}

export async function writeConfig(file: string, config: LibraryConfig): Promise<void> {
  checkLibraries(config.libraries);
  await mkdir(dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`);
  await rename(temporary, file);
}

/** The list with `settings` added; the address, the namespace and the wait are checked. */
export function addLibrary(config: LibraryConfig, settings: LibrarySettings): LibraryConfig {
  const checked = checkSettings(settings, 'The library');
  if (config.libraries.some((l) => sameLibrary(l.url, checked.url))) {
    throw new OperationError(`The library ${checked.url} is already configured.`);
  }
  const libraries = [...config.libraries, checked];
  checkLibraries(libraries);
  return { version: 1, libraries };
}

export function removeLibrary(config: LibraryConfig, namespace: string): LibraryConfig {
  if (!config.libraries.some((l) => l.namespace === namespace)) {
    throw new OperationError(`No configured library has the namespace "${namespace}".`);
  }
  return { version: 1, libraries: config.libraries.filter((l) => l.namespace !== namespace) };
}
