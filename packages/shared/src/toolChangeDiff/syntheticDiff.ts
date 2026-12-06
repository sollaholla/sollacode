import { formatGitHeaderToken, sanitizeHeaderPath } from "./paths.ts";
import {
  CONTEXT_LINES,
  type InternalExtractLimits,
  MAX_FULL_FILE_SPLIT_LINES,
  MAX_LCS_CELLS,
  type ToolChangeDiffFile,
} from "./types.ts";
import { capSingleFilePatch } from "./unifiedDiff.ts";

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

export function buildFileDiffFromPairs(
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
