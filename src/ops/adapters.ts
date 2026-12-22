/**
 * The adapters the CLI runs, in order: E6's `agents-md` and `claude-code` at the versions this
 * engine ships, seen through the operations' {@link Adapter} seam. An adapter's issues (a forbidden
 * key, a widening front matter, an unsafe allow rule) refuse the application, so nothing an adapter
 * refuses can reach the plan.
 */

import { ADAPTER_IDS, adapterFor, CURRENT_ADAPTERS } from '../adapters/index.js';
import type { Adapter as ToolAdapter } from '../adapters/types.js';
import { type Adapter, type AdapterOutput, OperationError } from './types.js';

/** One of E6's adapters as the operations call it. */
export function operationAdapter(adapter: ToolAdapter): Adapter {
  return {
    id: adapter.id,
    version: adapter.version,
    render(intent, ctx) {
      const result = adapter.render(intent, {
        harness: ctx.harness,
        part: ctx.part,
        target: ctx.target,
      });
      if (result.issues.length > 0) {
        const lines = result.issues.map((issue) => `  ${issue.message}`);
        throw new OperationError(
          `${ctx.harness} cannot be written by the ${adapter.id} adapter:\n${lines.join('\n')}`,
        );
      }
      const out: AdapterOutput = {
        files: [],
        keys: [],
        warnings: result.warnings.map((w) => ({ item: w.item, reason: w.reason })),
      };
      for (const { claim } of result.writes) {
        if (claim.mode === 'owned') {
          out.files.push({
            path: claim.path,
            mode: 'owned',
            content: claim.content,
            executable: claim.executable,
          });
        } else if (claim.mode === 'section') {
          const prefix = `${ctx.harness}#`;
          if (!claim.id.startsWith(prefix)) {
            throw new OperationError(
              `The ${adapter.id} adapter named a section "${claim.id}" outside ${ctx.harness}.`,
            );
          }
          out.files.push({
            path: claim.file,
            mode: 'section',
            content: claim.content,
            section: claim.id.slice(prefix.length),
          });
        } else {
          out.keys.push({ file: claim.file, pointer: claim.pointer, value: claim.value });
        }
      }
      return out;
    },
  };
}

/** `agents-md` first: `claude-code` imports the file it writes. */
export const DEFAULT_ADAPTERS: readonly Adapter[] = ADAPTER_IDS.map((id) => {
  const adapter = adapterFor(id, CURRENT_ADAPTERS[id]);
  if (adapter === undefined) throw new Error(`The engine ships no ${id} adapter.`);
  return operationAdapter(adapter);
});
