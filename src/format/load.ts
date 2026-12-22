import { lstat, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { HarnessSource, SourceFile } from './types.js';

/**
 * Reads a harness directory into memory. Symbolic links are recorded, never followed: a link could
 * point outside the harness, so validate refuses them.
 */
export async function readHarnessDir(dir: string): Promise<HarnessSource> {
  const files = new Map<string, SourceFile>();
  async function walk(absolute: string, relative: string): Promise<void> {
    const entries = await readdir(absolute, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const abs = join(absolute, entry.name);
      const rel = relative === '' ? entry.name : `${relative}/${entry.name}`;
      const stat = await lstat(abs);
      if (stat.isSymbolicLink()) {
        files.set(rel, { bytes: new Uint8Array(), executable: false, symlink: true });
      } else if (stat.isDirectory()) {
        await walk(abs, rel);
      } else if (stat.isFile()) {
        const bytes = new Uint8Array(await readFile(abs));
        files.set(rel, { bytes, executable: (stat.mode & 0o111) !== 0, symlink: false });
      }
    }
  }
  await walk(dir, '');
  return files;
}
