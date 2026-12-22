/**
 * The part of semver the engine needs: comparing versions and testing `requires` ranges (npm's
 * range syntax: `1.2.3`, `=`, `<`, `<=`, `>`, `>=`, `^`, `~`, `x` and `*` wildcards, partial
 * versions, `a - b`, space for "and", `||` for "or"). A dependency for this would be larger than
 * the code; build metadata is ignored, as semver says.
 */

export interface Version {
  major: number;
  minor: number;
  patch: number;
  pre: (string | number)[];
}

const VERSION = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export function parseVersion(text: string): Version | undefined {
  const match = VERSION.exec(text.trim());
  if (match === null) return undefined;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    pre:
      match[4] === undefined
        ? []
        : match[4].split('.').map((p) => (/^\d+$/.test(p) ? Number(p) : p)),
  };
}

function comparePre(a: Version['pre'], b: Version['pre']): number {
  if (a.length === 0 || b.length === 0) return b.length - a.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i];
    const y = b[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    if (typeof x === 'number' && typeof y === 'number') return x - y;
    if (typeof x === 'number') return -1;
    if (typeof y === 'number') return 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

export function compareVersions(a: Version, b: Version): number {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch || comparePre(a.pre, b.pre);
}

type Op = '<' | '<=' | '>' | '>=' | '=';
interface Comparator {
  op: Op;
  version: Version;
}

/** A partial version: missing or wildcard parts are `undefined`. */
interface Partial {
  major: number | undefined;
  minor: number | undefined;
  patch: number | undefined;
  pre: Version['pre'];
}

const PARTIAL =
  /^v?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

function parsePartial(text: string): Partial | undefined {
  const match = PARTIAL.exec(text);
  if (match === null) return undefined;
  const part = (raw: string | undefined) =>
    raw === undefined || /^[xX*]$/.test(raw) ? undefined : Number(raw);
  const major = part(match[1]);
  const minor = major === undefined ? undefined : part(match[2]);
  const patch = minor === undefined ? undefined : part(match[3]);
  const pre =
    patch === undefined || match[4] === undefined
      ? []
      : match[4].split('.').map((p) => (/^\d+$/.test(p) ? Number(p) : p));
  return { major, minor, patch, pre };
}

const v = (major: number, minor: number, patch: number, pre: Version['pre'] = []): Version => ({
  major,
  minor,
  patch,
  pre,
});

/** The comparators a single range token stands for. */
function expand(op: string, p: Partial): Comparator[] {
  const { major, minor, patch, pre } = p;
  if (major === undefined)
    return op === '<' || op === '>' ? [{ op: '<', version: v(0, 0, 0) }] : [];
  const low = v(major, minor ?? 0, patch ?? 0, pre);
  if (op === '^') {
    const high =
      major > 0 || minor === undefined
        ? v(major + 1, 0, 0)
        : minor > 0 || patch === undefined
          ? v(0, minor + 1, 0)
          : v(0, 0, patch + 1);
    return [
      { op: '>=', version: low },
      { op: '<', version: { ...high, pre: [0] } },
    ];
  }
  if (op === '~') {
    const high = minor === undefined ? v(major + 1, 0, 0) : v(major, minor + 1, 0);
    return [
      { op: '>=', version: low },
      { op: '<', version: { ...high, pre: [0] } },
    ];
  }
  if (minor === undefined || patch === undefined) {
    // A partial version is a range of its own: `1.2` is `>=1.2.0 <1.3.0-0`.
    const high = minor === undefined ? v(major + 1, 0, 0, [0]) : v(major, minor + 1, 0, [0]);
    if (op === '' || op === '=') {
      return [
        { op: '>=', version: low },
        { op: '<', version: high },
      ];
    }
    if (op === '>') return [{ op: '>=', version: high }];
    if (op === '<=') return [{ op: '<', version: high }];
    return [{ op: op as Op, version: low }];
  }
  return [{ op: op === '' ? '=' : (op as Op), version: low }];
}

function parseSet(text: string): Comparator[] | undefined {
  const hyphen = /^\s*(\S+)\s+-\s+(\S+)\s*$/.exec(text);
  if (hyphen !== null) {
    const from = parsePartial(hyphen[1] ?? '');
    const to = parsePartial(hyphen[2] ?? '');
    if (from === undefined || to === undefined) return undefined;
    return [...expand('>=', from), ...expand('<=', to)];
  }
  const tokens = text
    .trim()
    .replace(/(<=|>=|<|>|=|\^|~)\s+/g, '$1')
    .split(/\s+/)
    .filter((t) => t !== '');
  const out: Comparator[] = [];
  for (const token of tokens) {
    const match = /^(<=|>=|<|>|=|\^|~)?(.*)$/.exec(token);
    const partial = parsePartial(match?.[2] ?? '');
    if (partial === undefined) return undefined;
    out.push(...expand(match?.[1] ?? '', partial));
  }
  return out;
}

function test(c: Comparator, version: Version): boolean {
  const order = compareVersions(version, c.version);
  switch (c.op) {
    case '<':
      return order < 0;
    case '<=':
      return order <= 0;
    case '>':
      return order > 0;
    case '>=':
      return order >= 0;
    case '=':
      return order === 0;
  }
}

/** Whether `version` satisfies `range`; `undefined` when either cannot be read. */
export function satisfies(versionText: string, range: string): boolean | undefined {
  const version = parseVersion(versionText);
  if (version === undefined) return undefined;
  const sets = range.split('||').map(parseSet);
  if (sets.some((set) => set === undefined)) return undefined;
  return (sets as Comparator[][]).some((set) => {
    if (!set.every((c) => test(c, version))) return false;
    if (version.pre.length === 0) return true;
    // A pre-release only satisfies a set that names a pre-release of the same version.
    return set.some(
      (c) =>
        c.version.pre.length > 0 &&
        !(c.version.pre.length === 1 && c.version.pre[0] === 0 && c.op === '<') &&
        c.version.major === version.major &&
        c.version.minor === version.minor &&
        c.version.patch === version.patch,
    );
  });
}

/** The highest of `versions` that satisfies `range`. */
export function maxSatisfying(versions: readonly string[], range: string): string | undefined {
  let best: { text: string; version: Version } | undefined;
  for (const text of versions) {
    const version = parseVersion(text);
    if (version === undefined || satisfies(text, range) !== true) continue;
    if (best === undefined || compareVersions(version, best.version) > 0) best = { text, version };
  }
  return best?.text;
}

/** The highest stable version of the list, else the highest pre-release; unreadable ones are ignored. */
export function latestVersion(versions: readonly string[]): string | undefined {
  const stable = maxSatisfying(versions, '*');
  if (stable !== undefined) return stable;
  let best: { text: string; version: Version } | undefined;
  for (const text of versions) {
    const version = parseVersion(text);
    if (version !== undefined && (best === undefined || compareVersions(version, best.version) > 0))
      best = { text, version };
  }
  return best?.text;
}
