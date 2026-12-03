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

const DEFAULT_MAX_SYNTHETIC_DIFF_LINES = 600;
const MAX_FULL_FILE_SPLIT_LINES = 50_000;
const MAX_LCS_CELLS = 160_000;
const DEFAULT_MAX_DIFF_CHARS = 64_000;
const DEFAULT_MAX_TOTAL_PATCH_CHARS = 192_000;
const MAX_SINGLE_PATCH_LINE_CHARS = 16_000;
const DEFAULT_MAX_FILES_PER_TOOL_CALL = 20;
const CONTEXT_LINES = 3;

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

const NON_EDIT_ITEM_TYPES = new Set<ToolLifecycleItemType>([
  "command_execution",
  "mcp_tool_call",
  "web_search",
  "collab_agent_tool_call",
  "image_view",
]);

const VALID_DIFF_FILE_KINDS = new Set<ToolChangeDiffFile["kind"]>([
  "edit",
  "write",
  "delete",
  "diff",
]);

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function asNonNegativeInt(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}

function stripOuterNewlines(text: string): string {
  return text.replace(/^(?:\r?\n)+|(?:\r?\n)+$/g, "");
}

function sanitizeHeaderPath(rawPath: string): string {
  const cleaned = rawPath
    .replaceAll("\0", "")
    .replace(/[\r\n\t\u2028\u2029]/g, "")
    .replaceAll("\\", "/")
    .replace(/^\.\/+/, "")
    .replace(/^\/+/, "")
    .trim();
  return cleaned.length > 0 ? cleaned : "file";
}

function formatGitHeaderToken(prefix: "a" | "b", headerPath: string): string {
  if (/[\s"]/.test(headerPath)) {
    const escaped = headerPath.replaceAll('"', '\\"');
    return `"${prefix}/${escaped}"`;
  }
  return `${prefix}/${headerPath}`;
}

function unquoteGitPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  return trimmed;
}

/**
 * Splits a display file path (optionally carrying `:line[:col]`) into its
 * prioritized filename and muted parent directory so narrow viewports keep
 * the filename visible first.
 */
export function splitDisplayFilePath(displayPath: string): SplitDisplayFilePath {
  const trimmed = displayPath.trim();
  if (trimmed.length === 0) {
    return { fileName: "", directory: null, fullPath: "" };
  }
  const normalized = trimmed.replaceAll("\\", "/");
  // Keep a trailing `:line` or `:line:col` attached to the filename while
  // stripping trailing directory separators from the path portion.
  const positionMatch = /^(.*?)(:\d+(?::\d+)?)$/.exec(normalized);
  const pathPart = (positionMatch ? positionMatch[1]! : normalized).replace(/\/+$/, "");
  const positionSuffix = positionMatch ? positionMatch[2]! : "";
  if (pathPart.length === 0) {
    return { fileName: trimmed, directory: null, fullPath: trimmed };
  }
  const lastSlash = pathPart.lastIndexOf("/");
  if (lastSlash < 0) {
    return {
      fileName: `${pathPart}${positionSuffix}`,
      directory: null,
      fullPath: trimmed,
    };
  }
  const base = pathPart.slice(lastSlash + 1);
  const dir = lastSlash === 0 ? "/" : pathPart.slice(0, lastSlash);
  if (base.length === 0) {
    return { fileName: trimmed, directory: null, fullPath: trimmed };
  }
  return {
    fileName: `${base}${positionSuffix}`,
    directory: dir,
    fullPath: trimmed,
  };
}

function splitAllLines(text: string): {
  readonly lines: string[];
  readonly totalLines: number;
  readonly omittedLines: number;
  readonly truncated: boolean;
} {
  if (text.length === 0) {
    return { lines: [], totalLines: 0, omittedLines: 0, truncated: false };
  }
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const rawLines = normalized.split("\n");
  if (rawLines.at(-1) === "") {
    rawLines.pop();
  }
  const totalLines = rawLines.length;
  if (totalLines > MAX_FULL_FILE_SPLIT_LINES) {
    return {
      lines: rawLines.slice(0, MAX_FULL_FILE_SPLIT_LINES),
      totalLines,
      omittedLines: totalLines - MAX_FULL_FILE_SPLIT_LINES,
      truncated: true,
    };
  }
  return { lines: rawLines, totalLines, omittedLines: 0, truncated: false };
}

type DiffOp = {
  readonly kind: "keep" | "del" | "add";
  readonly line: string;
};

/**
 * Computes line-level diff ops after stripping common prefix/suffix first so
 * full-file ACP edits past line 600 still produce exact minimal hunks with
 * accurate line offsets, while bounding the rendered middle region and
 * preserving exact total addition/deletion counts for large edits.
 */
function diffBoundedLines(
  oldLines: ReadonlyArray<string>,
  newLines: ReadonlyArray<string>,
  baseLineOffset: number,
  maxSyntheticDiffLines: number,
  omittedOldLines = 0,
  omittedNewLines = 0,
): {
  readonly ops: DiffOp[];
  readonly startLineOffset: number;
  readonly truncated: boolean;
  readonly extraAdditions: number;
  readonly extraDeletions: number;
} {
  let prefix = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
    prefix += 1;
  }

  let suffix = 0;
  // When either side was truncated at MAX_FULL_FILE_SPLIT_LINES, trailing
  // elements are not the real end of the file so skip suffix stripping.
  if (omittedOldLines === 0 && omittedNewLines === 0) {
    while (
      suffix < minLen - prefix &&
      oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
    ) {
      suffix += 1;
    }
  }

  const rawMidOld = oldLines.slice(prefix, oldLines.length - suffix);
  const rawMidNew = newLines.slice(prefix, newLines.length - suffix);
  if (
    rawMidOld.length === 0 &&
    rawMidNew.length === 0 &&
    omittedOldLines === 0 &&
    omittedNewLines === 0
  ) {
    return {
      ops: [],
      startLineOffset: baseLineOffset,
      truncated: false,
      extraAdditions: 0,
      extraDeletions: 0,
    };
  }

  let truncated = omittedOldLines > 0 || omittedNewLines > 0;
  const midOld =
    rawMidOld.length > maxSyntheticDiffLines
      ? ((truncated = true), rawMidOld.slice(0, maxSyntheticDiffLines))
      : rawMidOld;
  const midNew =
    rawMidNew.length > maxSyntheticDiffLines
      ? ((truncated = true), rawMidNew.slice(0, maxSyntheticDiffLines))
      : rawMidNew;
  const extraDeletions = rawMidOld.length - midOld.length + omittedOldLines;
  const extraAdditions = rawMidNew.length - midNew.length + omittedNewLines;

  const leadingContextStart = Math.max(0, prefix - CONTEXT_LINES);
  const trailingContextCount = Math.min(suffix, CONTEXT_LINES);
  const trailingContextStart = oldLines.length - suffix;

  const ops: DiffOp[] = [];
  for (let i = leadingContextStart; i < prefix; i += 1) {
    ops.push({ kind: "keep", line: oldLines[i]! });
  }

  if (midOld.length === 0) {
    for (const line of midNew) ops.push({ kind: "add", line });
  } else if (midNew.length === 0) {
    for (const line of midOld) ops.push({ kind: "del", line });
  } else if (midOld.length * midNew.length <= MAX_LCS_CELLS) {
    const m = midOld.length;
    const n = midNew.length;
    const width = n + 1;
    const dp = new Uint32Array((m + 1) * width);
    for (let i = m - 1; i >= 0; i -= 1) {
      const rowOffset = i * width;
      const nextRowOffset = (i + 1) * width;
      const oldLine = midOld[i]!;
      for (let j = n - 1; j >= 0; j -= 1) {
        if (oldLine === midNew[j]) {
          dp[rowOffset + j] = dp[nextRowOffset + j + 1]! + 1;
        } else {
          const down = dp[nextRowOffset + j]!;
          const right = dp[rowOffset + j + 1]!;
          dp[rowOffset + j] = down >= right ? down : right;
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midOld[i] === midNew[j]) {
        ops.push({ kind: "keep", line: midOld[i]! });
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * width + j]! >= dp[i * width + (j + 1)]!) {
        ops.push({ kind: "del", line: midOld[i]! });
        i += 1;
      } else {
        ops.push({ kind: "add", line: midNew[j]! });
        j += 1;
      }
    }
    while (i < m) {
      ops.push({ kind: "del", line: midOld[i]! });
      i += 1;
    }
    while (j < n) {
      ops.push({ kind: "add", line: midNew[j]! });
      j += 1;
    }
  } else {
    for (const line of midOld) ops.push({ kind: "del", line });
    for (const line of midNew) ops.push({ kind: "add", line });
  }

  for (let i = trailingContextStart; i < trailingContextStart + trailingContextCount; i += 1) {
    ops.push({ kind: "keep", line: oldLines[i]! });
  }

  return {
    ops,
    startLineOffset: baseLineOffset + leadingContextStart,
    truncated,
    extraAdditions,
    extraDeletions,
  };
}

function buildHunksFromOps(
  ops: ReadonlyArray<DiffOp>,
  startLineOffset = 1,
): { readonly hunks: string[]; readonly additions: number; readonly deletions: number } {
  const changeIndices: number[] = [];
  for (let i = 0; i < ops.length; i += 1) {
    if (ops[i]!.kind !== "keep") changeIndices.push(i);
  }
  if (changeIndices.length === 0) {
    return { hunks: [], additions: 0, deletions: 0 };
  }

  const oldLineAt = new Int32Array(ops.length + 1);
  const newLineAt = new Int32Array(ops.length + 1);
  let oldCursor = startLineOffset;
  let newCursor = startLineOffset;
  for (let i = 0; i < ops.length; i += 1) {
    oldLineAt[i] = oldCursor;
    newLineAt[i] = newCursor;
    const op = ops[i]!;
    if (op.kind !== "add") oldCursor += 1;
    if (op.kind !== "del") newCursor += 1;
  }
  oldLineAt[ops.length] = oldCursor;
  newLineAt[ops.length] = newCursor;

  const ranges: Array<{ start: number; end: number }> = [];
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - CONTEXT_LINES);
    const end = Math.min(ops.length, idx + CONTEXT_LINES + 1);
    const prev = ranges.at(-1);
    if (prev && start <= prev.end) {
      prev.end = Math.max(prev.end, end);
    } else {
      ranges.push({ start, end });
    }
  }

  const hunks: string[] = [];
  let additions = 0;
  let deletions = 0;
  for (const range of ranges) {
    let oldCount = 0;
    let newCount = 0;
    const bodyLines: string[] = [];
    for (let i = range.start; i < range.end; i += 1) {
      const op = ops[i]!;
      if (op.kind === "keep") {
        oldCount += 1;
        newCount += 1;
        bodyLines.push(` ${op.line}`);
      } else if (op.kind === "del") {
        oldCount += 1;
        deletions += 1;
        bodyLines.push(`-${op.line}`);
      } else {
        newCount += 1;
        additions += 1;
        bodyLines.push(`+${op.line}`);
      }
    }
    const oldStart =
      oldCount === 0 ? Math.max(0, oldLineAt[range.start]! - 1) : oldLineAt[range.start]!;
    const newStart =
      newCount === 0 ? Math.max(0, newLineAt[range.start]! - 1) : newLineAt[range.start]!;
    hunks.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@\n${bodyLines.join("\n")}`);
  }

  return { hunks, additions, deletions };
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

/**
 * Bounds a single-file unified diff patch cleanly without corrupting the last
 * hunk's `@@ -a,b +c,d @@` counts or producing an empty hunk for a huge single line.
 */
function capSingleFilePatch(
  patch: string,
  maxPatchChars: number,
): {
  readonly patch: string;
  readonly truncated: boolean;
} {
  if (patch.length <= maxPatchChars) return { patch, truncated: false };

  const rawLines = patch.replace(/\r\n/g, "\n").split("\n");
  const headerLines: string[] = [];
  const hunks: Array<{
    oldStart: number;
    newStart: number;
    suffix: string;
    body: string[];
  }> = [];

  let currentHunk: {
    oldStart: number;
    newStart: number;
    suffix: string;
    body: string[];
  } | null = null;

  for (const line of rawLines) {
    const match = HUNK_HEADER_RE.exec(line);
    if (match) {
      currentHunk = {
        oldStart: Number(match[1]),
        newStart: Number(match[3]),
        suffix: match[5] ?? "",
        body: [],
      };
      hunks.push(currentHunk);
      continue;
    }
    if (currentHunk) {
      currentHunk.body.push(line);
    } else {
      headerLines.push(line);
    }
  }

  if (hunks.length === 0) {
    return { patch: patch.slice(0, maxPatchChars), truncated: true };
  }

  const out: string[] = [...headerLines];
  let usedChars = out.join("\n").length;
  let truncated = false;
  let budgetExhausted = false;

  for (const hunk of hunks) {
    const keptBody: string[] = [];
    let oldCount = 0;
    let newCount = 0;
    // Reserve room for the hunk header itself.
    const headerBudget = 40 + hunk.suffix.length;
    if (usedChars + headerBudget >= maxPatchChars && out.length > headerLines.length) {
      truncated = true;
      budgetExhausted = true;
      break;
    }

    for (const rawLine of hunk.body) {
      let line = rawLine;
      if (line.length > MAX_SINGLE_PATCH_LINE_CHARS) {
        line = `${line.slice(0, MAX_SINGLE_PATCH_LINE_CHARS)}…`;
        truncated = true;
      }
      const nextUsed = usedChars + headerBudget + line.length + 1;
      if (nextUsed > maxPatchChars) {
        if (keptBody.length === 0) {
          const remaining = Math.max(64, maxPatchChars - usedChars - headerBudget - 2);
          line = `${line.slice(0, remaining)}…`;
          truncated = true;
          budgetExhausted = true;
        } else {
          truncated = true;
          budgetExhausted = true;
          break;
        }
      }
      keptBody.push(line);
      if (line.startsWith("+")) {
        newCount += 1;
      } else if (line.startsWith("-")) {
        oldCount += 1;
      } else if (!line.startsWith("\\")) {
        oldCount += 1;
        newCount += 1;
      }
      usedChars += line.length + 1;
      if (budgetExhausted) break;
    }

    if (keptBody.length > 0) {
      const hunkHeader = `@@ -${hunk.oldStart},${oldCount} +${hunk.newStart},${newCount} @@${hunk.suffix}`;
      out.push(hunkHeader, ...keptBody);
      usedChars += hunkHeader.length + 1;
    }
    if (budgetExhausted) break;
  }

  return {
    patch: out.join("\n"),
    truncated,
  };
}

/**
 * Counts additions/deletions accurately inside unified diff hunks without
 * misclassifying `--- ` SQL/Lua comments or `+++ ` additions as file headers.
 */
function countPatchLines(patch: string): {
  readonly additions: number;
  readonly deletions: number;
} {
  let additions = 0;
  let deletions = 0;
  let inHunk = false;
  let oldRemaining: number | null = null;
  let newRemaining: number | null = null;

  for (const line of patch.split(/\r?\n/)) {
    const hunkMatch = HUNK_HEADER_RE.exec(line);
    if (hunkMatch) {
      inHunk = true;
      oldRemaining = hunkMatch[2] !== undefined ? Number(hunkMatch[2]) : 1;
      newRemaining = hunkMatch[4] !== undefined ? Number(hunkMatch[4]) : 1;
      continue;
    }

    if (!inHunk) {
      continue;
    }

    if (line.startsWith("\\ No newline")) {
      continue;
    }

    if (oldRemaining !== null && newRemaining !== null && oldRemaining <= 0 && newRemaining <= 0) {
      inHunk = false;
      continue;
    }

    if (
      oldRemaining === null &&
      (line.startsWith("diff --git ") || line.startsWith("--- ") || line.startsWith("+++ "))
    ) {
      inHunk = false;
      continue;
    }

    if (line.startsWith("+")) {
      additions += 1;
      if (newRemaining !== null) newRemaining -= 1;
    } else if (line.startsWith("-")) {
      deletions += 1;
      if (oldRemaining !== null) oldRemaining -= 1;
    } else {
      if (oldRemaining !== null) oldRemaining -= 1;
      if (newRemaining !== null) newRemaining -= 1;
    }

    if (oldRemaining !== null && newRemaining !== null && oldRemaining <= 0 && newRemaining <= 0) {
      inHunk = false;
    }
  }
  return { additions, deletions };
}

/**
 * Parses a unified diff patch into typed hunk/add/del/context lines with
 * accurate old/new line numbers for fast windowed rendering on web and mobile.
 */
export function parseUnifiedDiffLines(patch: string): ReadonlyArray<ParsedUnifiedDiffLine> {
  if (patch.trim().length === 0) return [];
  const lines = patch.replace(/\r\n/g, "\n").split("\n");
  const parsed: ParsedUnifiedDiffLine[] = [];
  let inHunk = false;
  let oldCursor = 1;
  let newCursor = 1;
  let oldRemaining: number | null = null;
  let newRemaining: number | null = null;

  const pushLine = (
    kind: ParsedUnifiedDiffLine["kind"],
    text: string,
    oldLine: number | null,
    newLine: number | null,
  ) => {
    parsed.push({
      key: `${parsed.length}:${kind}:${oldLine ?? ""}:${newLine ?? ""}`,
      kind,
      text,
      oldLine,
      newLine,
    });
  };

  for (const line of lines) {
    const hunkMatch = HUNK_HEADER_RE.exec(line);
    if (hunkMatch) {
      inHunk = true;
      oldCursor = Number(hunkMatch[1]);
      newCursor = Number(hunkMatch[3]);
      oldRemaining = hunkMatch[2] !== undefined ? Number(hunkMatch[2]) : 1;
      newRemaining = hunkMatch[4] !== undefined ? Number(hunkMatch[4]) : 1;
      pushLine("hunk", line, null, null);
      continue;
    }

    if (!inHunk) {
      continue;
    }

    if (line.startsWith("\\ No newline")) {
      pushLine("meta", line, null, null);
      continue;
    }

    if (oldRemaining !== null && newRemaining !== null && oldRemaining <= 0 && newRemaining <= 0) {
      inHunk = false;
      continue;
    }

    if (line.startsWith("+")) {
      pushLine("add", line.slice(1), null, newCursor);
      newCursor += 1;
      if (newRemaining !== null) newRemaining -= 1;
    } else if (line.startsWith("-")) {
      pushLine("del", line.slice(1), oldCursor, null);
      oldCursor += 1;
      if (oldRemaining !== null) oldRemaining -= 1;
    } else {
      const content = line.startsWith(" ") ? line.slice(1) : line;
      pushLine("context", content, oldCursor, newCursor);
      oldCursor += 1;
      newCursor += 1;
      if (oldRemaining !== null) oldRemaining -= 1;
      if (newRemaining !== null) newRemaining -= 1;
    }

    if (oldRemaining !== null && newRemaining !== null && oldRemaining <= 0 && newRemaining <= 0) {
      inHunk = false;
    }
  }

  return parsed;
}

/** Counts body lines in a unified diff without allocating parsed line objects. */
export function countUnifiedDiffBodyLines(patch: string): number {
  if (patch.trim().length === 0) return 0;
  let count = 0;
  let inHunk = false;
  for (const line of patch.split(/\r?\n/)) {
    if (HUNK_HEADER_RE.test(line)) {
      inHunk = true;
      count += 1;
      continue;
    }
    if (!inHunk) continue;
    count += 1;
  }
  return count;
}

interface InternalExtractLimits {
  readonly maxPatchChars: number;
  readonly maxSyntheticDiffLines: number;
  readonly maxTotalPatchChars: number;
  readonly maxFiles: number;
}

function buildFileDiffFromPairs(
  input: {
    readonly path: string;
    readonly pairs: ReadonlyArray<{ readonly oldText: string; readonly newText: string }>;
    readonly kind: "edit" | "write" | "delete";
  },
  limits: InternalExtractLimits,
): ToolChangeDiffFile | null {
  if (input.pairs.length === 0) return null;
  const headerPath = sanitizeHeaderPath(input.path);
  const allHunks: string[] = [];
  let truncated = false;
  let baseLineOffset = 1;
  let totalAdditions = 0;
  let totalDeletions = 0;

  for (const pair of input.pairs) {
    const oldSplit = splitAllLines(pair.oldText);
    const newSplit = splitAllLines(pair.newText);
    truncated ||= oldSplit.truncated || newSplit.truncated;
    const diffed = diffBoundedLines(
      oldSplit.lines,
      newSplit.lines,
      baseLineOffset,
      limits.maxSyntheticDiffLines,
      oldSplit.omittedLines,
      newSplit.omittedLines,
    );
    truncated ||= diffed.truncated;
    const { hunks, additions, deletions } = buildHunksFromOps(diffed.ops, diffed.startLineOffset);
    totalAdditions += additions + diffed.extraAdditions;
    totalDeletions += deletions + diffed.extraDeletions;
    allHunks.push(...hunks);
    baseLineOffset += Math.max(oldSplit.totalLines, newSplit.totalLines) + 10;
  }

  if (allHunks.length === 0 && totalAdditions === 0 && totalDeletions === 0) {
    return {
      path: input.path,
      patch: "",
      additions: 0,
      deletions: 0,
      kind: input.kind,
      noChanges: true,
    };
  }

  const isPureCreate = input.kind === "write" && input.pairs.every((p) => p.oldText.length === 0);
  const isPureDelete = input.kind === "delete" && input.pairs.every((p) => p.newText.length === 0);
  const oldToken = formatGitHeaderToken("a", headerPath);
  const newToken = formatGitHeaderToken("b", headerPath);
  const oldHeader = isPureCreate ? "/dev/null" : `a/${headerPath}`;
  const newHeader = isPureDelete ? "/dev/null" : `b/${headerPath}`;
  const rawPatch = [
    `diff --git ${oldToken} ${newToken}`,
    `--- ${oldHeader}`,
    `+++ ${newHeader}`,
    ...allHunks,
  ].join("\n");
  const capped = capSingleFilePatch(rawPatch, limits.maxPatchChars);

  return {
    path: input.path,
    patch: capped.patch,
    additions: totalAdditions,
    deletions: totalDeletions,
    kind: input.kind,
    ...(truncated || capped.truncated ? { truncated: true } : {}),
  };
}

/** Converts Codex / Muse `*** Begin Patch` format into standard unified git diffs. */
function convertCodexApplyPatch(
  rawPatch: string,
  limits: InternalExtractLimits,
): ToolChangeDiffFile[] {
  const normalizedText = rawPatch.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalizedText.split("\n");
  // Drop the single trailing empty element produced by a trailing newline so
  // truncated patches without `*** End Patch` do not gain a phantom blank line.
  if (lines.at(-1) === "") {
    lines.pop();
  }
  const files: ToolChangeDiffFile[] = [];
  let currentPath: string | null = null;
  let currentKind: "edit" | "write" | "delete" = "edit";
  let currentHunks: Array<{ lines: string[] }> = [];
  let activeHunk: { lines: string[] } | null = null;

  const flushFile = () => {
    if (!currentPath) return;
    const headerPath = sanitizeHeaderPath(currentPath);
    const formattedHunks: string[] = [];
    let lineStart = 1;

    for (const hunk of currentHunks) {
      let oldCount = 0;
      let newCount = 0;
      const body: string[] = [];
      for (const line of hunk.lines) {
        if (line.startsWith("+")) {
          newCount += 1;
          body.push(line);
        } else if (line.startsWith("-")) {
          oldCount += 1;
          body.push(line);
        } else {
          oldCount += 1;
          newCount += 1;
          body.push(line.startsWith(" ") ? line : ` ${line}`);
        }
      }
      if (body.length === 0) continue;
      const oldStart = oldCount === 0 ? 0 : lineStart;
      const newStart = newCount === 0 ? 0 : lineStart;
      formattedHunks.push(
        `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@\n${body.join("\n")}`,
      );
      lineStart += Math.max(oldCount, newCount) + 10;
    }

    if (formattedHunks.length > 0 || currentKind === "delete") {
      const oldToken = formatGitHeaderToken("a", headerPath);
      const newToken = formatGitHeaderToken("b", headerPath);
      const oldHeader = currentKind === "write" ? "/dev/null" : `a/${headerPath}`;
      const newHeader = currentKind === "delete" ? "/dev/null" : `b/${headerPath}`;
      const fullPatch = [
        `diff --git ${oldToken} ${newToken}`,
        ...(currentKind === "delete" ? ["deleted file mode 100644"] : []),
        `--- ${oldHeader}`,
        `+++ ${newHeader}`,
        ...formattedHunks,
      ].join("\n");
      const { additions, deletions } = countPatchLines(fullPatch);
      const capped = capSingleFilePatch(fullPatch, limits.maxPatchChars);
      files.push({
        path: currentPath,
        patch: capped.patch,
        additions,
        deletions,
        kind: currentKind,
        ...(capped.truncated ? { truncated: true } : {}),
        ...(additions === 0 && deletions === 0 && currentKind !== "delete"
          ? { noChanges: true }
          : {}),
      });
    }

    currentPath = null;
    currentHunks = [];
    activeHunk = null;
  };

  for (const line of lines) {
    if (line.startsWith("*** Begin Patch")) continue;
    if (line.startsWith("*** End Patch")) {
      flushFile();
      break;
    }
    if (line.startsWith("*** Update File: ")) {
      flushFile();
      currentPath = line.slice("*** Update File: ".length).trim();
      currentKind = "edit";
      continue;
    }
    if (line.startsWith("*** Add File: ")) {
      flushFile();
      currentPath = line.slice("*** Add File: ".length).trim();
      currentKind = "write";
      activeHunk = { lines: [] };
      currentHunks.push(activeHunk);
      continue;
    }
    if (line.startsWith("*** Delete File: ")) {
      flushFile();
      currentPath = line.slice("*** Delete File: ".length).trim();
      currentKind = "delete";
      continue;
    }
    if (line.startsWith("*** Move to: ")) {
      const moved = line.slice("*** Move to: ".length).trim();
      if (moved) currentPath = moved;
      continue;
    }
    if (!currentPath) continue;
    if (line.startsWith("@@")) {
      activeHunk = { lines: [] };
      currentHunks.push(activeHunk);
      continue;
    }
    if (line === "*** End of File") continue;
    if (!activeHunk) {
      activeHunk = { lines: [] };
      currentHunks.push(activeHunk);
    }
    activeHunk.lines.push(line);
  }
  flushFile();
  return files;
}

function splitMultiFileUnifiedDiff(patchText: string): string[] {
  const normalized = patchText.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (/^diff --git /m.test(normalized)) {
    const parts = normalized
      .split(/(?=^diff --git )/m)
      .map(stripOuterNewlines)
      .filter(Boolean);
    if (parts.length > 0) return parts;
  }
  if (/^--- /m.test(normalized) && /^\+\+\+ /m.test(normalized)) {
    const lines = normalized.split("\n");
    const sections: string[][] = [];
    let current: string[] = [];
    let inHunk = false;
    let oldRemaining: number | null = null;
    let newRemaining: number | null = null;

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      const nextLine = lines[i + 1];
      const isFileBoundary =
        !inHunk &&
        line.startsWith("--- ") &&
        typeof nextLine === "string" &&
        nextLine.startsWith("+++ ");
      if (isFileBoundary && current.length > 0) {
        sections.push(current);
        current = [];
      }
      current.push(line);

      const hunkMatch = HUNK_HEADER_RE.exec(line);
      if (hunkMatch) {
        inHunk = true;
        oldRemaining = hunkMatch[2] !== undefined ? Number(hunkMatch[2]) : 1;
        newRemaining = hunkMatch[4] !== undefined ? Number(hunkMatch[4]) : 1;
      } else if (inHunk && !line.startsWith("\\ No newline")) {
        if (line.startsWith("+")) {
          if (newRemaining !== null) newRemaining -= 1;
        } else if (line.startsWith("-")) {
          if (oldRemaining !== null) oldRemaining -= 1;
        } else {
          if (oldRemaining !== null) oldRemaining -= 1;
          if (newRemaining !== null) newRemaining -= 1;
        }
        if (
          oldRemaining !== null &&
          newRemaining !== null &&
          oldRemaining <= 0 &&
          newRemaining <= 0
        ) {
          inHunk = false;
        }
      }
    }
    if (current.length > 0) sections.push(current);
    const cleaned = sections
      .map((section) => stripOuterNewlines(section.join("\n")))
      .filter(Boolean);
    if (cleaned.length > 0) return cleaned;
  }
  return [normalized];
}

function extractPathFromUnifiedDiffSection(section: string): {
  readonly path: string | null;
  readonly isDelete: boolean;
  readonly isCreate: boolean;
} {
  const gitMatch = /^diff --git (?:"a\/(.+?)"|a\/(\S+)) (?:"b\/(.+?)"|b\/(\S+))$/m.exec(section);
  const minusMatch = /^--- ([^\t\r\n]+)/m.exec(section);
  const plusMatch = /^\+\+\+ ([^\t\r\n]+)/m.exec(section);

  const minusRaw = minusMatch?.[1] ? unquoteGitPath(minusMatch[1]) : null;
  const plusRaw = plusMatch?.[1] ? unquoteGitPath(plusMatch[1]) : null;
  const isCreate = minusRaw === "/dev/null";
  const isDelete = plusRaw === "/dev/null";

  const stripPrefix = (value: string | null): string | null => {
    if (!value || value === "/dev/null") return null;
    if (value.startsWith("a/") || value.startsWith("b/")) return value.slice(2);
    return value;
  };

  const gitNew = gitMatch?.[3] ?? gitMatch?.[4] ?? null;
  const gitOld = gitMatch?.[1] ?? gitMatch?.[2] ?? null;
  const candidate =
    stripPrefix(plusRaw) ??
    stripPrefix(minusRaw) ??
    (gitNew ? unquoteGitPath(gitNew) : null) ??
    (gitOld ? unquoteGitPath(gitOld) : null);

  return {
    path: candidate && candidate.trim().length > 0 ? candidate.trim() : null,
    isDelete,
    isCreate,
  };
}

function readChangeKind(value: unknown): {
  readonly kind: "add" | "delete" | "update" | null;
  readonly movePath: string | null;
} {
  const rawString = asNonEmptyString(value)?.toLowerCase();
  if (rawString) {
    if (rawString === "add" || rawString === "create" || rawString === "created") {
      return { kind: "add", movePath: null };
    }
    if (rawString === "delete" || rawString === "deleted" || rawString === "remove") {
      return { kind: "delete", movePath: null };
    }
    if (rawString === "update" || rawString === "edit" || rawString === "modify") {
      return { kind: "update", movePath: null };
    }
    return { kind: null, movePath: null };
  }

  // Codex v2 FileUpdateChange.kind is `{ type: "add" | "delete" | "update", move_path?: string | null }`.
  const obj = asRecord(value);
  if (!obj) return { kind: null, movePath: null };
  const typeValue = asNonEmptyString(obj.type)?.toLowerCase();
  const movePath = asNonEmptyString(obj.move_path) ?? asNonEmptyString(obj.movePath);
  if (typeValue === "add" || typeValue === "create") return { kind: "add", movePath };
  if (typeValue === "delete" || typeValue === "remove") return { kind: "delete", movePath };
  if (typeValue === "update" || typeValue === "edit") return { kind: "update", movePath };
  return { kind: null, movePath };
}

function normalizeExistingPatch(
  rawPatch: string,
  fallbackPath: string | null,
  rawKind: "add" | "delete" | "update" | null | undefined,
  limits: InternalExtractLimits,
): ToolChangeDiffFile[] {
  const cleaned = stripOuterNewlines(rawPatch);
  if (cleaned.length === 0) return [];
  if (cleaned.includes("*** Begin Patch")) {
    return convertCodexApplyPatch(cleaned, limits);
  }

  const normalizedKind: ToolChangeDiffFile["kind"] =
    rawKind === "add" ? "write" : rawKind === "delete" ? "delete" : "diff";

  const hasAnyDiffHeader =
    /^diff --git /m.test(cleaned) || (/^--- /m.test(cleaned) && /^\+\+\+ /m.test(cleaned));
  const hasAnyHunkHeader = /^@@ /m.test(cleaned);
  if (!hasAnyDiffHeader && !hasAnyHunkHeader) {
    // Codex v2 `add` / `delete` changes may pass raw file contents in `change.diff`.
    if (fallbackPath && rawKind === "add") {
      const built = buildFileDiffFromPairs(
        {
          path: fallbackPath,
          pairs: [{ oldText: "", newText: rawPatch }],
          kind: "write",
        },
        limits,
      );
      return built ? [built] : [];
    }
    if (fallbackPath && rawKind === "delete") {
      const built = buildFileDiffFromPairs(
        {
          path: fallbackPath,
          pairs: [{ oldText: rawPatch, newText: "" }],
          kind: "delete",
        },
        limits,
      );
      return built ? [built] : [];
    }
    return [];
  }

  const sections = hasAnyDiffHeader ? splitMultiFileUnifiedDiff(cleaned) : [cleaned];
  const results: ToolChangeDiffFile[] = [];

  for (const section of sections) {
    if (results.length >= limits.maxFiles) break;
    const sectionHasDiffHeader =
      /^diff --git /m.test(section) || (/^--- /m.test(section) && /^\+\+\+ /m.test(section));
    const sectionHasHunkHeader = /^@@ /m.test(section);
    if (!sectionHasDiffHeader && !sectionHasHunkHeader) continue;

    let normalizedPatch = section;
    let filePath: string | null = null;
    let fileKind: ToolChangeDiffFile["kind"] = normalizedKind;

    if (!sectionHasDiffHeader && sectionHasHunkHeader) {
      if (!fallbackPath) continue;
      filePath = fallbackPath;
      const headerPath = sanitizeHeaderPath(filePath);
      const oldToken = formatGitHeaderToken("a", headerPath);
      const newToken = formatGitHeaderToken("b", headerPath);
      const oldHeader = normalizedKind === "write" ? "/dev/null" : `a/${headerPath}`;
      const newHeader = normalizedKind === "delete" ? "/dev/null" : `b/${headerPath}`;
      normalizedPatch = [
        `diff --git ${oldToken} ${newToken}`,
        `--- ${oldHeader}`,
        `+++ ${newHeader}`,
        section,
      ].join("\n");
    } else {
      const extracted = extractPathFromUnifiedDiffSection(section);
      filePath = extracted.path ?? (sections.length === 1 ? fallbackPath : null);
      if (!filePath) continue;
      if (extracted.isDelete) fileKind = "delete";
      else if (extracted.isCreate) fileKind = "write";
    }

    const { additions, deletions } = countPatchLines(normalizedPatch);
    const capped = capSingleFilePatch(normalizedPatch, limits.maxPatchChars);
    if (additions === 0 && deletions === 0 && !sectionHasDiffHeader) {
      continue;
    }

    results.push({
      path: filePath,
      patch: capped.patch,
      additions,
      deletions,
      kind: fileKind,
      ...(capped.truncated ? { truncated: true } : {}),
      ...(additions === 0 && deletions === 0 && fileKind !== "delete" ? { noChanges: true } : {}),
    });
  }

  return results;
}

function readPathFromRecord(record: Record<string, unknown>): string | null {
  for (const key of [
    "Path",
    "AbsolutePath",
    "path",
    "file_path",
    "filePath",
    "relativePath",
    "target_file",
    "targetFile",
    "TargetFile",
    "filename",
    "file",
  ]) {
    const candidate = asNonEmptyString(record[key]);
    if (candidate) return candidate;
  }
  return null;
}

function readEditPairFromRecord(
  record: Record<string, unknown>,
  allowLooseKeys: boolean,
): { readonly oldText: string; readonly newText: string } | null {
  const strictPairs: ReadonlyArray<readonly [string, string]> = [
    ["Target", "Replacement"],
    ["TargetContent", "ReplacementContent"],
    ["old_string", "new_string"],
    ["oldString", "newString"],
    ["oldText", "newText"],
    ["old_str", "new_str"],
    ["before", "after"],
  ];
  for (const [oldKey, newKey] of strictPairs) {
    const oldText = asString(record[oldKey]);
    const newText = asString(record[newKey]);
    if (oldText !== null && newText !== null) {
      return { oldText, newText };
    }
  }
  if (allowLooseKeys) {
    const loosePairs: ReadonlyArray<readonly [string, string]> = [
      ["search", "replace"],
      ["old", "new"],
    ];
    for (const [oldKey, newKey] of loosePairs) {
      const oldText = asString(record[oldKey]);
      const newText = asString(record[newKey]);
      if (oldText !== null && newText !== null) {
        return { oldText, newText };
      }
    }
  }
  return null;
}

function readPreProjectedToolChangeDiff(
  value: unknown,
  maxFiles: number,
): ToolChangeDiffSummary | null {
  const record = asRecord(value);
  if (!record || !Array.isArray(record.files) || record.files.length === 0) return null;
  const files: ToolChangeDiffFile[] = [];
  for (const entry of record.files) {
    if (files.length >= maxFiles) break;
    const item = asRecord(entry);
    if (!item) return null;
    const path = asNonEmptyString(item.path);
    const patch = asString(item.patch);
    const additions = asNonNegativeInt(item.additions);
    const deletions = asNonNegativeInt(item.deletions);
    const kind = asNonEmptyString(item.kind) as ToolChangeDiffFile["kind"] | null;
    if (
      !path ||
      patch === null ||
      additions === null ||
      deletions === null ||
      !kind ||
      !VALID_DIFF_FILE_KINDS.has(kind)
    ) {
      return null;
    }
    files.push({
      path,
      patch,
      additions,
      deletions,
      kind,
      ...(item.truncated === true ? { truncated: true } : {}),
      ...(item.noChanges === true ? { noChanges: true } : {}),
    });
  }
  if (files.length === 0) return null;
  const additions =
    asNonNegativeInt(record.additions) ?? files.reduce((sum, file) => sum + file.additions, 0);
  const deletions =
    asNonNegativeInt(record.deletions) ?? files.reduce((sum, file) => sum + file.deletions, 0);
  const noChanges =
    record.noChanges === true ||
    files.every(
      (file) =>
        file.noChanges === true ||
        (file.additions === 0 && file.deletions === 0 && file.kind !== "delete"),
    );
  return {
    files,
    patch: files
      .map((file) => file.patch)
      .filter((patch) => patch.length > 0)
      .join("\n"),
    additions,
    deletions,
    ...(noChanges ? { noChanges: true } : {}),
  };
}

/** Strips the redundant combined `patch` string for compact WebSocket transport. */
export function toProjectedToolChangeDiff(summary: ToolChangeDiffSummary): ProjectedToolChangeDiff {
  return {
    files: summary.files,
    additions: summary.additions,
    deletions: summary.deletions,
    ...(summary.noChanges ? { noChanges: true } : {}),
  };
}

function collectCandidateRecords(root: Record<string, unknown>): Record<string, unknown>[] {
  const result: Record<string, unknown>[] = [];
  const seen = new Set<Record<string, unknown>>();
  const visit = (value: unknown, depth: number) => {
    if (depth > 4) return;
    const record = asRecord(value);
    if (!record || seen.has(record)) return;
    seen.add(record);
    result.push(record);
    for (const key of [
      "item",
      "state",
      "metadata",
      "filediff",
      "arguments",
      "args",
      "input",
      "rawInput",
      "params",
    ]) {
      if (key in record) {
        visit(record[key], depth + 1);
      }
    }
  };
  visit(root, 0);
  return result;
}

function extractFromRecord(
  record: Record<string, unknown>,
  options: {
    readonly isExplicitFileChange: boolean;
    readonly fallbackPath: string | null;
    readonly limits: InternalExtractLimits;
  },
): ToolChangeDiffFile[] {
  const extracted: ToolChangeDiffFile[] = [];

  // 1. Codex-style `changes: [{ path, diff, kind }]` & OpenCode `metadata.files`
  for (const candidateList of [record.changes, record.files]) {
    if (!Array.isArray(candidateList)) continue;
    for (const rawChange of candidateList) {
      if (extracted.length >= options.limits.maxFiles) break;
      const change = asRecord(rawChange);
      if (!change) continue;
      const { kind: changeKind, movePath } = readChangeKind(change.kind ?? change.type);
      const changePath = movePath ?? readPathFromRecord(change) ?? options.fallbackPath;
      const rawDiff = asString(change.diff) ?? asString(change.patch) ?? asString(change.patchText);
      if (rawDiff !== null && rawDiff.length > 0) {
        const parsed = normalizeExistingPatch(rawDiff, changePath, changeKind, options.limits);
        if (parsed.length > 0) {
          extracted.push(...parsed);
          continue;
        }
      }
      const pair = readEditPairFromRecord(change, options.isExplicitFileChange);
      if (pair && changePath) {
        const built = buildFileDiffFromPairs(
          {
            path: changePath,
            pairs: [pair],
            kind:
              changeKind === "delete"
                ? "delete"
                : changeKind === "add" || pair.oldText.length === 0
                  ? "write"
                  : "edit",
          },
          options.limits,
        );
        if (built) extracted.push(built);
        continue;
      }
      if (changeKind === "delete" && changePath) {
        const headerPath = sanitizeHeaderPath(changePath);
        const oldToken = formatGitHeaderToken("a", headerPath);
        const newToken = formatGitHeaderToken("b", headerPath);
        extracted.push({
          path: changePath,
          patch: [
            `diff --git ${oldToken} ${newToken}`,
            "deleted file mode 100644",
            `--- a/${headerPath}`,
            "+++ /dev/null",
          ].join("\n"),
          additions: 0,
          deletions: 0,
          kind: "delete",
        });
      }
    }
    if (extracted.length > 0) return extracted;
  }

  // 2. ACP `content: [{ type: "diff", path, oldText, newText }]`
  if (Array.isArray(record.content)) {
    for (const rawBlock of record.content) {
      if (extracted.length >= options.limits.maxFiles) break;
      const block = asRecord(rawBlock);
      if (!block || block.type !== "diff") continue;
      const blockPath = readPathFromRecord(block) ?? options.fallbackPath;
      const oldText = asString(block.oldText) ?? "";
      const newText = asString(block.newText);
      if (blockPath && newText !== null) {
        const built = buildFileDiffFromPairs(
          {
            path: blockPath,
            pairs: [{ oldText, newText }],
            kind: oldText.length === 0 ? "write" : "edit",
          },
          options.limits,
        );
        if (built) extracted.push(built);
      }
    }
    if (extracted.length > 0) return extracted;
  }

  // 3. Direct patch / diff string
  for (const key of ["diff", "patch", "unifiedDiff", "Patch", "patchText"]) {
    const rawDiff = asString(record[key]);
    if (!rawDiff) continue;
    const { kind } = readChangeKind(record.kind);
    const parsed = normalizeExistingPatch(
      rawDiff,
      readPathFromRecord(record) ?? options.fallbackPath,
      kind,
      options.limits,
    );
    if (parsed.length > 0) return parsed;
  }

  // 4. MultiEdit `edits: [{ old_string, new_string }]`, `replacements`, `ReplacementChunks`
  const editArrays = [record.edits, record.replacements, record.ReplacementChunks];
  for (const candidateArray of editArrays) {
    if (!Array.isArray(candidateArray) || candidateArray.length === 0) continue;
    const recordPath = readPathFromRecord(record) ?? options.fallbackPath;
    const pairsByPath = new Map<
      string,
      Array<{ readonly oldText: string; readonly newText: string }>
    >();
    for (const rawEdit of candidateArray) {
      const edit = asRecord(rawEdit);
      if (!edit) continue;
      const pair = readEditPairFromRecord(edit, options.isExplicitFileChange);
      if (!pair) continue;
      const editPath = readPathFromRecord(edit) ?? recordPath;
      if (!editPath) continue;
      const list = pairsByPath.get(editPath) ?? [];
      list.push(pair);
      pairsByPath.set(editPath, list);
    }
    for (const [editPath, pairs] of pairsByPath) {
      if (extracted.length >= options.limits.maxFiles) break;
      const built = buildFileDiffFromPairs({ path: editPath, pairs, kind: "edit" }, options.limits);
      if (built) extracted.push(built);
    }
    if (extracted.length > 0) return extracted;
  }

  // 5. Single replacement edit (`edit_file`, Claude `Edit`, OpenCode `edit`, `filediff`, etc.)
  const singlePair = readEditPairFromRecord(record, options.isExplicitFileChange);
  if (singlePair) {
    const path = readPathFromRecord(record) ?? options.fallbackPath;
    if (path) {
      const built = buildFileDiffFromPairs(
        {
          path,
          pairs: [singlePair],
          kind: "edit",
        },
        options.limits,
      );
      if (built) return [built];
    }
  }

  // 6. Full file write (`write_file`, `write_to_file`, Claude `Write`, OpenCode `write`) — gated to file_change tools only
  if (options.isExplicitFileChange) {
    const content =
      asString(record.Content) ??
      asString(record.CodeContent) ??
      asString(record.content) ??
      asString(record.contents);
    const path = readPathFromRecord(record) ?? options.fallbackPath;
    if (content !== null && path) {
      const built = buildFileDiffFromPairs(
        {
          path,
          pairs: [{ oldText: "", newText: content }],
          kind: "write",
        },
        options.limits,
      );
      if (built) return [built];
    }
  }

  return extracted;
}

function applyTotalPatchBudget(
  files: ReadonlyArray<ToolChangeDiffFile>,
  maxTotalPatchChars: number,
): ToolChangeDiffFile[] {
  let remaining = maxTotalPatchChars;
  return files.map((file) => {
    if (file.patch.length === 0) return file;
    if (file.patch.length <= remaining) {
      remaining -= file.patch.length;
      return file;
    }
    if (remaining < 256) {
      return {
        ...file,
        patch: "",
        truncated: true,
      };
    }
    const capped = capSingleFilePatch(file.patch, remaining);
    remaining = Math.max(0, remaining - capped.patch.length);
    return {
      ...file,
      patch: capped.patch,
      truncated: true,
    };
  });
}

/**
 * Extracts or synthesizes unified diffs for file-editing tool calls across
 * Codex, Claude, Antigravity, Cursor, OpenCode, and ACP adapters so the chat
 * timeline can show live syntax-highlighted diffs as the agent works.
 */
export function extractToolChangeDiff(
  input: {
    readonly itemType?: ToolLifecycleItemType | undefined;
    readonly payloadData: unknown;
    readonly changedFiles?: ReadonlyArray<string> | undefined;
  },
  options?: ExtractToolChangeDiffOptions,
): ToolChangeDiffSummary | null {
  if (input.itemType && NON_EDIT_ITEM_TYPES.has(input.itemType)) {
    return null;
  }

  const root = asRecord(input.payloadData);
  if (!root) return null;

  const limits: InternalExtractLimits = {
    maxPatchChars: options?.maxPatchChars ?? DEFAULT_MAX_DIFF_CHARS,
    maxSyntheticDiffLines: options?.maxSyntheticDiffLines ?? DEFAULT_MAX_SYNTHETIC_DIFF_LINES,
    maxTotalPatchChars: options?.maxTotalPatchChars ?? DEFAULT_MAX_TOTAL_PATCH_CHARS,
    maxFiles: options?.maxFiles ?? DEFAULT_MAX_FILES_PER_TOOL_CALL,
  };

  // Fast path: server `ActivityPayloadProjection` already extracted & bounded
  // the diff into `data.fileChangeDiff` before sending over WebSocket.
  const preProjected = readPreProjectedToolChangeDiff(root.fileChangeDiff, limits.maxFiles);
  if (preProjected) {
    return preProjected;
  }

  const isExplicitFileChange = input.itemType === "file_change";
  const candidates = collectCandidateRecords(root);
  const fallbackPath = input.changedFiles?.length === 1 ? (input.changedFiles[0] ?? null) : null;

  const filesByKey = new Map<string, ToolChangeDiffFile>();
  for (const record of candidates) {
    if (filesByKey.size >= limits.maxFiles) break;
    const hasExplicitDiffPayload =
      Array.isArray(record.changes) ||
      Array.isArray(record.files) ||
      Array.isArray(record.edits) ||
      Array.isArray(record.replacements) ||
      Array.isArray(record.ReplacementChunks) ||
      (Array.isArray(record.content) &&
        record.content.some((block) => asRecord(block)?.type === "diff")) ||
      typeof record.diff === "string" ||
      typeof record.patch === "string" ||
      typeof record.unifiedDiff === "string" ||
      typeof record.Patch === "string" ||
      typeof record.patchText === "string" ||
      readEditPairFromRecord(record, isExplicitFileChange) !== null;

    if (!isExplicitFileChange && !hasExplicitDiffPayload) {
      continue;
    }

    const found = extractFromRecord(record, {
      isExplicitFileChange,
      fallbackPath,
      limits,
    });
    for (const file of found) {
      if (filesByKey.size >= limits.maxFiles) break;
      const dedupeKey = sanitizeHeaderPath(file.path).toLowerCase();
      const existing = filesByKey.get(dedupeKey);
      // Prefer a real line-numbered diff over synthesized edit/write payloads.
      const kindRank = (kind: ToolChangeDiffFile["kind"]): number =>
        kind === "diff" ? 3 : kind === "delete" ? 2 : kind === "edit" ? 1 : 0;
      if (
        !existing ||
        kindRank(file.kind) > kindRank(existing.kind) ||
        (existing.additions === 0 &&
          existing.deletions === 0 &&
          (file.additions > 0 || file.deletions > 0))
      ) {
        filesByKey.set(dedupeKey, file);
      }
    }
  }

  const rawFiles = [...filesByKey.values()];
  if (rawFiles.length === 0) return null;

  const files = applyTotalPatchBudget(rawFiles, limits.maxTotalPatchChars);
  const additions = files.reduce((sum, file) => sum + file.additions, 0);
  const deletions = files.reduce((sum, file) => sum + file.deletions, 0);
  const noChanges = files.every(
    (file) =>
      file.noChanges === true ||
      (file.additions === 0 && file.deletions === 0 && file.kind !== "delete"),
  );
  return {
    files,
    patch: files
      .map((file) => file.patch)
      .filter((patch) => patch.length > 0)
      .join("\n"),
    additions,
    deletions,
    ...(noChanges ? { noChanges: true } : {}),
  };
}
