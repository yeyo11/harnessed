import type { Adapter } from './types.js';

/**
 * The adapters the CLI runs, in order. The adapters task (E6) registers `agents-md` and
 * `claude-code` here; until then the intent of a harness writes nothing, and `files/` still does.
 */
export const DEFAULT_ADAPTERS: readonly Adapter[] = [];
