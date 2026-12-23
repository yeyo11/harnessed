/**
 * `harnessed new` and `init` (docs/plan.md, section 4.5): run the starter's pinned `create`
 * command, check the files it promised, apply the harness into the result with `--here`, and make
 * the first commit when the starter made no repository.
 *
 * `create` runs in an empty directory beside the destination. Starters differ in where they write
 * (`create-vite <name>` makes `<name>/`, `go mod init` writes into the current directory), so
 * when the command leaves exactly one directory named after the project, that is the project;
 * otherwise what it wrote is. Either way the result is moved into the destination, so a starter
 * cannot write anywhere else the engine would then treat as the project.
 */

import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readdir, rename, rm } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import type { PackageManager } from '../format/types.js';
import { initRepository } from '../git/repo.js';
import { createEnv } from '../render/env.js';
import { resolveParams } from '../render/params.js';
import { fillTemplate } from '../render/template.js';
import { fsReader } from '../workspace/reader.js';
import { detectWorkspace } from '../workspace/workspace.js';
import {
  type Consent,
  ConsentError,
  type OperationResult,
  type RunOptions,
  runOperation,
} from './execute.js';
import { commandHash, type ExecutableItem } from './items.js';
import { coerceAnswers } from './plan.js';
import { type Exec, type ExecResult, OperationError } from './types.js';

export interface NewOptions extends Omit<RunOptions, 'cwd' | 'here' | 'dryRun' | 'exec'> {
  /** The project directory: absent, or empty. */
  dir: string;
  harness: string;
  version?: string;
  params?: Readonly<Record<string, unknown>>;
  exec: Exec;
  /** Asked before `create` runs; returns the consent, or `false` to stop. */
  confirmCreate?: (item: ExecutableItem) => Promise<Consent | false>;
  createTimeoutMs?: number;
}

export interface NewResult {
  created: boolean;
  /** Why the project was not created: no consent was given, or `create` was declined. */
  reason?: 'declined';
  dir: string;
  item: ExecutableItem;
  create?: ExecResult;
  apply?: OperationResult;
  /** The first commit, when the engine made the repository. */
  commit?: string;
}

const MANAGERS: readonly PackageManager[] = ['pnpm', 'npm', 'yarn', 'bun'];

async function checkEmpty(dir: string): Promise<void> {
  let stat: Awaited<ReturnType<typeof lstat>>;
  try {
    stat = await lstat(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (!stat.isDirectory()) throw new OperationError(`${dir} exists and is not a directory.`);
  if ((await readdir(dir)).length > 0) throw new OperationError(`${dir} is not empty.`);
}

async function projectRoot(staging: string, name: string): Promise<string> {
  const entries = await readdir(staging);
  if (
    entries.length === 1 &&
    entries[0] === name &&
    (await lstat(join(staging, name))).isDirectory()
  ) {
    return join(staging, name);
  }
  return staging;
}

/** Creates a project from a starter harness. */
export async function createProject(options: NewOptions): Promise<NewResult> {
  const dir = resolve(options.dir);
  await checkEmpty(dir);
  const loaded = await options.provider.resolve(options.harness, options.version);
  const { manifest } = loaded;
  const create = manifest.create;
  if (create === undefined) {
    throw new OperationError(`${manifest.id} is not a starter: it has no create command.`);
  }
  const projectName = basename(dir);
  const answers = coerceAnswers(manifest.params, options.params ?? {});
  const resolved = resolveParams(manifest.params, answers);
  if (resolved.issues.length > 0) {
    throw new OperationError(resolved.issues.map((issue) => issue.message).join('\n'));
  }
  const env = createEnv({ part: 'root', params: resolved.values, projectName, pm: options.pm });
  const argv = create.command.map((arg) => {
    const filled = fillTemplate(arg, env, 'create');
    if (filled.issues.length > 0) {
      throw new OperationError(
        `The create command cannot be filled: ${filled.issues.map((i) => i.message).join(' ')}`,
      );
    }
    return filled.text;
  });
  const item: ExecutableItem = {
    id: 'create',
    kind: 'create',
    harness: manifest.id,
    content: argv.join(' '),
    hash: commandHash(argv),
    needsConsent: true,
    ...(create.why === undefined ? {} : { why: create.why }),
  };
  if (options.declined?.has(item.id) === true) {
    return { created: false, reason: 'declined', dir, item };
  }
  const consent =
    options.confirmCreate === undefined ? options.consent : await options.confirmCreate(item);
  if (consent === undefined || consent === false)
    return { created: false, reason: 'declined', dir, item };
  // Without its `create` there is no project to apply the harness to: declining it stops `new`.
  if (consent.declined?.has(item.id) === true) {
    if (consent.accepted.has(item.id)) {
      throw new OperationError('create is both accepted and declined; give one answer.');
    }
    return { created: false, reason: 'declined', dir, item };
  }
  if (consent.accepted.get(item.id) !== item.hash) throw new ConsentError([item]);

  await mkdir(dirname(dir), { recursive: true });
  const staging = await mkdtemp(join(dirname(dir), '.harnessed-new-'));
  let result: ExecResult;
  try {
    result = await options.exec({
      argv,
      cwd: staging,
      timeoutMs: options.createTimeoutMs ?? 10 * 60_000,
    });
    if (result.code !== 0) {
      const why = result.timedOut ? 'timed out' : `exited with ${result.code ?? result.signal}`;
      const tail = (result.stderr || result.stdout).trim().split('\n').slice(-10).join('\n');
      throw new OperationError(`The create command ${why}:\n${tail}`);
    }
    const root = await projectRoot(staging, projectName);
    const missing = create.expects.filter((path) => !existsSync(join(root, path)));
    if (missing.length > 0) {
      throw new OperationError(`The create command did not produce ${missing.join(', ')}.`);
    }
    await mkdir(dir, { recursive: true });
    for (const entry of await readdir(root)) await rename(join(root, entry), join(dir, entry));
  } finally {
    await rm(staging, { recursive: true, force: true });
  }

  // `{{h:pm}}` needs a package manager; a starter run without an install has no lockfile yet, so
  // the manager that ran it is the best evidence left.
  const pm =
    options.pm ??
    detectWorkspace(fsReader(dir)).packageManager ??
    MANAGERS.find((manager) => manager === argv[0]);
  const apply = await runOperation(
    {
      op: 'apply',
      harness: manifest.id,
      version: manifest.version,
      ...(options.params === undefined ? {} : { params: options.params }),
    },
    { ...options, cwd: dir, here: true, exec: options.exec, ...(pm === undefined ? {} : { pm }) },
  );
  const out: NewResult = { created: true, dir, item, create: result, apply };
  const applied = apply.written || apply.reason === 'nothing-to-do';
  if (applied && !existsSync(join(dir, '.git'))) {
    out.commit = await initRepository(
      dir,
      `chore: create ${projectName} from ${manifest.id} ${manifest.version}\n`,
    );
  }
  return out;
}
