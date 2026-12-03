import type { FileDiffMetadata } from "@pierre/diffs/types";

export interface DiffFindMatch {
  readonly fileKey: string;
  readonly filePath: string;
  readonly side: "additions" | "deletions";
  readonly lineNumber: number;
  readonly lineText: string;
  readonly kind: "addition" | "deletion" | "context";
}

export interface DiffFindFileEntry {
  readonly fileKey: string;
  readonly filePath: string;
  readonly fileDiff: FileDiffMetadata;
}

export interface DiffFindResult {
  readonly matches: ReadonlyArray<DiffFindMatch>;
  readonly truncated: boolean;
}

export const MAX_DIFF_FIND_MATCHES = 1_000;

/**
 * Searches parsed diff hunks (context, deletion, and addition lines) for a
 * query string and returns exact file/side/line coordinates so the diff panel
 * can jump straight to each match without touching the virtualized DOM.
 */
export function findDiffMatches(
  files: ReadonlyArray<DiffFindFileEntry>,
  rawQuery: string,
  options?: { readonly caseSensitive?: boolean; readonly limit?: number },
): DiffFindResult {
  if (rawQuery.trim().length === 0) {
    return { matches: [], truncated: false };
  }
  const caseSensitive = options?.caseSensitive === true;
  const limit = options?.limit ?? MAX_DIFF_FIND_MATCHES;
  const needle = caseSensitive ? rawQuery : rawQuery.toLowerCase();
  const matches: DiffFindMatch[] = [];

  for (const { fileKey, filePath, fileDiff } of files) {
    for (const hunk of fileDiff.hunks) {
      let additionLineNo = hunk.additionStart;
      let deletionLineNo = hunk.deletionStart;

      for (const block of hunk.hunkContent) {
        if (block.type === "context") {
          for (let index = 0; index < block.lines; index += 1) {
            const rawLine = fileDiff.additionLines[block.additionLineIndex + index] ?? "";
            const lineText = rawLine.replace(/\r?\n$/, "");
            const haystack = caseSensitive ? lineText : lineText.toLowerCase();
            if (haystack.includes(needle)) {
              if (matches.length >= limit) {
                return { matches, truncated: true };
              }
              matches.push({
                fileKey,
                filePath,
                side: "additions",
                lineNumber: additionLineNo + index,
                lineText,
                kind: "context",
              });
            }
          }
          additionLineNo += block.lines;
          deletionLineNo += block.lines;
          continue;
        }

        for (let index = 0; index < block.deletions; index += 1) {
          const rawLine = fileDiff.deletionLines[block.deletionLineIndex + index] ?? "";
          const lineText = rawLine.replace(/\r?\n$/, "");
          const haystack = caseSensitive ? lineText : lineText.toLowerCase();
          if (haystack.includes(needle)) {
            if (matches.length >= limit) {
              return { matches, truncated: true };
            }
            matches.push({
              fileKey,
              filePath,
              side: "deletions",
              lineNumber: deletionLineNo + index,
              lineText,
              kind: "deletion",
            });
          }
        }

        for (let index = 0; index < block.additions; index += 1) {
          const rawLine = fileDiff.additionLines[block.additionLineIndex + index] ?? "";
          const lineText = rawLine.replace(/\r?\n$/, "");
          const haystack = caseSensitive ? lineText : lineText.toLowerCase();
          if (haystack.includes(needle)) {
            if (matches.length >= limit) {
              return { matches, truncated: true };
            }
            matches.push({
              fileKey,
              filePath,
              side: "additions",
              lineNumber: additionLineNo + index,
              lineText,
              kind: "addition",
            });
          }
        }

        deletionLineNo += block.deletions;
        additionLineNo += block.additions;
      }
    }
  }

  return { matches, truncated: false };
}

export function getSingleFileDiffLineStat(fileDiff: FileDiffMetadata): {
  readonly additions: number;
  readonly deletions: number;
} {
  let additions = 0;
  let deletions = 0;
  for (const hunk of fileDiff.hunks) {
    additions += hunk.additionLines;
    deletions += hunk.deletionLines;
  }
  return { additions, deletions };
}
