/**
 * Where a library may be fetched from. The address is the person's own configuration, but it ends
 * up on git's command line, so it is checked: no option smuggled in as an address, no remote helper
 * (`ext::` runs a program), no plain `http://` or `git://` (nothing authenticates the library), and
 * no password inside the address (the engine never stores a credential: the person's own git, SSH
 * agent or credential helper provides it).
 */

import { OperationError } from '../ops/types.js';

/** The public library (docs/plan.md, section 8). Only this address may use the namespace `public`. */
export const PUBLIC_LIBRARY_URL = 'https://github.com/yeyo11/harnessed-library';
export const PUBLIC_NAMESPACE = 'public';

const SCHEME = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//;
const REMOTE_HELPER = /^[A-Za-z][A-Za-z0-9+.-]*::/;
const SCP_LIKE = /^([A-Za-z0-9._-]+)@([A-Za-z0-9.-]+):(?!\/\/)(.+)$/;
const ABSOLUTE_PATH = /^(\/|[A-Za-z]:[\\/])/;
const CONTROL = /[\p{Cc}\p{Cf}\s]/u;

function refuse(url: string, why: string): never {
  throw new OperationError(`"${url}" cannot be used as a library address: ${why}`);
}

/** The address as git should get it, or a plain-English refusal. */
export function checkLibraryUrl(input: string): string {
  const url = input.trim();
  if (url === '') refuse(input, 'it is empty.');
  if (url.length > 2000) refuse(input.slice(0, 40), 'it is too long.');
  if (url.startsWith('-')) refuse(url, 'it starts with a dash.');
  if (REMOTE_HELPER.test(url)) refuse(url, 'remote helpers (such as ext::) run programs.');
  if (CONTROL.test(url)) refuse(url, 'it contains spaces or control characters.');
  const scheme = SCHEME.exec(url)?.[1]?.toLowerCase();
  if (scheme !== undefined) {
    if (scheme !== 'https' && scheme !== 'ssh' && scheme !== 'file') {
      refuse(url, `${scheme}:// is not accepted; use https://, ssh:// or a path on this machine.`);
    }
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return refuse(url, 'it is not a valid address.');
    }
    if (parsed.password !== '') {
      refuse(url, 'it contains a password; let git ask your credential helper or SSH agent.');
    }
    if (scheme !== 'file' && parsed.hostname === '') refuse(url, 'it has no host.');
    return url;
  }
  if (ABSOLUTE_PATH.test(url)) return url;
  if (SCP_LIKE.test(url)) return url;
  return refuse(url, 'write a full path, an https:// or ssh:// address, or user@host:path.');
}

function trimPath(path: string): string {
  return path.replace(/\/+$/, '').replace(/\.git$/i, '');
}

/**
 * A form of the address for telling whether two are the same library: scheme and host in lower
 * case, no trailing slash, no `.git`. The cache and the lock's `source.library` both use it.
 */
export function normalizeUrl(url: string): string {
  const text = url.trim();
  if (SCHEME.test(text)) {
    try {
      const parsed = new URL(text);
      const user = parsed.username === '' ? '' : `${parsed.username}@`;
      return `${parsed.protocol}//${user}${parsed.host}${trimPath(parsed.pathname)}`;
    } catch {
      return text;
    }
  }
  const scp = SCP_LIKE.exec(text);
  if (scp !== null) {
    const [, user = '', host = '', path = ''] = scp;
    return `${user}@${host.toLowerCase()}:${trimPath(path)}`;
  }
  return trimPath(text.replaceAll('\\', '/'));
}

export function sameLibrary(a: string, b: string): boolean {
  return normalizeUrl(a) === normalizeUrl(b);
}
