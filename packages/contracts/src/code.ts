import * as Schema from "effect/Schema";
import { NonNegativeInt, PortSchema, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

export class CodeIdeError extends Schema.TaggedErrorClass<CodeIdeError>()("CodeIdeError", {
  operation: Schema.String,
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Code IDE ${this.operation} failed: ${this.detail}`;
  }
}

// ---------------------------------------------------------------------------
// Git Author Blame, Gutter Diff Markers & File Revision History
// Note: authorEmail is deliberately omitted from all payloads so raw email
// addresses are never transmitted to or displayed in the UI.
// ---------------------------------------------------------------------------

export const CodeGitBlameInput = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  relativePath: TrimmedNonEmptyString,
});
export type CodeGitBlameInput = typeof CodeGitBlameInput.Type;

export const CodeGitBlameLine = Schema.Struct({
  line: PositiveInt,
  hash: TrimmedNonEmptyString,
  shortHash: TrimmedNonEmptyString,
  authorName: Schema.String,
  authoredAtIso: Schema.String,
  summary: Schema.String,
  isUncommitted: Schema.Boolean,
});
export type CodeGitBlameLine = typeof CodeGitBlameLine.Type;

export const CodeGitBlameResult = Schema.Struct({
  isRepo: Schema.Boolean,
  lines: Schema.Array(CodeGitBlameLine),
  truncated: Schema.Boolean,
});
export type CodeGitBlameResult = typeof CodeGitBlameResult.Type;

export const CodeGitFileHistoryInput = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  relativePath: Schema.optional(TrimmedNonEmptyString),
  limit: Schema.optional(PositiveInt),
});
export type CodeGitFileHistoryInput = typeof CodeGitFileHistoryInput.Type;

export const CodeGitCommitEntry = Schema.Struct({
  hash: TrimmedNonEmptyString,
  shortHash: TrimmedNonEmptyString,
  authorName: Schema.String,
  authoredAtIso: Schema.String,
  subject: Schema.String,
  body: Schema.String,
  parents: Schema.Array(TrimmedNonEmptyString),
  additions: NonNegativeInt,
  deletions: NonNegativeInt,
});
export type CodeGitCommitEntry = typeof CodeGitCommitEntry.Type;

export const CodeGitFileHistoryResult = Schema.Struct({
  isRepo: Schema.Boolean,
  commits: Schema.Array(CodeGitCommitEntry),
});
export type CodeGitFileHistoryResult = typeof CodeGitFileHistoryResult.Type;

export const CodeGitRevisionDiffInput = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  relativePath: TrimmedNonEmptyString,
  commitHash: TrimmedNonEmptyString,
  compareWithWorkingTree: Schema.optional(Schema.Boolean),
});
export type CodeGitRevisionDiffInput = typeof CodeGitRevisionDiffInput.Type;

export const CodeGitRevisionDiffResult = Schema.Struct({
  commitHash: TrimmedNonEmptyString,
  shortHash: TrimmedNonEmptyString,
  authorName: Schema.String,
  authoredAtIso: Schema.String,
  subject: Schema.String,
  unifiedDiff: Schema.String,
  fileAtRevision: Schema.NullOr(Schema.String),
  truncated: Schema.Boolean,
});
export type CodeGitRevisionDiffResult = typeof CodeGitRevisionDiffResult.Type;

export const CodeGitWorkingDiffMarkersInput = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  relativePath: TrimmedNonEmptyString,
});
export type CodeGitWorkingDiffMarkersInput = typeof CodeGitWorkingDiffMarkersInput.Type;

export const CodeGitDiffMarkerKind = Schema.Literals(["added", "modified", "deleted"]);
export type CodeGitDiffMarkerKind = typeof CodeGitDiffMarkerKind.Type;

export const CodeGitDiffMarker = Schema.Struct({
  line: PositiveInt,
  kind: CodeGitDiffMarkerKind,
});
export type CodeGitDiffMarker = typeof CodeGitDiffMarker.Type;

export const CodeGitWorkingDiffMarkersResult = Schema.Struct({
  markers: Schema.Array(CodeGitDiffMarker),
});
export type CodeGitWorkingDiffMarkersResult = typeof CodeGitWorkingDiffMarkersResult.Type;

// ---------------------------------------------------------------------------
// Language Intelligence (Built-in TypeScript Service + Host LSP Bridge)
// ---------------------------------------------------------------------------

export const CodeLspStatusInput = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  languageId: Schema.optional(TrimmedNonEmptyString),
});
export type CodeLspStatusInput = typeof CodeLspStatusInput.Type;

export const CodeLspEngineInfo = Schema.Struct({
  languageId: TrimmedNonEmptyString,
  serverName: TrimmedNonEmptyString,
  available: Schema.Boolean,
  running: Schema.Boolean,
  installHint: Schema.optional(Schema.String),
});
export type CodeLspEngineInfo = typeof CodeLspEngineInfo.Type;

export const CodeLspStatusResult = Schema.Struct({
  activeEngine: Schema.String,
  engines: Schema.Array(CodeLspEngineInfo),
});
export type CodeLspStatusResult = typeof CodeLspStatusResult.Type;

export const CodeDiagnosticSeverity = Schema.Literals(["error", "warning", "info"]);
export type CodeDiagnosticSeverity = typeof CodeDiagnosticSeverity.Type;

export const CodeDiagnostic = Schema.Struct({
  line: PositiveInt,
  column: PositiveInt,
  endLine: PositiveInt,
  endColumn: PositiveInt,
  severity: CodeDiagnosticSeverity,
  message: Schema.String,
  source: Schema.optional(Schema.String),
});
export type CodeDiagnostic = typeof CodeDiagnostic.Type;

export const CODE_LSP_MAX_DOCUMENT_CHARS = 2 * 1024 * 1024;
const BoundedCodeDocumentContents = Schema.String.check(
  Schema.isMaxLength(CODE_LSP_MAX_DOCUMENT_CHARS),
);

export const CodeLspSyncDocumentInput = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  relativePath: TrimmedNonEmptyString,
  languageId: TrimmedNonEmptyString,
  contents: BoundedCodeDocumentContents,
  version: NonNegativeInt,
});
export type CodeLspSyncDocumentInput = typeof CodeLspSyncDocumentInput.Type;

export const CodeLspDiagnosticsResult = Schema.Struct({
  engine: Schema.String,
  diagnostics: Schema.Array(CodeDiagnostic),
});
export type CodeLspDiagnosticsResult = typeof CodeLspDiagnosticsResult.Type;

export const CodeLspPositionInput = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  relativePath: TrimmedNonEmptyString,
  languageId: TrimmedNonEmptyString,
  contents: BoundedCodeDocumentContents,
  line: PositiveInt,
  column: PositiveInt,
});
export type CodeLspPositionInput = typeof CodeLspPositionInput.Type;

export const CodeLspCompletionItem = Schema.Struct({
  label: Schema.String,
  kind: Schema.String,
  detail: Schema.optional(Schema.String),
  documentation: Schema.optional(Schema.String),
  insertText: Schema.optional(Schema.String),
});
export type CodeLspCompletionItem = typeof CodeLspCompletionItem.Type;

export const CodeLspCompletionsResult = Schema.Struct({
  engine: Schema.String,
  items: Schema.Array(CodeLspCompletionItem),
});
export type CodeLspCompletionsResult = typeof CodeLspCompletionsResult.Type;

export const CodeLspHoverResult = Schema.Struct({
  engine: Schema.String,
  contents: Schema.NullOr(Schema.String),
});
export type CodeLspHoverResult = typeof CodeLspHoverResult.Type;

export const CodeLspLocation = Schema.Struct({
  relativePath: TrimmedNonEmptyString,
  line: PositiveInt,
  column: PositiveInt,
});
export type CodeLspLocation = typeof CodeLspLocation.Type;

export const CodeLspDefinitionResult = Schema.Struct({
  engine: Schema.String,
  locations: Schema.Array(CodeLspLocation),
});
export type CodeLspDefinitionResult = typeof CodeLspDefinitionResult.Type;

// ---------------------------------------------------------------------------
// Integrated Debugging (Node/V8 CDP + Python bdb Stdlib)
// ---------------------------------------------------------------------------

export const CodeDebugRuntimeKind = Schema.Literals(["node", "python"]);
export type CodeDebugRuntimeKind = typeof CodeDebugRuntimeKind.Type;

export const CodeDebugBreakpointSpec = Schema.Struct({
  relativePath: TrimmedNonEmptyString,
  line: PositiveInt,
  condition: Schema.optional(Schema.String),
});
export type CodeDebugBreakpointSpec = typeof CodeDebugBreakpointSpec.Type;

export const CodeDebugLaunchConfig = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  runtime: CodeDebugRuntimeKind,
  program: TrimmedNonEmptyString,
  args: Schema.Array(Schema.String),
  source: Schema.Literals(["active-file", "package-json", "launch-json"]),
});
export type CodeDebugLaunchConfig = typeof CodeDebugLaunchConfig.Type;

export const CodeDebugDetectConfigsInput = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  activeFilePath: Schema.optional(TrimmedNonEmptyString),
});
export type CodeDebugDetectConfigsInput = typeof CodeDebugDetectConfigsInput.Type;

export const CodeDebugDetectConfigsResult = Schema.Struct({
  configs: Schema.Array(CodeDebugLaunchConfig),
  runtimes: Schema.Struct({
    node: Schema.Boolean,
    python: Schema.Boolean,
  }),
});
export type CodeDebugDetectConfigsResult = typeof CodeDebugDetectConfigsResult.Type;

export const CodeDebugStartInput = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  runtime: CodeDebugRuntimeKind,
  program: Schema.optional(TrimmedNonEmptyString),
  args: Schema.optional(Schema.Array(Schema.String)),
  attachPort: Schema.optional(PortSchema),
  breakpoints: Schema.Array(CodeDebugBreakpointSpec),
});
export type CodeDebugStartInput = typeof CodeDebugStartInput.Type;

export const CodeDebugActionKind = Schema.Literals([
  "continue",
  "pause",
  "stepOver",
  "stepInto",
  "stepOut",
  "stop",
]);
export type CodeDebugActionKind = typeof CodeDebugActionKind.Type;

export const CodeDebugControlInput = Schema.Struct({
  sessionId: TrimmedNonEmptyString,
  action: CodeDebugActionKind,
});
export type CodeDebugControlInput = typeof CodeDebugControlInput.Type;

export const CodeDebugSetBreakpointsInput = Schema.Struct({
  sessionId: TrimmedNonEmptyString,
  breakpoints: Schema.Array(CodeDebugBreakpointSpec),
});
export type CodeDebugSetBreakpointsInput = typeof CodeDebugSetBreakpointsInput.Type;

export const CodeDebugEvaluateInput = Schema.Struct({
  sessionId: TrimmedNonEmptyString,
  expression: TrimmedNonEmptyString,
  callFrameId: Schema.optional(TrimmedNonEmptyString),
});
export type CodeDebugEvaluateInput = typeof CodeDebugEvaluateInput.Type;

export const CodeDebugEvaluateResult = Schema.Struct({
  result: Schema.String,
  type: Schema.optional(Schema.String),
  isError: Schema.Boolean,
});
export type CodeDebugEvaluateResult = typeof CodeDebugEvaluateResult.Type;

export const CodeDebugGetStateInput = Schema.Struct({
  sessionId: TrimmedNonEmptyString,
});
export type CodeDebugGetStateInput = typeof CodeDebugGetStateInput.Type;

export const CodeDebugCallFrame = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: Schema.String,
  relativePath: Schema.NullOr(Schema.String),
  line: PositiveInt,
  column: PositiveInt,
});
export type CodeDebugCallFrame = typeof CodeDebugCallFrame.Type;

export const CodeDebugVariable = Schema.Struct({
  name: Schema.String,
  value: Schema.String,
  type: Schema.optional(Schema.String),
});
export type CodeDebugVariable = typeof CodeDebugVariable.Type;

export const CodeDebugScope = Schema.Struct({
  name: Schema.String,
  variables: Schema.Array(CodeDebugVariable),
});
export type CodeDebugScope = typeof CodeDebugScope.Type;

export const CodeDebugConsoleEntry = Schema.Struct({
  id: NonNegativeInt,
  stream: Schema.Literals(["stdout", "stderr", "system", "eval"]),
  text: Schema.String,
  timestampIso: Schema.String,
});
export type CodeDebugConsoleEntry = typeof CodeDebugConsoleEntry.Type;

export const CodeDebugSessionStatus = Schema.Literals([
  "starting",
  "running",
  "paused",
  "stopped",
  "error",
]);
export type CodeDebugSessionStatus = typeof CodeDebugSessionStatus.Type;

export const CodeDebugSessionSnapshot = Schema.Struct({
  sessionId: TrimmedNonEmptyString,
  runtime: CodeDebugRuntimeKind,
  program: Schema.String,
  status: CodeDebugSessionStatus,
  stopReason: Schema.optional(Schema.String),
  callFrames: Schema.Array(CodeDebugCallFrame),
  scopes: Schema.Array(CodeDebugScope),
  consoleEntries: Schema.Array(CodeDebugConsoleEntry),
  errorMessage: Schema.optional(Schema.String),
});
export type CodeDebugSessionSnapshot = typeof CodeDebugSessionSnapshot.Type;
