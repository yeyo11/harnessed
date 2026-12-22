export * from './consent/index.js';
export {
  DETECTED_FACT_NAMES,
  DETECTED_FACTS,
  type DependencyHit,
  type DetectableHarness,
  type DetectResult,
  detectedFacts,
  detectStacks,
  type Evidence,
  type ExistingPath,
  evaluateDetectors,
  type FactDefinition,
  findDependency,
  findFiles,
  type Recommendation,
  type TargetDetection,
} from './detect/index.js';
export * from './exec/index.js';
export {
  EXECUTABLE_SETTINGS_POINTERS,
  type ExecutableFileKind,
  executableFileKind,
  FORBIDDEN_SETTINGS_POINTERS,
  isForbiddenPath,
  isToolSettingsFile,
  isWorkflowPath,
  LIFECYCLE_SCRIPTS,
} from './format/executables.js';
export { readHarnessDir } from './format/load.js';
export {
  type CommentStyle,
  type CommentSyntax,
  commentSyntaxFor,
  type StructuredFormat,
  sectionMarkers,
  structuredFormatFor,
} from './format/markers.js';
export {
  BUILT_INS,
  PACKAGE_BUILT_INS,
  type PlaceholderToken,
  scanPlaceholders,
} from './format/placeholders.js';
export {
  checkIndexSchema,
  checkManifestSchema,
  checkPermissionsSchema,
  type SchemaName,
  type SchemaProblem,
  type SchemaResult,
  schemaUrl,
} from './format/schemas.js';
export type * from './format/types.js';
export * from './lock/index.js';
export * from './merge/index.js';
export * from './modes/index.js';
export {
  createEnv,
  type EnvInput,
  evaluatePredicate,
  fillTemplate,
  hiddenTextIssues,
  type ParamValue,
  PM_COMMANDS,
  PredicateError,
  RENDERER_VERSION,
  type RenderEnv,
  type RenderedBlob,
  type RenderedFile,
  type RenderedIntent,
  type RenderedPart,
  type RenderIssue,
  type RenderIssueCode,
  type RenderTarget,
  type ResolvedParams,
  renderPart,
  resolveParams,
  sha256Of,
} from './render/index.js';
export {
  describeHiddenChar,
  findHiddenText,
  type HiddenChar,
  type HiddenKind,
} from './validate/hidden-text.js';
export {
  type IndexValidationResult,
  SUPPORTED_SCHEMA,
  type ValidationResult,
  validateHarness,
  validateHarnessDir,
  validateIndex,
} from './validate/index.js';
export { INSTRUCTION_BUDGET } from './validate/instructions.js';
export { formatIssue, type Issue, type IssueCode } from './validate/issues.js';
export {
  cleanPath,
  type DependencyRef,
  type DirEntry,
  detectWorkspace,
  type EntryKind,
  expandGlob,
  fsReader,
  matchGlob,
  memoryReader,
  pathToRoot,
  type RepoReader,
  type Workspace,
  type WorkspaceDefinition,
  type WorkspaceKind,
  type WorkspaceMember,
  type WorkspaceTarget,
} from './workspace/index.js';
