import { parse as parseYaml } from 'yaml';
import { neutralizePlaceholders } from '../format/placeholders.js';
import type { CiDeclaration, GithubPermissionLevel } from '../format/types.js';
import type { Issues } from './issues.js';

const LEVEL_RANK: Readonly<Record<GithubPermissionLevel, number>> = { none: 0, read: 1, write: 2 };
const SHA = /^[0-9a-f]{40}$/;

/** Why an action reference is not pinned, or `undefined` when it is (or is local). */
export function actionPinProblem(uses: string): string | undefined {
  if (uses.startsWith('./')) return undefined;
  if (uses.startsWith('docker://')) {
    return /@sha256:[0-9a-f]{64}$/.test(uses)
      ? undefined
      : 'is a container image not pinned by digest';
  }
  const at = uses.lastIndexOf('@');
  if (at === -1) return 'has no version';
  return SHA.test(uses.slice(at + 1)) ? undefined : 'is not pinned by a full commit SHA';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Every `uses:` of the workflow: reusable workflows on jobs, and actions on steps. */
function usesOf(workflow: Record<string, unknown>): string[] {
  const found: string[] = [];
  const jobs = workflow.jobs;
  if (!isRecord(jobs)) return found;
  for (const job of Object.values(jobs)) {
    if (!isRecord(job)) continue;
    if (typeof job.uses === 'string') found.push(job.uses);
    if (!Array.isArray(job.steps)) continue;
    for (const step of job.steps) {
      if (isRecord(step) && typeof step.uses === 'string') found.push(step.uses);
    }
  }
  return found;
}

/** Secrets the workflow reads, `GITHUB_TOKEN` aside: its power is what `permissions` grants. */
function secretsOf(text: string): string[] {
  const names = new Set<string>();
  for (const match of text.matchAll(/\bsecrets\s*\.\s*([A-Za-z_][A-Za-z0-9_]*)/g)) {
    if (match[1] !== undefined) names.add(match[1]);
  }
  for (const match of text.matchAll(/\bsecrets\s*\[\s*['"]([^'"]+)['"]\s*\]/g)) {
    if (match[1] !== undefined) names.add(match[1]);
  }
  names.delete('GITHUB_TOKEN');
  return [...names];
}

/**
 * Checks a workflow against its declaration: it must set its token's permissions explicitly, ask for
 * no more than declared, read only declared secrets, and use only declared actions, each pinned by
 * commit SHA (docs/plan.md, section 6.1).
 */
export function checkWorkflow(
  file: string,
  text: string,
  declaration: CiDeclaration,
  issues: Issues,
): void {
  const at = { file };
  let workflow: unknown;
  try {
    workflow = parseYaml(neutralizePlaceholders(text), { logLevel: 'silent' });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    issues.error(
      'unreadable',
      `is not valid YAML, so its permissions cannot be checked: ${reason}`,
      at,
    );
    return;
  }
  if (!isRecord(workflow)) {
    issues.error('unreadable', 'is not a workflow (a YAML mapping).', at);
    return;
  }

  const jobs = isRecord(workflow.jobs) ? workflow.jobs : {};
  const blocks: [string, unknown][] = [];
  if (workflow.permissions !== undefined) blocks.push(['the workflow', workflow.permissions]);
  let everyJobSetsPermissions = Object.keys(jobs).length > 0;
  for (const [name, job] of Object.entries(jobs)) {
    if (isRecord(job) && job.permissions !== undefined) {
      blocks.push([`job "${name}"`, job.permissions]);
    } else {
      everyJobSetsPermissions = false;
    }
    if (isRecord(job) && job.secrets === 'inherit') {
      issues.error(
        'ci-permissions',
        `job "${name}" passes every secret on with "secrets: inherit"; pass the declared ones by name.`,
        at,
      );
    }
  }
  if (workflow.permissions === undefined && !everyJobSetsPermissions) {
    issues.error(
      'ci-permissions',
      'does not set "permissions", so its token gets the repository default, which may be write access; set them explicitly.',
      at,
    );
  }
  for (const [where, block] of blocks) {
    if (typeof block === 'string') {
      issues.error(
        'ci-permissions',
        `${where} asks for "${block}"; list each permission it needs instead.`,
        at,
      );
      continue;
    }
    if (!isRecord(block)) {
      issues.error('ci-permissions', `${where} has "permissions" that are not a mapping.`, at);
      continue;
    }
    for (const [scope, level] of Object.entries(block)) {
      if (level !== 'read' && level !== 'write' && level !== 'none') {
        issues.error(
          'ci-permissions',
          `${where} asks for "${scope}: ${String(level)}", which is not read, write or none.`,
          at,
        );
        continue;
      }
      const allowed = declaration.permissions[scope] ?? 'none';
      if (LEVEL_RANK[level] > LEVEL_RANK[allowed]) {
        issues.error(
          'ci-permissions',
          `${where} asks for "${scope}: ${level}", more than permissions.json declares ("${allowed}").`,
          at,
        );
      }
    }
  }

  for (const expression of text.matchAll(/\$\{\{([\s\S]*?)\}\}/g)) {
    if (/\bsecrets\b(?!\s*[.[])/.test(expression[1] ?? '')) {
      issues.error(
        'ci-permissions',
        'reads the whole secrets context (as in toJSON(secrets)); read declared secrets by name.',
        at,
      );
      break;
    }
  }
  for (const secret of secretsOf(text)) {
    if (!declaration.secrets.includes(secret)) {
      issues.error(
        'ci-permissions',
        `reads the secret "${secret}", which permissions.json does not declare.`,
        at,
      );
    }
  }

  for (const uses of usesOf(workflow)) {
    const problem = actionPinProblem(uses);
    if (problem !== undefined) {
      issues.error('unpinned-action', `uses "${uses}", which ${problem}.`, at);
    } else if (!uses.startsWith('./') && !declaration.actions.includes(uses)) {
      issues.error(
        'undeclared-executable',
        `uses "${uses}", which permissions.json does not declare under ci.actions.`,
        at,
      );
    }
  }
}
