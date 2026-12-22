/** Object keys from the root to a value; `keys` pointers never step through an array. */
export type Path = string[];

/**
 * A format-preserving editor: text in, text out. The text has no byte order mark (the caller strips
 * and restores it), and every function may throw a plain Error the caller turns into a message.
 */
export interface Editor {
  parse(text: string): unknown;
  /** The text of a new, empty document. */
  empty(eol: string): string;
  set(text: string, path: Path, value: unknown): string;
  remove(text: string, path: Path): string;
  append(text: string, path: Path, value: unknown): string;
  removeAt(text: string, path: Path, index: number): string;
}
