import type { ToolLifecycleItemType } from "@t3tools/contracts";

import { normalizeExistingPatch, readChangeKind } from "./patchNormalization.ts";
import { formatGitHeaderToken, sanitizeHeaderPath } from "./paths.ts";
import { buildFileDiffFromPairs } from "./syntheticDiff.ts";
import {
  asNonEmptyString,
  asNonNegativeInt,
  asRecord,
  asString,
  DEFAULT_MAX_DIFF_CHARS,
  DEFAULT_MAX_FILES_PER_TOOL_CALL,
  DEFAULT_MAX_SYNTHETIC_DIFF_LINES,
  DEFAULT_MAX_TOTAL_PATCH_CHARS,
  type ExtractToolChangeDiffOptions,
  type InternalExtractLimits,
  NON_EDIT_ITEM_TYPES,
  type ProjectedToolChangeDiff,
  type ToolChangeDiffFile,
  type ToolChangeDiffSummary,
  VALID_DIFF_FILE_KINDS,
} from "./types.ts";
import { applyTotalPatchBudget } from "./unifiedDiff.ts";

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
