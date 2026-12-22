/**
 * `harnessed library add | list | remove | index`: the person's list of libraries, and the index
 * of a library the person owns.
 */

import { existsSync, readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { LibraryIndex } from '../format/types.js';
import {
  addLibrary,
  buildIndex,
  checkLibraryUrl,
  DEFAULT_WAIT_DAYS,
  INDEX_FILE,
  inspectLibrary,
  type Paths,
  readConfig,
  removeLibrary,
  serializeIndex,
  writeConfig,
} from '../library/index.js';
import { OperationError } from '../ops/types.js';
import { validateIndex } from '../validate/index.js';
import type { Io } from './main.js';
import { type Parsed, UsageError } from './options.js';

const ABSOLUTE = /^(\/|[A-Za-z]:[\\/])/;

async function add(parsed: Parsed, io: Io, paths: Paths): Promise<number> {
  const [, address] = parsed.positionals;
  if (address === undefined) throw new UsageError('library add needs the address of a library.');
  // A relative path means the directory the person is in, which a later run may not be.
  const url = checkLibraryUrl(
    /^\./.test(address) || (!ABSOLUTE.test(address) && existsSync(resolve(io.cwd, address)))
      ? resolve(io.cwd, address)
      : address,
  );
  const config = await readConfig(paths.configFile);
  const { index } = await inspectLibrary(url, { cacheDir: paths.cacheDir });
  const settings = {
    url,
    namespace: index.library.namespace,
    ...(parsed.waitDays === undefined ? {} : { waitDays: parsed.waitDays }),
  };
  await writeConfig(paths.configFile, addLibrary(config, settings));
  const harnesses = index.harnesses.length;
  io.out(
    `Added the library "${index.library.name}" (namespace ${index.library.namespace}, ${harnesses} harness${harnesses === 1 ? '' : 'es'}).\n` +
      `New versions of its harnesses are offered ${parsed.waitDays ?? DEFAULT_WAIT_DAYS} days after they are published.\n`,
  );
  return 0;
}

async function list(io: Io, paths: Paths): Promise<number> {
  const config = await readConfig(paths.configFile);
  if (config.libraries.length === 0) {
    io.out('No library is configured. Add one with "harnessed library add <address>".\n');
    return 0;
  }
  for (const library of config.libraries) {
    io.out(
      `${library.namespace}  ${library.url}  (wait: ${library.waitDays ?? DEFAULT_WAIT_DAYS} days)\n`,
    );
  }
  return 0;
}

async function remove(parsed: Parsed, io: Io, paths: Paths): Promise<number> {
  const [, namespace] = parsed.positionals;
  if (namespace === undefined) throw new UsageError('library remove needs a namespace.');
  const config = await readConfig(paths.configFile);
  await writeConfig(paths.configFile, removeLibrary(config, namespace));
  io.out(`Removed the library with the namespace ${namespace}.\n`);
  return 0;
}

function previousIndex(dir: string): LibraryIndex | undefined {
  const file = resolve(dir, INDEX_FILE);
  if (!existsSync(file)) return undefined;
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new OperationError(`${file} is not valid JSON; fix it or delete it first.`);
  }
  const result = validateIndex(data);
  if (!result.ok || result.index === undefined) {
    throw new OperationError(`${file} is not a valid index; fix it or delete it first.`);
  }
  return result.index;
}

async function index(parsed: Parsed, io: Io): Promise<number> {
  const dir = resolve(io.cwd, parsed.positionals[1] ?? '.');
  const previous = previousIndex(dir);
  const namespace = parsed.namespace ?? previous?.library.namespace;
  if (namespace === undefined) {
    throw new UsageError('library index needs --namespace the first time (and --name).');
  }
  const built = await buildIndex({
    dir,
    namespace,
    name: parsed.name ?? previous?.library.name ?? namespace,
    maintainers: parsed.maintainers,
    revoked: previous?.revoked ?? [],
  });
  await writeFile(resolve(dir, INDEX_FILE), serializeIndex(built));
  const versions = built.harnesses.reduce((sum, h) => sum + h.versions.length, 0);
  io.out(
    `Wrote ${INDEX_FILE}: ${built.harnesses.length} harness${built.harnesses.length === 1 ? '' : 'es'}, ${versions} version${versions === 1 ? '' : 's'}, from the commits and tags at HEAD.\nCommit it so the library's readers see it.\n`,
  );
  return 0;
}

export async function libraryCommand(parsed: Parsed, io: Io, paths: Paths): Promise<number> {
  switch (parsed.positionals[0]) {
    case 'add':
      return add(parsed, io, paths);
    case 'list':
      return list(io, paths);
    case 'remove':
      return remove(parsed, io, paths);
    case 'index':
      return index(parsed, io);
    default:
      throw new UsageError('library takes add <address>, list, remove <namespace> or index [dir].');
  }
}
