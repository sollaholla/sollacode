import { unquoteGitPath } from "./paths.ts";
import {
  HUNK_HEADER_RE,
  MAX_SINGLE_PATCH_LINE_CHARS,
  type ParsedUnifiedDiffLine,
  stripOuterNewlines,
  type ToolChangeDiffFile,
} from "./types.ts";

/**
 * Bounds a single-file unified diff patch cleanly without corrupting the last
 * hunk's `@@ -a,b +c,d @@` counts or producing an empty hunk for a huge single line.
 */
export function capSingleFilePatch(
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
export function countPatchLines(patch: string): {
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

export function splitMultiFileUnifiedDiff(patchText: string): string[] {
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

export function extractPathFromUnifiedDiffSection(section: string): {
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

export function applyTotalPatchBudget(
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
