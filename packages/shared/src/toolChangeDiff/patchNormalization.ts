import { formatGitHeaderToken, sanitizeHeaderPath } from "./paths.ts";
import { buildFileDiffFromPairs } from "./syntheticDiff.ts";
import {
  asNonEmptyString,
  asRecord,
  type InternalExtractLimits,
  stripOuterNewlines,
  type ToolChangeDiffFile,
} from "./types.ts";
import {
  capSingleFilePatch,
  countPatchLines,
  extractPathFromUnifiedDiffSection,
  splitMultiFileUnifiedDiff,
} from "./unifiedDiff.ts";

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

export function readChangeKind(value: unknown): {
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

export function normalizeExistingPatch(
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
