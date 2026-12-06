import type {
  CodeDebugSessionSnapshot,
  CodeDiagnostic,
  EnvironmentId,
  ProjectWriteFileResult,
} from "@t3tools/contracts";
import {
  type AtomCommandResult,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  isWorkspaceAudioPreviewPath,
  isWorkspaceImagePreviewPath,
  isWorkspaceModelPreviewPath,
  isWorkspacePdfPreviewPath,
  isWorkspaceVideoPreviewPath,
} from "@t3tools/shared/filePreview";
import type { Diagnostic } from "@codemirror/lint";

import type { FileSaveFailureClassification } from "~/components/files/fileSaveCoordinator";

import type { CodeBreakpoint } from "../codeIdeStore";

export interface CodeDiagnosticItem {
  readonly filePath: string;
  readonly line: number;
  readonly column: number;
  readonly endLine: number;
  readonly endColumn: number;
  readonly severity: "error" | "warning" | "info";
  readonly message: string;
  readonly source?: string | undefined;
}

export interface CodeSurfaceSaveControlHandle {
  readonly pauseAutoSave: () => void;
  readonly resumeAutoSave: () => void;
  readonly discard: () => void;
}

export const CODE_SAVE_DEBOUNCE_MS = 500;
export const EMPTY_BREAKPOINTS: ReadonlyArray<CodeBreakpoint> = [];
export const EMPTY_DIAGNOSTICS: ReadonlyArray<Diagnostic> = [];
export const EMPTY_DIAGNOSTIC_ITEMS: ReadonlyArray<CodeDiagnosticItem> = [];
export const EMPTY_RECENT_FOLDERS: ReadonlyArray<string> = [];

export function basename(pathValue: string): string {
  const slash = pathValue.lastIndexOf("/");
  return slash >= 0 ? pathValue.slice(slash + 1) : pathValue;
}

export function fileMtimeKey(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string,
): string {
  return `${environmentId}:${cwd}:${relativePath}`;
}

export function lineColumnToDocOffset(
  normalizedContents: string,
  line: number,
  column: number,
): number {
  const lines = normalizedContents.split("\n");
  const clampedLine = Math.max(1, Math.min(line, lines.length));
  let offset = 0;
  for (let i = 0; i < clampedLine - 1; i += 1) {
    offset += (lines[i]?.length ?? 0) + 1;
  }
  const lineText = lines[clampedLine - 1] ?? "";
  return offset + Math.max(0, Math.min(column - 1, lineText.length));
}

export function toCodeMirrorDiagnostics(
  contents: string,
  diagnostics: ReadonlyArray<CodeDiagnostic>,
): ReadonlyArray<Diagnostic> {
  if (diagnostics.length === 0) return EMPTY_DIAGNOSTICS;
  // CodeMirror normalizes CRLF to LF in its internal document representation.
  const normalized = contents.includes("\r") ? contents.replace(/\r\n?/g, "\n") : contents;
  const maxLen = normalized.length;
  return diagnostics.map((diag) => {
    const from = Math.min(maxLen, lineColumnToDocOffset(normalized, diag.line, diag.column));
    const rawTo = Math.min(maxLen, lineColumnToDocOffset(normalized, diag.endLine, diag.endColumn));
    const to = Math.max(from, rawTo === from ? Math.min(maxLen, from + 1) : rawTo);
    return {
      from,
      to,
      severity: diag.severity,
      message: diag.message,
      ...(diag.source ? { source: diag.source } : {}),
    };
  });
}

export function isDebugSnapshotUnchanged(
  prev: CodeDebugSessionSnapshot | null,
  next: CodeDebugSessionSnapshot,
): boolean {
  if (!prev || prev.sessionId !== next.sessionId) return false;
  if (
    prev.status !== next.status ||
    prev.stopReason !== next.stopReason ||
    prev.errorMessage !== next.errorMessage ||
    prev.callFrames.length !== next.callFrames.length ||
    prev.scopes.length !== next.scopes.length ||
    prev.consoleEntries.length !== next.consoleEntries.length
  ) {
    return false;
  }
  const prevTop = prev.callFrames[0];
  const nextTop = next.callFrames[0];
  if (
    prevTop?.id !== nextTop?.id ||
    prevTop?.line !== nextTop?.line ||
    prevTop?.relativePath !== nextTop?.relativePath
  ) {
    return false;
  }
  const prevLastLog = prev.consoleEntries.at(-1)?.id;
  const nextLastLog = next.consoleEntries.at(-1)?.id;
  if (prevLastLog !== nextLastLog) return false;
  for (let i = 0; i < prev.scopes.length; i += 1) {
    if (prev.scopes[i]?.variables.length !== next.scopes[i]?.variables.length) return false;
  }
  return true;
}

export function classifyWriteFileFailure(
  result: Extract<AtomCommandResult<ProjectWriteFileResult, unknown>, { _tag: "Failure" }>,
): FileSaveFailureClassification {
  const cause: unknown = squashAtomCommandFailure(result);
  if (typeof cause === "object" && cause !== null && "failure" in cause) {
    const failure = (cause as { failure?: unknown }).failure;
    if (failure === "file_conflict") {
      const diskMtimeMs =
        "diskMtimeMs" in cause &&
        typeof (cause as { diskMtimeMs?: unknown }).diskMtimeMs === "number"
          ? (cause as { diskMtimeMs: number }).diskMtimeMs
          : undefined;
      return {
        kind: "conflict",
        ...(diskMtimeMs !== undefined ? { diskMtimeMs } : {}),
        message: "This file changed on disk since you opened it.",
      };
    }
  }
  return {
    kind: "error",
    message: cause instanceof Error ? cause.message : "Failed to save file.",
  };
}

export function isBinaryPreviewPath(relativePath: string): boolean {
  return (
    isWorkspaceImagePreviewPath(relativePath) ||
    isWorkspaceVideoPreviewPath(relativePath) ||
    isWorkspaceAudioPreviewPath(relativePath) ||
    isWorkspacePdfPreviewPath(relativePath) ||
    isWorkspaceModelPreviewPath(relativePath)
  );
}
