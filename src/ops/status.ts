/**
 * `harnessed status` (docs/plan.md, section 4.4): read only. Per application, the state of each
 * claim against the base the lock recorded, the executable content changed since it was accepted,
 * and, with a provider asked to look, whether a newer version exists.
 */

import { hashValue, sha256, valuesEqual } from '../lock/hash.js';
import { LockError, parseLock } from '../lock/lock.js';
import { LOCK_FILE, type LockApplication } from '../lock/types.js';
import { type Claim, claimId } from '../modes/claims.js';
import { parseStructured } from '../modes/editors/structured.js';
import { decodeText } from '../modes/editors/text.js';
import { locate, markersFor } from '../modes/section.js';
import { resolvePointer } from '../validate/modes.js';
import { diskReader } from './files.js';
import { type PlanOptions, renderApplied } from './plan.js';
import { compareVersions, latestVersion, parseVersion } from './semver.js';
import { type HarnessProvider, OperationError } from './types.js';

export type ClaimState =
  /** As the harness wrote it. */
  | 'ok'
  | 'edited'
  | 'deleted'
  /** A section whose markers are missing or doubled. */
  | 'markers-broken'
  /** A seed: the team's file, present. */
  | 'present'
  /** An array the harness owns entries of, with no rendered base to compare entries against. */
  | 'unchecked';

export interface ClaimStatus {
  claim: string;
  kind: 'file' | 'seed' | 'section' | 'key';
  path: string;
  state: ClaimState;
  /** The claim is an executable item the person accepted. */
  executable: boolean;
}

export interface ApplicationStatus {
  harness: string;
  version: string;
  part: LockApplication['part'];
  target: string;
  claims: ClaimStatus[];
  /** Executable items whose content changed since they were accepted. */
  executableDrift: ClaimStatus[];
  latest?: string;
  updateAvailable: boolean;
  /** The library's index revokes this version (docs/plan.md, section 6.5). */
  revoked?: { reason: string; advisory?: string };
  warnings: string[];
}

export interface StatusReport {
  applications: ApplicationStatus[];
  /** True when any application has executable drift: `status --check` fails on it. */
  executableDrift: boolean;
  /** True when any applied version is revoked: `status --check` fails on it too. */
  revoked: boolean;
}

export interface StatusOptions extends Partial<Pick<PlanOptions, 'adapters' | 'pm'>> {
  dir: string;
  /** Renders the applied versions again (to check array entries) and looks for new versions. */
  provider?: HarnessProvider;
  fetch?: boolean;
}

function readValue(
  text: string | undefined,
  file: string,
  pointer: string,
): { found: boolean; value?: unknown } {
  if (text === undefined) return { found: false };
  try {
    const found = resolvePointer(parseStructured(file, text), pointer);
    return found.found ? { found: true, value: found.value } : { found: false };
  } catch {
    return { found: false };
  }
}

async function applicationStatus(
  app: LockApplication,
  options: StatusOptions,
): Promise<ApplicationStatus> {
  const read = diskReader(options.dir);
  const text = async (path: string): Promise<string | undefined> => {
    const state = await read(path);
    return state === undefined ? undefined : decodeText(state.content);
  };
  const exec = new Set(app.exec.map((item) => item.id));
  const claims: ClaimStatus[] = [];
  const warnings: string[] = [];

  let base: Claim[] | undefined;
  if (options.provider !== undefined) {
    try {
      base = await renderApplied(app, { ...options, provider: options.provider });
    } catch (error) {
      warnings.push(
        `The applied version cannot be rendered again (${error instanceof Error ? error.message : String(error)}); array entries are not checked.`,
      );
    }
  }
  const baseById = new Map((base ?? []).map((claim) => [claimId(claim), claim]));

  for (const file of app.files) {
    const current = await read(file.path);
    const state =
      current === undefined ? 'deleted' : sha256(current.content) === file.base ? 'ok' : 'edited';
    claims.push({
      claim: file.path,
      kind: 'file',
      path: file.path,
      state,
      executable: exec.has(`file:${file.path}`),
    });
  }
  for (const seed of app.seeds) {
    const current = await read(seed.path);
    claims.push({
      claim: seed.path,
      kind: 'seed',
      path: seed.path,
      state: current === undefined ? 'deleted' : 'present',
      executable: false,
    });
  }
  for (const section of app.sections) {
    const id = `${section.file}#${section.id}`;
    const content = await text(section.file);
    const found = content === undefined ? undefined : locate(content, markersFor(section));
    const state: ClaimState =
      found === undefined || found.state === 'absent'
        ? 'deleted'
        : found.state === 'broken'
          ? 'markers-broken'
          : sha256(found.content) === section.base
            ? 'ok'
            : 'edited';
    claims.push({
      claim: id,
      kind: 'section',
      path: section.file,
      state,
      executable: exec.has(`section:${id}`),
    });
  }
  for (const key of app.keys) {
    const id = `${key.file}#${key.pointer}`;
    const current = readValue(await text(key.file), key.file, key.pointer);
    let state: ClaimState;
    if (!current.found) state = 'deleted';
    else if (hashValue(current.value) === key.base) state = 'ok';
    else if (Array.isArray(current.value)) {
      const owned = baseById.get(id);
      if (owned === undefined || owned.mode !== 'keys' || !Array.isArray(owned.value))
        state = 'unchecked';
      else {
        const entries = current.value as unknown[];
        state = owned.value.every((entry) => entries.some((have) => valuesEqual(have, entry)))
          ? 'ok'
          : 'edited';
      }
    } else state = 'edited';
    claims.push({
      claim: id,
      kind: 'key',
      path: key.file,
      state,
      executable: exec.has(`key:${id}`),
    });
  }

  const executableDrift = claims.filter(
    (c) =>
      c.executable &&
      (c.state === 'edited' || c.state === 'markers-broken' || c.state === 'unchecked'),
  );
  const status: ApplicationStatus = {
    harness: app.harness,
    version: app.version,
    part: app.part,
    target: app.target,
    claims,
    executableDrift,
    updateAvailable: false,
    warnings,
  };
  if (options.provider?.revocation !== undefined) {
    try {
      const found = await options.provider.revocation(app.harness, app.version, app.source.commit);
      if (found !== undefined) {
        status.revoked = {
          reason: found.reason,
          ...(found.advisory === undefined ? {} : { advisory: found.advisory }),
        };
      }
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      status.warnings.push(`could not check whether this version is revoked: ${why}`);
    }
  }
  if (options.fetch === true && options.provider !== undefined) {
    const latest = latestVersion(await options.provider.versions(app.harness));
    const mine = parseVersion(app.version);
    const theirs = latest === undefined ? undefined : parseVersion(latest);
    if (latest !== undefined) status.latest = latest;
    status.updateAvailable =
      mine !== undefined && theirs !== undefined && compareVersions(theirs, mine) > 0;
  }
  return status;
}

export async function status(options: StatusOptions): Promise<StatusReport> {
  const lockState = await diskReader(options.dir)(LOCK_FILE);
  if (lockState === undefined) return { applications: [], executableDrift: false, revoked: false };
  let applications: LockApplication[];
  try {
    applications = parseLock(decodeText(lockState.content) ?? '').applications;
  } catch (error) {
    if (error instanceof LockError) throw new OperationError(error.message);
    throw error;
  }
  const out: ApplicationStatus[] = [];
  for (const app of applications) out.push(await applicationStatus(app, options));
  return {
    applications: out,
    executableDrift: out.some((a) => a.executableDrift.length > 0),
    revoked: out.some((a) => a.revoked !== undefined),
  };
}
