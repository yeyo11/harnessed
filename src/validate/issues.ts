export type IssueCode =
  /** harness.json or permissions.json is missing or is not JSON. */
  | 'unreadable'
  /** The manifest asks for a format version this engine does not know. */
  | 'unsupported-schema'
  /** A document does not match its JSON Schema. */
  | 'schema'
  | 'symlink'
  /** A path escapes its root, uses a reserved directory, or is not a plain relative path. */
  | 'unsafe-path'
  /** A file that must be UTF-8 text is not. */
  | 'not-text'
  | 'undeclared-file'
  | 'missing-file'
  | 'duplicate-path'
  /** Something is declared for a part the harness's scope leaves out. */
  | 'part-out-of-scope'
  | 'unknown-placeholder'
  | 'malformed-placeholder'
  /** A `package.*` built-in in the root part, which serves every package at once. */
  | 'placeholder-unavailable'
  | 'section-in-json'
  | 'section-unknown-format'
  | 'keys-unknown-format'
  | 'keys-missing-value'
  | 'hidden-text'
  | 'undeclared-executable'
  /** A declared item differs from what the manifest says (command, event, network…). */
  | 'permissions-mismatch'
  | 'ci-permissions'
  | 'ci-in-package-part'
  | 'unpinned-action'
  | 'unpinned-create'
  | 'unpinned-command'
  | 'shell-command'
  | 'wildcard-allow'
  | 'forbidden-setting'
  | 'instruction-budget'
  | 'instruction-import'
  | 'instruction-fetch-run'
  | 'instruction-install'
  | 'unknown-param'
  | 'reserved-param'
  | 'bad-param'
  /** Library index only. */
  | 'index-namespace'
  | 'index-duplicate'
  /** Warnings. */
  | 'placeholder-in-plain-file'
  | 'unused-declaration';

export interface Issue {
  code: IssueCode;
  /** Plain English, one sentence, naming the file and what to do where it helps. */
  message: string;
  /** Harness-relative path the issue is about. */
  file?: string;
  line?: number;
  column?: number;
}

export interface Location {
  file?: string;
  line?: number;
  column?: number;
}

export class Issues {
  readonly errors: Issue[] = [];
  readonly warnings: Issue[] = [];

  error(code: IssueCode, message: string, at: Location = {}): void {
    this.errors.push({ code, message, ...at });
  }

  warn(code: IssueCode, message: string, at: Location = {}): void {
    this.warnings.push({ code, message, ...at });
  }
}

/** `file:line:column: message`, the form editors and CI logs link. */
export function formatIssue(issue: Issue): string {
  if (issue.file === undefined) return issue.message;
  const line = issue.line === undefined ? '' : `:${issue.line}`;
  const column = issue.line === undefined || issue.column === undefined ? '' : `:${issue.column}`;
  return `${issue.file}${line}${column}: ${issue.message}`;
}
