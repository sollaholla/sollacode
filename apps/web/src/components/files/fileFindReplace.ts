import type { TextEdit } from "@pierre/diffs";

export const MAX_FILE_FIND_MATCHES = 10_000;

export interface FileFindMatch {
  readonly index: number;
  readonly start: number;
  readonly end: number;
  /** 1-based start line number. */
  readonly lineNumber: number;
  /** 1-based start column (UTF-16 code units). */
  readonly column: number;
  /** 1-based end line number. */
  readonly endLineNumber: number;
  /** 1-based end column (UTF-16 code units). */
  readonly endColumn: number;
}

export interface FileFindOptions {
  readonly caseSensitive: boolean;
  readonly maxMatches?: number;
}

export interface FileFindResult {
  readonly matches: readonly FileFindMatch[];
  readonly truncated: boolean;
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function advanceLinePosition(
  contents: string,
  fromOffset: number,
  toOffset: number,
  state: { lineNumber: number; lineStartOffset: number },
): void {
  for (let pos = fromOffset; pos < toOffset; pos += 1) {
    const code = contents.charCodeAt(pos);
    if (code === 10) {
      state.lineNumber += 1;
      state.lineStartOffset = pos + 1;
    } else if (code === 13) {
      if (contents.charCodeAt(pos + 1) === 10) {
        pos += 1;
      }
      state.lineNumber += 1;
      state.lineStartOffset = pos + 1;
    }
  }
}

/**
 * Find all non-overlapping literal occurrences of `query` in `contents`,
 * returning exact UTF-16 offsets and 1-based start/end line and column
 * positions. Uses an escaped RegExp so Unicode case-folding (e.g. `İ`) keeps
 * exact indices in the original string.
 */
export function findFileMatches(
  contents: string,
  query: string,
  options: FileFindOptions,
): FileFindResult {
  if (query.length === 0 || contents.length === 0) {
    return { matches: [], truncated: false };
  }

  const maxMatches = options.maxMatches ?? MAX_FILE_FIND_MATCHES;
  const pattern = new RegExp(escapeRegExp(query), options.caseSensitive ? "g" : "gi");
  const matches: FileFindMatch[] = [];
  const cursorState = { lineNumber: 1, lineStartOffset: 0 };
  let scannedUpTo = 0;
  let truncated = false;

  for (let match = pattern.exec(contents); match !== null; match = pattern.exec(contents)) {
    const matchedText = match[0];
    if (matchedText.length === 0) {
      pattern.lastIndex += 1;
      continue;
    }
    if (matches.length >= maxMatches) {
      truncated = true;
      break;
    }

    const start = match.index;
    const end = start + matchedText.length;

    advanceLinePosition(contents, scannedUpTo, start, cursorState);
    const lineNumber = cursorState.lineNumber;
    const column = start - cursorState.lineStartOffset + 1;

    advanceLinePosition(contents, start, end, cursorState);
    const endLineNumber = cursorState.lineNumber;
    const endColumn = end - cursorState.lineStartOffset + 1;
    scannedUpTo = end;

    matches.push({
      index: matches.length,
      start,
      end,
      lineNumber,
      column,
      endLineNumber,
      endColumn,
    });
  }

  return { matches, truncated };
}

/** Convert a `FileFindMatch` to a `@pierre/diffs` `TextEdit` (0-based coordinates). */
export function toPierreTextEdit(match: FileFindMatch, replacement: string): TextEdit {
  return {
    range: {
      start: { line: match.lineNumber - 1, character: match.column - 1 },
      end: { line: match.endLineNumber - 1, character: match.endColumn - 1 },
    },
    newText: replacement,
  };
}

/**
 * Resolve the next active match index after replacing a span ending at
 * `replacementEndOffset`, advancing past the inserted text (wrapping to 0) so
 * replacing `"foo"` with `"foobar"` never loops on the newly inserted text.
 */
export function findNextMatchIndexAfterReplacement(
  remainingMatches: readonly FileFindMatch[],
  replacementEndOffset: number,
): number {
  if (remainingMatches.length === 0) return 0;
  const nextIndex = remainingMatches.findIndex(
    (candidate) => candidate.start >= replacementEndOffset,
  );
  return nextIndex >= 0 ? nextIndex : 0;
}

/** Replace a single match span in `contents`, returning the updated string. */
export function replaceFileMatch(
  contents: string,
  match: FileFindMatch,
  replacement: string,
): string {
  if (match.start < 0 || match.end < match.start || match.end > contents.length) {
    return contents;
  }
  return `${contents.slice(0, match.start)}${replacement}${contents.slice(match.end)}`;
}

/** Replace all literal occurrences of `query` in `contents`. */
export function replaceAllFileMatches(
  contents: string,
  query: string,
  replacement: string,
  options: { readonly caseSensitive: boolean },
): { readonly contents: string; readonly count: number } {
  if (query.length === 0 || contents.length === 0) {
    return { contents, count: 0 };
  }

  const pattern = new RegExp(escapeRegExp(query), options.caseSensitive ? "g" : "gi");
  let count = 0;
  const next = contents.replace(pattern, () => {
    count += 1;
    return replacement;
  });
  return { contents: next, count };
}
