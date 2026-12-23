import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { repositoryRoot } from '../git/repo.js';
import { defaultPaths, librariesProvider, type Paths, readConfig } from '../library/index.js';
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
import { updatePrCommand } from '../update-pr/command.js';
import type { Fetch } from '../update-pr/host.js';
import { validateHarnessDir } from '../validate/index.js';
import { formatIssue } from '../validate/issues.js';
import { libraryCommand } from './library.js';
import { harnessRef, type Parsed, parseOptions, UsageError } from './options.js';
import { describeItem, formatPlan, formatResult, formatStatus } from './print.js';

const HELP = `Usage: harnessed <command> [options]

Set up a repository for high-quality AI-assisted work from versioned, per-stack harnesses.

Commands:
  apply <namespace>/<harness>[@version]   Apply a harness to the repository or one of its packages
  update [<harness>]                      Update applied harnesses with a three-way merge
  update --pr [<harness>]                 Open or refresh one pull request per harness with an update
  remove <harness>                        Remove an applied harness
  status                                  Show applied harnesses, drift and available updates
  new <harness>[@version] <dir>           Create a project from a starter harness
  init <harness>[@version]                Create a project from a starter in the current empty directory
  validate <dir>                          Check a harness directory against the format
  library add <address>                   Add a library (an https:// or ssh:// address, or a path)
  library list                            Show the configured libraries
  library remove <namespace>              Stop using a library
  library index [dir]                     Write index.json for a library you own (from its tags)

Options:
  --library <dir>        Read harnesses from a library directory on this machine, as it is (no
                         index, wait or revocation). Without it, the configured libraries are used
  --offline              Use the copy of the libraries fetched earlier; no network
  --target <path>        The workspace package to apply to or remove from (default: the root)
  --param <name=value>   An answer to a harness parameter (repeatable)
  --resolve <x=answer>   Answer a decision or a conflict, by path or claim id: ours, theirs,
                         skip, replace, adopt, or @<file> with the merged content (repeatable)
  --accept <id=sha256>   Accept one executable item, by its id and the hash shown (repeatable)
  --decline <id>         Leave out one executable item, and what only exists for it (a hook's
                         script), and write the rest; declining create stops new (repeatable)
  --dry-run              Show the plan and stop
  --here                 Write into the working tree instead of a new branch
  --diff                 Show the full diff of the plan
  --yes                  Confirm the plan without asking (executable items still need --accept
                         or --decline)
  --to <version>         update: the version to update to (default: the latest)
  --adopt                update: when the applied version cannot be rendered again, adopt the
                         current files instead of stopping
  --seeds                remove: also delete starter files still as they were written
  --fetch                status: look for newer versions
  --check                status: exit with 1 when executable content changed since it was accepted
                         or an applied version is revoked
  --wait-days <n>        library add: days a new version waits before it is offered (default 7)
  --namespace <name>     library index: the library's namespace (once; then it is read from index.json)
  --name <name>          library index: the library's name
  --maintainer <who>     library index: maintainer of a harness CODEOWNERS does not cover (repeatable)
  --pm <manager>         The package manager, when the repository does not say (pnpm, npm, yarn, bun)
  --pr                   update: open or refresh a pull (or merge) request per harness on the code
                         host, for versions past their library's wait. Executable changes are never
                         applied: their pull request is a draft that waits for a person's consent.
                         The token is read from HARNESSED_TOKEN (or GITHUB_TOKEN, GITLAB_TOKEN)
  --host <github|gitlab> update --pr: the code host (default: from the CI or the remote's address)
  --repo <owner/name>    update --pr: the repository or GitLab project (default: from the CI or remote)
  --api-url <url>        update --pr: the host's API, for GitHub Enterprise or a GitLab of your own
  --base <branch>        update --pr: the branch to merge into (default: the CI's or the current one)
  --remote <name>        update --pr: the remote to push branches to (default: origin)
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
  /** Where the library list and the library cache live; the user's own directories by default. */
  paths?: Paths;
  /** The environment `update --pr` reads its host and token from; the process's by default. */
  env?: Readonly<Record<string, string | undefined>>;
  /** How `update --pr` talks to the code host; the global `fetch` by default. */
  fetch?: Fetch;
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
 * Where harnesses come from: `--library <dir>` (a library directory on this machine, read as it
 * is), or else the libraries the person configured. The lock's `source.library` is only matched
 * against those: a repository cannot name a place to fetch from.
 */
async function providerFor(parsed: Parsed, io: Io, fetchNow = true): Promise<HarnessProvider> {
  if (parsed.library !== undefined) {
    const dir = resolve(io.cwd, parsed.library);
    if (!isDir(dir)) throw new UsageError(`--library ${parsed.library} is not a directory.`);
    return gitLibrary(dir);
  }
  const paths = io.paths ?? defaultPaths();
  const config = await readConfig(paths.configFile);
  if (config.libraries.length === 0) {
    throw new UsageError(
      'No library is configured. Add one with "harnessed library add <address>", or pass --library <directory>.',
    );
  }
  return librariesProvider(config.libraries, {
    cacheDir: paths.cacheDir,
    mode: parsed.offline || !fetchNow ? 'cached' : 'online',
    warn: (text) => io.err(`warning: ${text}\n`),
  });
}

/** What the person answered so far, kept across the plans one command shows. */
interface Answers {
  accepted: Map<string, string>;
  declined: Set<string>;
}

function answersFrom(parsed: Parsed): Answers {
  return { accepted: new Map(parsed.accepted), declined: new Set(parsed.declined) };
}

/**
 * Collects the consent: `--accept` and `--decline` first, then, in a terminal, one question per
 * item left, where "no" declines the item. Without a terminal an item with no answer stops it.
 */
async function consentFor(
  items: readonly ExecutableItem[],
  io: Io,
  answers: Answers,
): Promise<Consent | false> {
  const missing = items.filter(
    (item) =>
      item.needsConsent &&
      answers.accepted.get(item.id) !== item.hash &&
      !answers.declined.has(item.id),
  );
  if (missing.length > 0 && io.ask === undefined) {
    io.err(
      `Nothing was written. These executable items need an answer; after reading them above, accept each one, or leave it out, with:\n${missing
        .map((item) => `  --accept ${item.id}=${item.hash}\n  --decline ${item.id}`)
        .join('\n')}\n`,
    );
    return false;
  }
  for (const item of missing) {
    io.out(`${describeItem(item)}\n`);
    if (await (io.ask as NonNullable<Io['ask']>)(`Accept ${item.id}?`)) {
      answers.accepted.set(item.id, item.hash);
    } else {
      answers.declined.add(item.id);
      io.out(`Left out: ${item.id}.\n`);
    }
  }
  return { accepted: new Map(answers.accepted), declined: new Set(answers.declined) };
}

async function confirmPlan(
  plan: OperationPlan,
  parsed: Parsed,
  io: Io,
  answers: Answers,
): Promise<Consent | false> {
  const consent = await consentFor(plan.items, io, answers);
  if (consent === false) return false;
  // Items declined just now are still in this plan: the operation plans again without them and
  // shows that plan, which is the one to confirm.
  if ([...(consent.declined ?? [])].some((id) => !plan.declineRequest.includes(id))) {
    return consent;
  }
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
  const answers = answersFrom(parsed);
  const result = await runOperation(req, {
    cwd: io.cwd,
    provider: await providerFor(parsed, io),
    adapters: DEFAULT_ADAPTERS,
    resolutions: parsed.resolutions,
    declined: parsed.declined,
    here: parsed.here,
    dryRun: parsed.dryRun,
    exec: spawnExec,
    ...(parsed.pm === undefined ? {} : { pm: parsed.pm }),
    confirm: async (plan) => {
      shown = plan;
      io.out(await formatPlan(plan, parsed.diff));
      return confirmPlan(plan, parsed, io, answers);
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
  const answers = answersFrom(parsed);
  const result = await createProject({
    dir: resolve(io.cwd, dir),
    harness: ref.id,
    ...(ref.version === undefined ? {} : { version: ref.version }),
    params: parsed.params,
    provider: await providerFor(parsed, io),
    adapters: DEFAULT_ADAPTERS,
    resolutions: parsed.resolutions,
    declined: parsed.declined,
    exec: spawnExec,
    ...(parsed.pm === undefined ? {} : { pm: parsed.pm }),
    confirmCreate: async (item) => {
      io.out(`The starter runs this command (it may use the network):\n${describeItem(item)}\n`);
      return consentFor([item], io, answers);
    },
    confirm: async (plan) => {
      io.out(await formatPlan(plan, parsed.diff));
      return confirmPlan(plan, parsed, io, answers);
    },
  });
  if (!result.created) {
    if (answers.declined.has(result.item.id)) {
      io.err('Nothing was created: the create command was declined, and a starter needs it.\n');
    }
    return 1;
  }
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
    provider = await providerFor(parsed, { ...io, cwd: root }, parsed.fetch || parsed.check);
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
  return parsed.check && (report.executableDrift || report.revoked) ? 1 : 0;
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
      case 'update':
        if (parsed.pr) {
          return await updatePrCommand(parsed, io, io.paths ?? defaultPaths(), {
            env: io.env ?? process.env,
            fetch: io.fetch ?? fetch,
          });
        }
        return await operation(command, parsed, io);
      case 'apply':
      case 'remove':
        return await operation(command, parsed, io);
      case 'new':
      case 'init':
        return await starter(command, parsed, io);
      case 'status':
        return await statusCommand(parsed, io);
      case 'validate':
        return await validateCommand(parsed, io);
      case 'library':
        return await libraryCommand(parsed, io, io.paths ?? defaultPaths());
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
