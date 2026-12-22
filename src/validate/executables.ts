import {
  type ExecutableFileKind,
  executableFileKind,
  FORBIDDEN_SETTINGS_POINTERS,
  isForbiddenPath,
  isToolSettingsFile,
  pointerWithin,
} from '../format/executables.js';
import type { Ecosystem, FileEntry, Part } from '../format/types.js';
import { checkWorkflow } from './ci.js';
import { isShell, unpinnedReason } from './commands.js';
import { type Context, fileEntries, intentOf, partsInScope, sourcePath } from './context.js';
import { pointerSegments, readStructured, resolvePointer } from './modes.js';

const P = { file: 'permissions.json' };
const M = { file: 'harness.json' };

const KIND_NAMES: Readonly<Record<ExecutableFileKind, string>> = {
  'ci-workflow': 'a CI workflow',
  'git-hook': 'a git hook',
  'build-script': 'a build script',
  shebang: 'a script (it starts with #!)',
  'executable-bit': 'an executable file',
};

/** A value a file entry writes at a pointer of its destination. */
interface Written {
  pointer: string;
  value: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * What a structured file entry writes: each owned key for `keys`, the whole document otherwise.
 * `undefined` when the values cannot be read (TOML, or a file that does not parse).
 */
function writtenValues(
  ctx: Context,
  part: Part,
  entry: FileEntry,
  from: string,
): Written[] | undefined {
  if (entry.mode === 'section') return [];
  const parsed = readStructured(ctx, sourcePath(part, from));
  if (parsed === undefined || !parsed.ok) return undefined;
  if (entry.mode !== 'keys') return [{ pointer: '', value: parsed.value }];
  const out: Written[] = [];
  for (const pointer of entry.keys ?? []) {
    const resolved = resolvePointer(parsed.value, pointer);
    if (resolved.found) out.push({ pointer, value: resolved.value });
  }
  return out;
}

/** The members of the object at `target` that the written values set, with their values. */
function membersAt(written: readonly Written[], target: string): [string, unknown][] {
  const out: [string, unknown][] = [];
  for (const { pointer, value } of written) {
    if (pointer === target || pointerWithin(target, pointer)) {
      const rest = pointer === target ? '' : target.slice(pointer.length);
      const resolved = resolvePointer(value, rest);
      if (resolved.found && isRecord(resolved.value)) out.push(...Object.entries(resolved.value));
    } else if (pointerWithin(pointer, target)) {
      const segments = pointerSegments(pointer.slice(target.length));
      const key = segments[0];
      if (key !== undefined) out.push([key, segments.length === 1 ? value : undefined]);
    }
  }
  return out;
}

/** The values written at `target` or under it, whether set directly or through a parent. */
function reach(written: readonly Written[], target: string): unknown[] {
  const out: unknown[] = [];
  for (const { pointer, value } of written) {
    if (pointerWithin(pointer, target)) {
      out.push(value);
    } else if (pointerWithin(target, pointer)) {
      const resolved = resolvePointer(value, target.slice(pointer.length));
      if (resolved.found) out.push(resolved.value);
    }
  }
  return out;
}

const ECOSYSTEMS: readonly Ecosystem[] = ['npm', 'cargo', 'go'];
const NPM_DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies'];
const CARGO_DEPENDENCY_TABLES = [
  '/dependencies',
  '/dev-dependencies',
  '/build-dependencies',
  '/workspace/dependencies',
];

export function checkExecutables(ctx: Context): void {
  const { manifest, permissions, issues } = ctx;
  const usedCi = new Set<string>();
  const usedFiles = new Set<string>();
  const usedPackageScripts = new Set<string>();
  const usedSettings = new Set<string>();
  const usedAllow = new Set<string>();
  const usedDependencies = new Set<string>();

  const dependencyDeclared = (ecosystem: Ecosystem, name: string, version?: string): boolean => {
    const specs = permissions.dependencies?.[ecosystem] ?? [];
    const hit = specs.find((spec) =>
      version === undefined ? spec.startsWith(`${name}@`) : spec === `${name}@${version}`,
    );
    if (hit !== undefined) usedDependencies.add(`${ecosystem}:${hit}`);
    return hit !== undefined;
  };

  const requireFileDeclared = (path: string, kind: ExecutableFileKind, file: string): void => {
    if (permissions.files?.some((f) => f.path === path)) {
      usedFiles.add(path);
      return;
    }
    issues.error(
      'undeclared-executable',
      `is ${KIND_NAMES[kind]}; declare "${path}" under files in permissions.json, with why it is needed.`,
      { file },
    );
  };

  for (const part of partsInScope(manifest)) {
    for (const entry of fileEntries(manifest, part)) {
      if (isForbiddenPath(entry.path)) {
        issues.error(
          'forbidden-setting',
          `files.${part} writes ${entry.path}; MCP servers are left out of v1 and the engine never writes it.`,
          M,
        );
        continue;
      }
      const sources = entry.stub === undefined ? [entry.path] : [entry.path, entry.stub];
      for (const from of sources) {
        const file = sourcePath(part, from);
        const content = ctx.source.get(file);
        const kind = executableFileKind(
          entry.path,
          content?.bytes,
          (content?.executable ?? false) || entry.executable === true,
        );
        if (kind === 'ci-workflow') {
          if (part === 'package') {
            issues.error(
              'ci-in-package-part',
              'is a CI workflow in the package part; CI belongs to the root part in v1.',
              { file },
            );
          }
          const declaration = permissions.ci?.find((c) => c.file === entry.path);
          if (declaration === undefined) {
            issues.error(
              'undeclared-executable',
              `is a CI workflow; declare "${entry.path}" under ci in permissions.json with its permissions, secrets and actions.`,
              { file },
            );
          } else {
            usedCi.add(entry.path);
            const text = ctx.text(file);
            if (text !== undefined) checkWorkflow(file, text, declaration, issues);
          }
        } else if (kind !== undefined) {
          requireFileDeclared(entry.path, kind, file);
        }

        const name = entry.path.slice(entry.path.lastIndexOf('/') + 1);
        if (name === 'package.json') {
          const written = writtenValues(ctx, part, entry, from);
          if (written === undefined) continue;
          for (const [script] of membersAt(written, '/scripts')) {
            if (permissions.packageScripts?.includes(script)) {
              usedPackageScripts.add(script);
            } else {
              issues.error(
                'undeclared-executable',
                `writes the package script "${script}"; declare it under packageScripts in permissions.json.`,
                { file },
              );
            }
          }
          for (const field of NPM_DEPENDENCY_FIELDS) {
            for (const [dependency, version] of membersAt(written, `/${field}`)) {
              const v = typeof version === 'string' ? version : undefined;
              if (!dependencyDeclared('npm', dependency, v)) {
                issues.error(
                  'undeclared-executable',
                  `adds the dependency "${dependency}${v === undefined ? '' : `@${v}`}"; declare it under dependencies.npm in permissions.json.`,
                  { file },
                );
              }
            }
          }
        }
        if (name === 'Cargo.toml' && entry.mode === 'keys') {
          for (const pointer of entry.keys ?? []) {
            for (const table of CARGO_DEPENDENCY_TABLES) {
              if (pointerWithin(table, pointer)) {
                issues.error(
                  'undeclared-executable',
                  `owns the whole "${pointer}" table, so the dependencies it adds cannot be checked; own each dependency as its own key.`,
                  { file },
                );
              } else if (pointerWithin(pointer, table)) {
                const crate = pointerSegments(pointer.slice(table.length))[0];
                if (crate !== undefined && !dependencyDeclared('cargo', crate)) {
                  issues.error(
                    'undeclared-executable',
                    `adds the crate "${crate}"; declare it under dependencies.cargo in permissions.json.`,
                    { file },
                  );
                }
              }
            }
          }
        }
        if (isToolSettingsFile(entry.path)) {
          const written = writtenValues(ctx, part, entry, from);
          if (written === undefined) continue;
          for (const forbidden of FORBIDDEN_SETTINGS_POINTERS) {
            if (reach(written, forbidden).length > 0) {
              issues.error(
                'forbidden-setting',
                `writes "${forbidden}", a settings key the engine never writes in v1.`,
                { file },
              );
            }
          }
          const pointers: string[] = [];
          const hooks = membersAt(written, '/hooks');
          for (const [event] of hooks) pointers.push(`/hooks/${event}`);
          if (hooks.length === 0 && reach(written, '/hooks').length > 0) {
            issues.error(
              'undeclared-executable',
              'writes hooks in a form this check cannot list; write each "/hooks/<Event>" as an object key.',
              { file },
            );
          }
          const allowed = reach(written, '/permissions/allow');
          if (allowed.length > 0) pointers.push('/permissions/allow');
          for (const rule of allowed.flat()) {
            if (typeof rule === 'string' && rule.includes('*')) {
              issues.error(
                'wildcard-allow',
                `allows "${rule}"; allow only named commands, never wildcards.`,
                { file },
              );
            }
          }
          for (const pointer of pointers) {
            const declared = permissions.settings?.find((d) => pointerWithin(pointer, d));
            if (declared === undefined) {
              issues.error(
                'undeclared-executable',
                `writes the settings key "${pointer}"; declare it under settings in permissions.json.`,
                { file },
              );
            } else {
              usedSettings.add(declared);
            }
          }
        }
      }
    }

    // Skills may carry scripts; they run when the agent calls them, so they are executable items too.
    const intent = intentOf(manifest, part);
    for (const skill of intent.skills ?? []) {
      const dir = skill.endsWith('/') ? skill : `${skill}/`;
      for (const [path, file] of ctx.source) {
        if (!path.startsWith(dir)) continue;
        const kind = executableFileKind(path, file.bytes, file.executable);
        if (kind !== undefined) requireFileDeclared(path, kind, path);
      }
    }

    for (const hook of intent.hooks ?? []) {
      const declared = permissions.hooks?.some(
        (h) => h.event === hook.event && h.script === hook.script,
      );
      if (declared !== true) {
        issues.error(
          'undeclared-executable',
          `the ${part} part's ${hook.event} hook runs ${hook.script}; declare it under hooks in permissions.json with why.`,
          M,
        );
      }
    }
    for (const rule of intent.permissions?.allow ?? []) {
      if (rule.includes('*')) {
        issues.error(
          'wildcard-allow',
          `intent.${part}.permissions.allow has "${rule}"; allow only named commands, never wildcards.`,
          M,
        );
      }
      if (permissions.allow?.includes(rule)) {
        usedAllow.add(rule);
      } else {
        issues.error(
          'undeclared-executable',
          `intent.${part}.permissions.allow has "${rule}"; declare it under allow in permissions.json.`,
          M,
        );
      }
    }

    const dependencies = manifest.dependencies?.[part] ?? {};
    for (const ecosystem of ECOSYSTEMS) {
      const groups = dependencies[ecosystem] ?? {};
      for (const map of [groups.prod ?? {}, groups.dev ?? {}]) {
        for (const [dependency, version] of Object.entries(map)) {
          if (!dependencyDeclared(ecosystem, dependency, version)) {
            issues.error(
              'undeclared-executable',
              `the ${part} part adds ${dependency}@${version}; declare "${dependency}@${version}" under dependencies.${ecosystem} in permissions.json.`,
              M,
            );
          }
        }
      }
    }
  }

  for (const script of manifest.scripts ?? []) {
    const declared = permissions.scripts?.find((s) => s.id === script.id);
    if (declared === undefined) {
      issues.error(
        'undeclared-executable',
        `script "${script.id}" is not declared under scripts in permissions.json.`,
        M,
      );
    } else if (
      JSON.stringify(declared.command) !== JSON.stringify(script.command) ||
      declared.when !== script.when
    ) {
      issues.error(
        'permissions-mismatch',
        `script "${script.id}" differs from its declaration in permissions.json (command or when).`,
        M,
      );
    }
    if (isShell(script.command)) {
      issues.error(
        'shell-command',
        `script "${script.id}" runs a shell; give the program and its arguments as an argv.`,
        M,
      );
    }
    const unpinned = unpinnedReason(script.command, false);
    if (unpinned !== undefined) {
      issues.error('unpinned-command', `script "${script.id}" ${unpinned}.`, M);
    }
  }
  const scriptIds = new Set((manifest.scripts ?? []).map((s) => s.id));
  for (const declared of permissions.scripts ?? []) {
    if (!scriptIds.has(declared.id)) {
      issues.warn(
        'unused-declaration',
        `declares script "${declared.id}", which harness.json does not have.`,
        P,
      );
    }
  }

  const create = manifest.create;
  if (create !== undefined) {
    const declared = permissions.create;
    if (declared === undefined) {
      issues.error('undeclared-executable', 'create is not declared in permissions.json.', M);
    } else if (
      JSON.stringify(declared.command) !== JSON.stringify(create.command) ||
      declared.network !== create.network
    ) {
      issues.error(
        'permissions-mismatch',
        'create differs from its declaration in permissions.json (command or network).',
        M,
      );
    }
    if (isShell(create.command)) {
      issues.error(
        'shell-command',
        'create runs a shell; give the program and its arguments as an argv.',
        M,
      );
    }
    const unpinned = unpinnedReason(create.command, create.network);
    if (unpinned !== undefined) {
      issues.error(
        'unpinned-create',
        `create ${unpinned}; starters must be pinned to an exact version.`,
        M,
      );
    }
  } else if (permissions.create !== undefined) {
    issues.warn('unused-declaration', 'declares create, but harness.json has none.', P);
  }

  const unused = (
    what: string,
    items: readonly string[] | undefined,
    used: ReadonlySet<string>,
  ): void => {
    for (const item of items ?? []) {
      if (!used.has(item))
        issues.warn(
          'unused-declaration',
          `declares ${what} "${item}", which the harness does not write.`,
          P,
        );
    }
  };
  unused(
    'CI workflow',
    permissions.ci?.map((c) => c.file),
    usedCi,
  );
  unused(
    'file',
    permissions.files?.map((f) => f.path),
    usedFiles,
  );
  unused('package script', permissions.packageScripts, usedPackageScripts);
  unused('settings key', permissions.settings, usedSettings);
  unused('allowed command', permissions.allow, usedAllow);
  for (const [ecosystem, specs] of Object.entries(permissions.dependencies ?? {})) {
    for (const spec of specs ?? []) {
      if (!usedDependencies.has(`${ecosystem}:${spec}`)) {
        issues.warn(
          'unused-declaration',
          `declares the dependency "${spec}", which the harness does not add.`,
          P,
        );
      }
    }
  }
  for (const hook of permissions.hooks ?? []) {
    const used = partsInScope(manifest).some((part) =>
      (intentOf(manifest, part).hooks ?? []).some(
        (h) => h.event === hook.event && h.script === hook.script,
      ),
    );
    if (!used)
      issues.warn(
        'unused-declaration',
        `declares the ${hook.event} hook ${hook.script}, which no intent uses.`,
        P,
      );
  }
  for (const declaration of permissions.ci ?? []) {
    for (const action of declaration.actions) {
      if (action.startsWith('./')) continue;
      const at = action.lastIndexOf('@');
      if (!/^[0-9a-f]{40}$/.test(action.slice(at + 1)) && !/@sha256:[0-9a-f]{64}$/.test(action)) {
        issues.error(
          'unpinned-action',
          `declares the action "${action}", which is not pinned by a full commit SHA.`,
          P,
        );
      }
    }
  }
}
