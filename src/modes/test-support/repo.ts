import type { ExtendsClaim, KeysClaim, OwnedClaim, SectionClaim, SeedClaim } from '../claims.js';
import type { ApplicationPlan } from '../plan.js';
import type { FileState, Resolution } from '../run.js';

export const bytes = (text: string): Uint8Array => Buffer.from(text, 'utf8');

/** An in-memory repository the plans read from and write into. */
export class Repo {
  readonly files = new Map<string, FileState>();

  constructor(initial: Record<string, string> = {}) {
    for (const [path, text] of Object.entries(initial)) this.put(path, text);
  }

  put(path: string, text: string, executable = false): void {
    this.files.set(path, { content: bytes(text), executable });
  }

  delete(path: string): void {
    this.files.delete(path);
  }

  read = (path: string): FileState | undefined => this.files.get(path);

  text(path: string): string | undefined {
    const state = this.files.get(path);
    return state === undefined ? undefined : Buffer.from(state.content).toString('utf8');
  }

  /** Writes a plan; refuses one that is not ok, as the operations must. */
  write(plan: ApplicationPlan): void {
    if (!plan.ok)
      throw new Error(`plan not ok: ${JSON.stringify(plan.conflicts.map((c) => c.claim))}`);
    for (const change of plan.writes) {
      if (change.after === undefined) this.files.delete(change.path);
      else this.files.set(change.path, change.after);
    }
  }

  snapshot(): Record<string, string> {
    return Object.fromEntries(
      [...this.files.keys()].sort().map((path) => [path, this.text(path) ?? '']),
    );
  }
}

export const owned = (path: string, text: string, executable = false): OwnedClaim => ({
  mode: 'owned',
  path,
  content: bytes(text),
  executable,
});

export const seed = (path: string, text: string): SeedClaim => ({
  mode: 'seed',
  path,
  content: bytes(text),
  executable: false,
});

export const section = (file: string, content: string, id = 'public/demo#rules'): SectionClaim => ({
  mode: 'section',
  file,
  id,
  content,
});

export const key = (file: string, pointer: string, value: unknown): KeysClaim => ({
  mode: 'keys',
  file,
  pointer,
  value,
});

export const extendsClaim = (base: string, stub?: string): ExtendsClaim => {
  const claim: ExtendsClaim = {
    mode: 'extends',
    path: 'tsconfig.json',
    basePath: '.harnessed/public/demo/tsconfig.json',
    content: bytes(base),
    link: './.harnessed/public/demo/tsconfig.json',
  };
  if (stub !== undefined) claim.stub = bytes(stub);
  return claim;
};

export const answers = (entries: Record<string, Resolution>): ReadonlyMap<string, Resolution> =>
  new Map(Object.entries(entries));
