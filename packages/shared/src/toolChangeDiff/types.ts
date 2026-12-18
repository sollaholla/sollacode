import type { ToolLifecycleItemType } from "@t3tools/contracts";

export interface ToolChangeDiffFile {
  readonly path: string;
  readonly patch: string;
  readonly additions: number;
  readonly deletions: number;
  readonly kind: "edit" | "write" | "delete" | "diff";
  readonly truncated?: boolean;
  readonly noChanges?: boolean;
}

export interface ToolChangeDiffSummary {
  readonly files: ReadonlyArray<ToolChangeDiffFile>;
  readonly patch: string;
  readonly additions: number;
  readonly deletions: number;
  readonly noChanges?: boolean;
}

export interface ProjectedToolChangeDiff {
  readonly files: ReadonlyArray<ToolChangeDiffFile>;
  readonly additions: number;
  readonly deletions: number;
  readonly noChanges?: boolean;
}

export interface ExtractToolChangeDiffOptions {
  readonly maxPatchChars?: number;
  readonly maxSyntheticDiffLines?: number;
  readonly maxTotalPatchChars?: number;
  readonly maxFiles?: number;
}

export interface SplitDisplayFilePath {
  readonly fileName: string;
  readonly directory: string | null;
  readonly fullPath: string;
}

export interface ParsedUnifiedDiffLine {
  readonly key: string;
  readonly kind: "hunk" | "add" | "del" | "context" | "meta";
  readonly text: string;
  readonly oldLine: number | null;
  readonly newLine: number | null;
}

export interface InternalExtractLimits {
  readonly maxPatchChars: number;
  readonly maxSyntheticDiffLines: number;
  readonly maxTotalPatchChars: number;
  readonly maxFiles: number;
}

export const DEFAULT_MAX_SYNTHETIC_DIFF_LINES = 600;
export const MAX_FULL_FILE_SPLIT_LINES = 50_000;
export const MAX_LCS_CELLS = 160_000;
export const DEFAULT_MAX_DIFF_CHARS = 64_000;
export const DEFAULT_MAX_TOTAL_PATCH_CHARS = 192_000;
export const MAX_SINGLE_PATCH_LINE_CHARS = 16_000;
export const DEFAULT_MAX_FILES_PER_TOOL_CALL = 20;
export const CONTEXT_LINES = 3;

export const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

/**
 * Compact bounds used when projecting tool-change diffs onto WebSocket
 * snapshots, history pages, and live activity updates so thousands of lines
 * of edits keep exact `+additions -deletions` counts while staying wire-safe.
 */
export const PROJECTED_TOOL_CHANGE_DIFF_OPTIONS: ExtractToolChangeDiffOptions = {
  maxPatchChars: 24_000,
  maxSyntheticDiffLines: 400,
  maxTotalPatchChars: 48_000,
  maxFiles: DEFAULT_MAX_FILES_PER_TOOL_CALL,
};

export const NON_EDIT_ITEM_TYPES = new Set<ToolLifecycleItemType>([
  "command_execution",
  "mcp_tool_call",
  "web_search",
  "collab_agent_tool_call",
  "image_view",
]);

export const VALID_DIFF_FILE_KINDS = new Set<ToolChangeDiffFile["kind"]>([
  "edit",
  "write",
  "delete",
  "diff",
]);

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

export function asNonNegativeInt(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}

export function stripOuterNewlines(text: string): string {
  return text.replace(/^(?:\r?\n)+|(?:\r?\n)+$/g, "");
}
