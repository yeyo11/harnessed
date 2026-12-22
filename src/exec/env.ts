/**
 * The environment a command the engine runs gets (docs/plan.md, section 6.3): what tools need to
 * find themselves, their caches and the network, and no credentials. It is an allowlist, so a
 * token in a variable nobody thought of stays out too.
 */

/** Variables kept as they are: paths, locale and toolchain locations, none of them a secret. */
const KEPT = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'LANG',
  'LANGUAGE',
  'TZ',
  'TERM',
  'TMPDIR',
  'TMP',
  'TEMP',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  // TLS for a corporate proxy: file paths, not keys.
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  // Where toolchains live when not in their default place.
  'PNPM_HOME',
  'COREPACK_HOME',
  'CARGO_HOME',
  'RUSTUP_HOME',
  'RUSTUP_TOOLCHAIN',
  'GOPATH',
  'GOROOT',
  'GOCACHE',
  'GOMODCACHE',
  'GOPROXY',
  'GOPRIVATE',
  'GONOPROXY',
  'GONOSUMDB',
  'GOSUMDB',
  // Windows needs these to start anything at all.
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'PATHEXT',
  'APPDATA',
  'LOCALAPPDATA',
  'USERPROFILE',
  'PROGRAMDATA',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
];

/** Proxies are kept only without a user or password in them. */
const PROXIES = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'];

/** Set on every command: captured output is shown as plain text. */
const FIXED: Readonly<Record<string, string>> = { NO_COLOR: '1' };

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function carriesCredentials(value: string): boolean {
  if (!value.includes('@')) return false;
  try {
    const url = new URL(value.includes('://') ? value : `http://${value}`);
    return url.username !== '' || url.password !== '';
  } catch {
    // Unparseable with an `@` in it: it may hold a user, so it stays out.
    return true;
  }
}

function keptName(name: string, windows: boolean): string | undefined {
  const upper = name.toUpperCase();
  if (upper.startsWith('LC_') && (windows || name === upper)) return name;
  // Windows names are case-insensitive; elsewhere `path` is not `PATH`.
  const matches = (wanted: string): boolean => (windows ? upper === wanted : name === wanted);
  if (KEPT.some(matches)) return name;
  if (PROXIES.some((proxy) => matches(proxy) || name === proxy.toLowerCase())) return name;
  return undefined;
}

export class EnvError extends Error {
  override readonly name = 'EnvError';
}

/**
 * The environment for a command: the allowlisted variables of `source`, `NO_COLOR`, then
 * `additions` (what the engine itself sets for one command, such as `GOTOOLCHAIN`).
 */
export function scrubEnv(
  source: Readonly<Record<string, string | undefined>>,
  additions: Readonly<Record<string, string>> = {},
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const windows = platform === 'win32';
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(source)) {
    if (value === undefined || keptName(name, windows) === undefined) continue;
    if (PROXIES.includes(name.toUpperCase()) && carriesCredentials(value)) continue;
    out[name] = value;
  }
  Object.assign(out, FIXED);
  for (const [name, value] of Object.entries(additions)) {
    if (!NAME.test(name)) throw new EnvError(`"${name}" is not a valid environment variable name.`);
    if (value.includes('\0')) throw new EnvError(`The value of ${name} contains a NUL character.`);
    out[name] = value;
  }
  return out;
}
