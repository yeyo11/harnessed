import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { repositoryRoot } from '../git/repo.js';
import { parseLock } from '../lock/lock.js';
import { LOCK_FILE, type LockSource } from '../lock/types.js';
import { DEFAULT_ADAPTERS } from '../ops/adapters.js';
import {
  type Consent,
  createProject,
  gitLibrary,
  type HarnessProvider,
  OperationError,
  type OperationPlan,
  type OperationRequest,
  runOperation,
  spawnExec,
  status,
} from '../ops/index.js';
import type { ExecutableItem } from '../ops/items.js';
import { validateHarnessDir } from '../validate/index.js';
import { formatIssue } from '../validate/issues.js';
import { harnessRef, type Parsed, parseOptions, UsageError } from './options.js';
import { describeItem, formatPlan, formatResult, formatStatus } from './print.js';

const HELP = `Usage: harnessed <command> [options]

Set up a repository for high-quality AI-assisted work from versioned, per-stack harnesses.

Commands:
  apply <namespace>/<harness>[@version]   Apply a harness to the repository or one of its packages
  update [<harness>]                      Update applied harnesses with a three-way merge
  remove <harness>                        Remove an applied harness
  status                                  Show applied harnesses, drift and available updates
  new <harness>[@version] <dir>           Create a project from a starter harness
  init <harness>[@version]                Create a project from a starter in the current empty directory
  validate <dir>                          Check a harness directory against the format

Options:
  --library <dir>        The library repository to read harnesses from (a git repository here)
  --target <path>        The workspace package to apply to or remove from (default: the root)
  --param <name=value>   An answer to a harness parameter (repeatable)
  --resolve <x=answer>   Answer a decision or a conflict, by path or claim id: ours, theirs,
                         skip, replace, adopt, or @<file> with the merged content (repeatable)
  --accept <id=sha256>   Accept one executable item, by its id and the hash shown (repeatable)
  --dry-run              Show the plan and stop
  --here                 Write into the working tree instead of a new branch
  --diff                 Show the full diff of the plan
  --yes                  Confirm the plan without asking (executable items still need --accept)
  --to <version>         update: the version to update to (default: the latest)
  --adopt                update: when the applied version cannot be rendered again, adopt the
                         current files instead of stopping
  --seeds                remove: also delete starter files still as they were written
  --fetch                status: look for newer versions
  --check                status: exit with 1 when executable content changed since it was accepted
  --pm <manager>         The package manager, when the repository does not say (pnpm, npm, yarn, bun)
  -h, --help             Show this help
  -v, --version          Show the version
`;

function version(): string {
  // The compiled file sits in dist/cli/, two levels below the package root.
  const raw = readFileSync(new URL('../../package.json', import.meta.url), 'utf8');
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed === 'object' && parsed !== null && 'version' in parsed) {
    return String(parsed.version);
  }
  return 'unknown';
}

export interface Io {
  cwd: string;
  out: (text: string) => void;
  err: (text: string) => void;
  /** Asks a yes/no question; `undefined` when there is no terminal to ask in. */
  ask?: (question: string) => Promise<boolean>;
}

function terminalIo(): Io {
  const interactive = process.stdin.isTTY === true && process.stdout.isTTY === true;
  const io: Io = {
    cwd: process.cwd(),
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
  };
  if (interactive) {
    io.ask = async (question) => {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        return /^y(es)?$/i.test((await rl.question(`${question} [y/N] `)).trim());
      } finally {
        rl.close();
      }
    };
  }
  return io;
}

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Where harnesses come from: `--library`, or else the library each application's lock entry names,
 * when it is a directory on this machine. Configured and remote libraries arrive with task E7.
 */
async function providerFor(parsed: Parsed, cwd: string): Promise<HarnessProvider> {
  if (parsed.library !== undefined) {
    const dir = resolve(cwd, parsed.library);
    if (!isDir(dir)) throw new UsageError(`--library ${parsed.library} is not a directory.`);
    return gitLibrary(dir);
  }
  const root = (await repositoryRoot(cwd)) ?? cwd;
  const lockPath = resolve(root, LOCK_FILE);
  const pins = existsSync(lockPath) ? parseLock(readFileSync(lockPath, 'utf8')).applications : [];
  const local = (library: string): HarnessProvider => {
    if (!isDir(library)) {
      throw new OperationError(
        `The library ${library} is not a directory on this machine; pass --library <path to a clone of it>.`,
      );
    }
    return gitLibrary(library);
  };
  const forId = (id: string): HarnessProvider => {
    const pin = pins.find((app) => app.harness === id);
    if (pin === undefined)
      throw new UsageError(`No library is known for ${id}; pass --library <dir>.`);
    return local(pin.source.library);
  };
  return {
    versions: (id) => forId(id).versions(id),
    resolve: (id, v) => forId(id).resolve(id, v),
    load: (pin: LockSource) => local(pin.library).load(pin),
  };
}

/** Collects the consent: `--accept` first, then, in a terminal, one question per item left. */
async function consentFor(
  items: readonly ExecutableItem[],
  parsed: Parsed,
  io: Io,
): Promise<Consent | false> {
  const accepted = new Map(parsed.accepted);
  const missing = items.filter((item) => item.needsConsent && accepted.get(item.id) !== item.hash);
  if (missing.length === 0) return { accepted };
  if (io.ask === undefined) {
    io.err(
      `Nothing was written. These executable items need your consent; after reading them above, accept each one with:\n${missing
        .map((item) => `  --accept ${item.id}=${item.hash}`)
        .join('\n')}\n`,
    );
    return false;
  }
  for (const item of missing) {
    io.out(`${describeItem(item)}\n`);
    if (!(await io.ask(`Accept ${item.id}?`))) {
      io.err(`Nothing was written: ${item.id} was not accepted.\n`);
      return false;
    }
    accepted.set(item.id, item.hash);
  }
  return { accepted };
}

async function confirmPlan(plan: OperationPlan, parsed: Parsed, io: Io): Promise<Consent | false> {
  const consent = await consentFor(plan.items, parsed, io);
  if (consent === false) return false;
  if (parsed.yes) return { ...consent, planHash: plan.planHash };
  if (io.ask === undefined) {
    io.err('Nothing was written: confirm the plan with --yes.\n');
    return false;
  }
  const what = parsed.here ? 'Write this plan into the working tree?' : 'Create the branch?';
  if (!(await io.ask(what))) {
    io.err('Nothing was written.\n');
    return false;
  }
  return { ...consent, planHash: plan.planHash };
}

function request(command: string, parsed: Parsed): OperationRequest {
  const [first] = parsed.positionals;
  if (command === 'apply') {
    const ref = harnessRef(first, 'apply');
    return {
      op: 'apply',
      harness: ref.id,
      ...(ref.version === undefined ? {} : { version: ref.version }),
      ...(parsed.target === undefined ? {} : { target: parsed.target }),
      params: parsed.params,
    };
  }
  if (command === 'update') {
    const ref = first === undefined ? undefined : harnessRef(first, 'update');
    const to = parsed.to ?? ref?.version;
    return {
      op: 'update',
      ...(ref === undefined ? {} : { harness: ref.id }),
      ...(to === undefined ? {} : { to }),
      params: parsed.params,
      adopt: parsed.adopt,
    };
  }
  const ref = harnessRef(first, 'remove');
  return {
    op: 'remove',
    harness: ref.id,
    ...(parsed.target === undefined ? {} : { target: parsed.target }),
    seeds: parsed.seeds,
  };
}

async function operation(command: string, parsed: Parsed, io: Io): Promise<number> {
  const req = request(command, parsed);
  let shown: OperationPlan | undefined;
  const result = await runOperation(req, {
    cwd: io.cwd,
    provider: await providerFor(parsed, io.cwd),
    adapters: DEFAULT_ADAPTERS,
    resolutions: parsed.resolutions,
    here: parsed.here,
    dryRun: parsed.dryRun,
    exec: spawnExec,
    ...(parsed.pm === undefined ? {} : { pm: parsed.pm }),
    confirm: async (plan) => {
      shown = plan;
      io.out(await formatPlan(plan, parsed.diff));
      return confirmPlan(plan, parsed, io);
    },
  });
  if (shown === undefined) io.out(await formatPlan(result.plan, parsed.diff));
  if (result.written) {
    io.out(formatResult(result, parsed.here));
    return 0;
  }
  switch (result.reason) {
    case 'dry-run':
      return 0;
    case 'nothing-to-do':
      io.out('Nothing to change.\n');
      return 0;
    case 'not-ok':
      io.err('Nothing was written: answer the conflicts above with --resolve and run it again.\n');
      return 1;
    default:
      return 1;
  }
}

async function starter(command: string, parsed: Parsed, io: Io): Promise<number> {
  const ref = harnessRef(parsed.positionals[0], command);
  const dir = command === 'new' ? parsed.positionals[1] : '.';
  if (dir === undefined)
    throw new UsageError('new needs a directory: harnessed new <harness> <dir>.');
  if (parsed.library === undefined) throw new UsageError(`${command} needs --library <dir>.`);
  const result = await createProject({
    dir: resolve(io.cwd, dir),
    harness: ref.id,
    ...(ref.version === undefined ? {} : { version: ref.version }),
    params: parsed.params,
    provider: await providerFor(parsed, io.cwd),
    adapters: DEFAULT_ADAPTERS,
    resolutions: parsed.resolutions,
    exec: spawnExec,
    ...(parsed.pm === undefined ? {} : { pm: parsed.pm }),
    confirmCreate: async (item) => {
      io.out(`The starter runs this command (it may use the network):\n${describeItem(item)}\n`);
      return consentFor([item], parsed, io);
    },
    confirm: async (plan) => {
      io.out(await formatPlan(plan, parsed.diff));
      return confirmPlan(plan, parsed, io);
    },
  });
  if (!result.created) return 1;
  if (
    result.apply !== undefined &&
    !result.apply.written &&
    result.apply.reason !== 'nothing-to-do'
  ) {
    io.err(
      `Created ${result.dir}, but the harness was not applied; run "harnessed apply" there.\n`,
    );
    return 1;
  }
  io.out(
    `Created ${result.dir}${result.commit === undefined ? '' : ` with a first commit ${result.commit.slice(0, 12)}`}.\n`,
  );
  return 0;
}

async function statusCommand(parsed: Parsed, io: Io): Promise<number> {
  const root = (await repositoryRoot(io.cwd)) ?? io.cwd;
  let provider: HarnessProvider | undefined;
  try {
    provider = await providerFor(parsed, root);
  } catch {
    provider = undefined;
  }
  const report = await status({
    dir: root,
    adapters: DEFAULT_ADAPTERS,
    fetch: parsed.fetch,
    ...(provider === undefined ? {} : { provider }),
    ...(parsed.pm === undefined ? {} : { pm: parsed.pm }),
  });
  io.out(formatStatus(report));
  return parsed.check && report.executableDrift ? 1 : 0;
}

async function validateCommand(parsed: Parsed, io: Io): Promise<number> {
  const dir = parsed.positionals[0];
  if (dir === undefined) throw new UsageError('validate needs a harness directory.');
  const result = await validateHarnessDir(resolve(io.cwd, dir));
  for (const issue of result.errors) io.err(`error: ${formatIssue(issue)}\n`);
  for (const issue of result.warnings) io.err(`warning: ${formatIssue(issue)}\n`);
  if (result.ok) io.out(`${dir} is a valid harness.\n`);
  return result.ok ? 0 : 1;
}

export async function main(argv: readonly string[], io: Io = terminalIo()): Promise<number> {
  const [command, ...rest] = argv;
  if (command === undefined || command === '-h' || command === '--help' || command === 'help') {
    io.out(HELP);
    return 0;
  }
  if (command === '-v' || command === '--version') {
    io.out(`${version()}\n`);
    return 0;
  }
  try {
    const parsed = parseOptions(rest);
    if (parsed.help) {
      io.out(HELP);
      return 0;
    }
    switch (command) {
      case 'apply':
      case 'update':
      case 'remove':
        return await operation(command, parsed, io);
      case 'new':
      case 'init':
        return await starter(command, parsed, io);
      case 'status':
        return await statusCommand(parsed, io);
      case 'validate':
        return await validateCommand(parsed, io);
      default:
        io.err(`harnessed: unknown command "${command}". Run "harnessed --help".\n`);
        return 2;
    }
  } catch (error) {
    if (error instanceof UsageError) {
      io.err(`harnessed: ${error.message}\n`);
      return 2;
    }
    if (error instanceof OperationError || (error instanceof Error && error.name === 'LockError')) {
      io.err(`harnessed: ${error.message}\n`);
      return 1;
    }
    throw error;
  }
}
