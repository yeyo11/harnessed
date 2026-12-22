/**
 * The adapters of v1 and how an application runs them (docs/plan.md, section 5). The lock records
 * `adapters` as id to version; re-rendering a base runs the versions it names, so every version an
 * engine release shipped stays here.
 */

import { claimId } from '../modes/claims.js';
import type { RenderedIntent } from '../render/part.js';
import { AGENTS_MD_VERSION, agentsMd } from './agents-md.js';
import { CLAUDE_CODE_VERSION, claudeCode } from './claude-code.js';
import { forbiddenWriteIssues } from './forbidden.js';
import type { Adapter, AdapterContext, AdapterId, AdapterOutput } from './types.js';

export { AGENTS_MD_VERSION, RULE_FRONT_MATTER } from './agents-md.js';
export {
  AGENT_FRONT_MATTER,
  CLAUDE_CODE_VERSION,
  CLAUDE_HOOK_EVENTS,
  COMMAND_FRONT_MATTER,
  FORBIDDEN_FRONT_MATTER,
  ROOT_SETTINGS,
  SKILL_FRONT_MATTER,
  TIER_MODELS,
} from './claude-code.js';
export {
  COMMAND_SETTINGS_POINTERS,
  forbiddenWriteIssues,
  REFUSED_SETTINGS_POINTERS,
} from './forbidden.js';
export { globToRegex, hookCommand } from './hook-command.js';
export { allowProblem, toToolRule } from './permissions.js';
export type {
  Adapter,
  AdapterClaim,
  AdapterContext,
  AdapterId,
  AdapterIssue,
  AdapterIssueCode,
  AdapterOutput,
  AdapterWarning,
  AdapterWrite,
} from './types.js';

/** In the order they run: `agents-md` first, since `claude-code` imports what it writes. */
export const ADAPTER_IDS: readonly AdapterId[] = ['agents-md', 'claude-code'];

/** Every shipped version of every adapter. */
const SHIPPED: readonly Adapter[] = [agentsMd, claudeCode];

/** What a new application uses and records. */
export const CURRENT_ADAPTERS: Readonly<Record<AdapterId, string>> = {
  'agents-md': AGENTS_MD_VERSION,
  'claude-code': CLAUDE_CODE_VERSION,
};

export function adapterFor(id: string, version: string): Adapter | undefined {
  return SHIPPED.find((a) => a.id === id && a.version === version);
}

function writeKey(write: AdapterOutput['writes'][number]): string {
  return `${write.claim.mode === 'owned' ? 'file' : write.claim.mode}:${claimId(write.claim)}`;
}

/**
 * Runs the named adapters (id to version, as the lock records them) over one part's rendered intent.
 * Every issue is collected; a result with any issue must not be written.
 */
export function renderAdapters(
  intent: RenderedIntent,
  ctx: AdapterContext,
  adapters: Readonly<Record<string, string>> = CURRENT_ADAPTERS,
): AdapterOutput {
  const out: AdapterOutput = { writes: [], warnings: [], issues: [] };
  const ids = Object.keys(adapters).sort((a, b) => {
    const rank = (id: string): number => {
      const at = ADAPTER_IDS.indexOf(id as AdapterId);
      return at === -1 ? ADAPTER_IDS.length : at;
    };
    return rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0);
  });
  if (ids.includes('claude-code') && !ids.includes('agents-md')) {
    out.issues.push({
      code: 'missing-adapter',
      adapter: 'claude-code',
      message:
        'The claude-code adapter imports AGENTS.md, which the agents-md adapter writes; agents-md is always on.',
    });
  }
  for (const id of ids) {
    const version = adapters[id] ?? '';
    const adapter = adapterFor(id, version);
    if (adapter === undefined) {
      out.issues.push({
        code: 'unknown-adapter',
        message: `This engine has no adapter "${id}" at version ${version}; a newer engine may be needed.`,
      });
      continue;
    }
    const result = adapter.render(intent, ctx);
    out.writes.push(...result.writes);
    out.warnings.push(...result.warnings);
    out.issues.push(...result.issues);
  }

  const seen = new Map<string, string[]>();
  for (const write of out.writes) {
    const key = writeKey(write);
    const earlier = seen.get(key);
    if (earlier !== undefined) {
      out.issues.push({
        code: 'duplicate-write',
        item: claimId(write.claim),
        message: `${claimId(write.claim)} is written by both ${earlier.join(', ')} and ${write.from.join(', ')}; rename one of them.`,
      });
    } else {
      seen.set(key, write.from);
    }
  }
  // The adapters check `allowed-tools` themselves, naming the intent item; once is enough.
  out.issues.push(
    ...forbiddenWriteIssues(
      out.writes.map((w) => w.claim),
      { allowedTools: false },
    ),
  );
  return out;
}
