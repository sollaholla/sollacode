export const MAX_CHAT_LOCAL_SEARCH_QUERY_LENGTH = 200;
export const MAX_CHAT_LOCAL_SEARCH_MATCHES = 2_000;
const MAX_MULTI_TOKEN_QUERY_TOKENS = 10;
const MAX_MULTI_TOKEN_WINDOW_CHARS = 160;
const MAX_SUBSEQUENCE_TOKEN_LENGTH = 80;
const SNIPPET_MAX_CHARS = 110;

export type ChatLocalSearchMode = "fuzzy" | "exact" | "regex";

export interface ChatLocalSearchOptions {
  readonly mode: ChatLocalSearchMode;
  readonly caseSensitive: boolean;
  readonly markdownSource: boolean;
  readonly maxMatches?: number;
}

export interface ChatSearchableRow {
  readonly rowIndex: number;
  readonly rowId: string;
  readonly kind: "message" | "thought" | "proposed-plan" | "work";
  /** Raw markdown or structured text stored in the timeline row. */
  readonly rawText: string;
  /** Optional pre-computed plain/rendered text; defaults to `projectMarkdownToSearchText(rawText)`. */
  readonly renderedText?: string;
}

export interface ChatLocalSearchSpan {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

export interface ChatLocalSearchSnippet {
  readonly lineNumber: number;
  readonly before: string;
  readonly match: string;
  readonly after: string;
}

export interface ChatLocalSearchMatch {
  readonly id: string;
  readonly rowIndex: number;
  readonly rowId: string;
  readonly rowKind: ChatSearchableRow["kind"];
  /** 0-based index of this match among matches within the same row. */
  readonly matchIndexInRow: number;
  /** Which projection this match's offsets refer to. */
  readonly source: "rendered" | "markdown";
  readonly start: number;
  readonly end: number;
  /** Exact matched text slice (`source` text from `start` to `end`). */
  readonly matchedText: string;
  /**
   * Individual highlighted spans within `source` text (one span for single-token
   * / exact / regex hits; one span per matched word for multi-word fuzzy hits).
   */
  readonly spans: ReadonlyArray<ChatLocalSearchSpan>;
  /** Relevance score in `(0, 1]` used to select the best initial match. */
  readonly score: number;
  /** Contextual raw/rendered line snippet for previewing matches in Markdown mode. */
  readonly snippet: ChatLocalSearchSnippet;
}

export interface ChatLocalSearchResult {
  readonly matches: ReadonlyArray<ChatLocalSearchMatch>;
  readonly truncated: boolean;
  readonly invalidRegexMessage: string | null;
  /**
   * When searching rendered text yields 0 matches, reports how many matches exist
   * in raw Markdown source so the UI can offer a one-click switch to MD mode.
   */
  readonly rawMarkdownFallbackCount: number;
}

interface InternalSpanHit {
  readonly start: number;
  readonly end: number;
  readonly score: number;
  readonly spans?: ReadonlyArray<{ readonly start: number; readonly end: number }>;
}

function isThematicBreakLine(rawLine: string): boolean {
  let marker: string | null = null;
  let count = 0;
  for (let i = 0; i < rawLine.length; i += 1) {
    const ch = rawLine[i]!;
    if (ch === " " || ch === "\t" || ch === "\r") continue;
    if (ch === "-" || ch === "*" || ch === "_") {
      if (marker === null) marker = ch;
      else if (marker !== ch) return false;
      count += 1;
      continue;
    }
    return false;
  }
  return count >= 3;
}

function stripTrailingAtxHashes(line: string): string {
  let end = line.length;
  while (end > 0 && (line[end - 1] === " " || line[end - 1] === "\t" || line[end - 1] === "\r")) {
    end -= 1;
  }
  const hashEnd = end;
  while (end > 0 && line[end - 1] === "#") {
    end -= 1;
  }
  if (end < hashEnd && end > 0 && (line[end - 1] === " " || line[end - 1] === "\t")) {
    while (end > 0 && (line[end - 1] === " " || line[end - 1] === "\t")) {
      end -= 1;
    }
    return line.slice(0, end);
  }
  return line;
}

function findMatchingUrlParen(line: string, openParenIndex: number): number {
  let depth = 1;
  for (let i = openParenIndex + 1; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Strips common Markdown syntax into a clean visible-text projection matching
 * what `ChatMarkdown` renders, while keeping code contents, headings, list
 * items, tables, and link labels intact. Strictly linear O(n).
 */
export function projectMarkdownToSearchText(markdown: string): string {
  if (markdown.length === 0) return "";
  const lines = markdown.split("\n");
  const out: string[] = [];
  let inFence: { readonly marker: string; readonly length: number } | null = null;

  for (const rawLine of lines) {
    const trimmed = rawLine.trimStart();
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceMatch) {
      const markerChar = fenceMatch[1]![0]!;
      const markerLen = fenceMatch[1]!.length;
      if (inFence === null) {
        inFence = { marker: markerChar, length: markerLen };
        continue;
      }
      if (
        inFence.marker === markerChar &&
        markerLen >= inFence.length &&
        trimmed.slice(markerLen).trim().length === 0
      ) {
        inFence = null;
        continue;
      }
    }

    if (inFence !== null) {
      out.push(rawLine);
      continue;
    }

    // Skip pure horizontal rules (---, ***, ___).
    if (isThematicBreakLine(rawLine)) {
      continue;
    }

    let line = rawLine;
    // Strip leading blockquote markers (`> `).
    line = line.replace(/^\s{0,3}(?:>\s?)+/, "");
    // Strip ATX headings (`### Title ###`).
    const headingMatch = /^\s{0,3}#{1,6}\s+/.exec(line);
    if (headingMatch) {
      line = stripTrailingAtxHashes(line.slice(headingMatch[0].length));
    }
    // Strip task-list / bullet / ordered list markers.
    line = line.replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, "");
    // Strip inline syntax cleanly without backtracking.
    line = stripInlineMarkdown(line);
    out.push(line);
  }

  return out.join("\n");
}

function stripInlineMarkdown(line: string): string {
  let result = "";
  let index = 0;
  const len = line.length;

  while (index < len) {
    const ch = line[index]!;

    // Backslash escape: `\*` -> `*`
    if (ch === "\\" && index + 1 < len && /[\\`*_{}[\]()#+\-.!~|]/.test(line[index + 1]!)) {
      result += line[index + 1]!;
      index += 2;
      continue;
    }

    // Inline code span: `` `code` `` -> `code`
    if (ch === "`") {
      let ticks = 1;
      while (index + ticks < len && line[index + ticks] === "`") ticks += 1;
      const delimiter = "`".repeat(ticks);
      const close = line.indexOf(delimiter, index + ticks);
      if (close !== -1) {
        result += line.slice(index + ticks, close);
        index = close + ticks;
        continue;
      }
    }

    // Image `![alt](url)` or link `[label](url)`
    if ((ch === "!" && line[index + 1] === "[") || ch === "[") {
      const labelStart = ch === "!" ? index + 2 : index + 1;
      const labelEnd = line.indexOf("]", labelStart);
      if (labelEnd !== -1 && line[labelEnd + 1] === "(") {
        const urlEnd = findMatchingUrlParen(line, labelEnd + 1);
        if (urlEnd !== -1) {
          const label = line.slice(labelStart, labelEnd);
          result += stripInlineMarkdown(label);
          index = urlEnd + 1;
          continue;
        }
      }
    }

    // Double markers: `**`, `__`, `~~`
    if ((ch === "*" || ch === "_" || ch === "~") && index + 1 < len && line[index + 1] === ch) {
      const close = line.indexOf(ch + ch, index + 2);
      if (close > index + 2) {
        const prevChar = index > 0 ? line[index - 1]! : " ";
        const nextAfterClose = close + 2 < len ? line[close + 2]! : " ";
        const isSnakeCase = ch === "_" && /\w/.test(prevChar) && /\w/.test(nextAfterClose);
        if (!isSnakeCase) {
          result += stripInlineMarkdown(line.slice(index + 2, close));
          index = close + 2;
          continue;
        }
      }
    }

    // Single emphasis markers `*text*` or `_text_` (never break snake_case)
    if (ch === "*" || ch === "_") {
      const prevChar = index > 0 ? line[index - 1]! : " ";
      const nextChar = index + 1 < len ? line[index + 1]! : " ";
      const canOpen =
        nextChar !== " " && nextChar !== "\t" && (ch === "*" || !/[A-Za-z0-9]/.test(prevChar));
      if (canOpen) {
        const close = line.indexOf(ch, index + 1);
        if (close > index + 1) {
          const beforeClose = line[close - 1]!;
          const afterClose = close + 1 < len ? line[close + 1]! : " ";
          const canClose =
            beforeClose !== " " &&
            beforeClose !== "\t" &&
            (ch === "*" || !/[A-Za-z0-9]/.test(afterClose));
          if (canClose) {
            result += stripInlineMarkdown(line.slice(index + 1, close));
            index = close + 1;
            continue;
          }
        }
      }
    }

    result += ch;
    index += 1;
  }

  return result;
}

/** Builds a bounded single-line preview snippet with 1-based line number. */
export function buildChatSearchSnippet(
  text: string,
  start: number,
  end: number,
): ChatLocalSearchSnippet {
  const safeStart = Math.max(0, Math.min(start, text.length));
  const safeEnd = Math.max(safeStart, Math.min(end, text.length));
  let lineNumber = 1;
  for (let i = 0; i < safeStart; i += 1) {
    if (text.charCodeAt(i) === 10) lineNumber += 1;
  }
  const lineStart = text.lastIndexOf("\n", Math.max(0, safeStart - 1)) + 1;
  const nextNewline = text.indexOf("\n", safeStart);
  const lineEnd = nextNewline === -1 ? text.length : nextNewline;
  const clampedMatchEnd = Math.min(safeEnd, lineEnd);

  const rawLine = text.slice(lineStart, lineEnd);
  const relStart = safeStart - lineStart;
  const relEnd = Math.max(relStart, clampedMatchEnd - lineStart);

  if (rawLine.length <= SNIPPET_MAX_CHARS) {
    return {
      lineNumber,
      before: rawLine.slice(0, relStart),
      match: rawLine.slice(relStart, relEnd),
      after: rawLine.slice(relEnd),
    };
  }

  const matchLen = relEnd - relStart;
  const remaining = Math.max(20, SNIPPET_MAX_CHARS - Math.min(matchLen, 60));
  const lead = Math.floor(remaining * 0.4);
  const winStart = Math.max(0, relStart - lead);
  const winEnd = Math.min(rawLine.length, Math.max(relEnd, winStart + SNIPPET_MAX_CHARS));
  const adjustedStart = Math.max(0, Math.min(winStart, winEnd - SNIPPET_MAX_CHARS));

  const prefix = adjustedStart > 0 ? "…" : "";
  const suffix = winEnd < rawLine.length ? "…" : "";
  const matchSliceEnd = Math.min(relEnd, winEnd);
  return {
    lineNumber,
    before: `${prefix}${rawLine.slice(adjustedStart, relStart)}`,
    match: rawLine.slice(relStart, matchSliceEnd),
    after: `${rawLine.slice(matchSliceEnd, winEnd)}${suffix}`,
  };
}

function isWordChar(code: number): boolean {
  return (
    (code >= 48 && code <= 57) || // 0-9
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    code === 95 || // _
    code >= 128
  );
}

function isBoundaryBefore(text: string, index: number): boolean {
  if (index <= 0) return true;
  const prev = text.charCodeAt(index - 1);
  const curr = text.charCodeAt(index);
  if (!isWordChar(prev)) return true;
  // camelCase boundary: lowercase followed by uppercase
  if (prev >= 97 && prev <= 122 && curr >= 65 && curr <= 90) return true;
  return false;
}

function isBoundaryAfter(text: string, end: number): boolean {
  if (end >= text.length) return true;
  return !isWordChar(text.charCodeAt(end));
}

function maxFuzzyEditsForLength(len: number): number {
  if (len <= 2) return 0;
  if (len <= 4) return 1;
  if (len <= 8) return 2;
  return Math.min(3, Math.floor(len / 3));
}

/**
 * Optimal String Alignment (Damerau-Levenshtein) distance with an early cutoff
 * at `maxDistance`. Adjacent transpositions (`mardkown` -> `markdown`) cost 1.
 */
export function damerauLevenshteinBounded(a: string, b: string, maxDistance: number): number {
  const m = a.length;
  const n = b.length;
  if (Math.abs(m - n) > maxDistance) return maxDistance + 1;
  if (m === 0) return n <= maxDistance ? n : maxDistance + 1;
  if (n === 0) return m <= maxDistance ? m : maxDistance + 1;

  // Quick frequency lower bound rejects unrelated words before DP.
  if (maxDistance <= 3 && m >= 4 && n >= 4) {
    let shared = 0;
    for (let i = 0; i < m; i += 1) {
      if (b.includes(a[i]!)) shared += 1;
    }
    if (m - shared > maxDistance) return maxDistance + 1;
  }

  let prev2 = new Int32Array(n + 1);
  let prev1 = new Int32Array(n + 1);
  let curr = new Int32Array(n + 1);
  for (let j = 0; j <= n; j += 1) {
    prev1[j] = j;
  }

  for (let i = 1; i <= m; i += 1) {
    curr[0] = i;
    let rowMin = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j += 1) {
      const cb = b.charCodeAt(j - 1);
      const cost = ca === cb ? 0 : 1;
      let val = prev1[j]! + 1; // deletion
      const ins = curr[j - 1]! + 1; // insertion
      if (ins < val) val = ins;
      const sub = prev1[j - 1]! + cost; // substitution
      if (sub < val) val = sub;
      if (i > 1 && j > 1 && ca === b.charCodeAt(j - 2) && a.charCodeAt(i - 2) === cb) {
        const trans = prev2[j - 2]! + 1; // adjacent transposition
        if (trans < val) val = trans;
      }
      curr[j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDistance) return maxDistance + 1;
    const swap = prev2;
    prev2 = prev1;
    prev1 = curr;
    curr = swap;
  }

  return prev1[n]!;
}

interface WordToken {
  readonly start: number;
  readonly end: number;
  readonly text: string;
  readonly folded: string;
}

const WORD_SEGMENT_RE = /[\p{L}\p{N}]+/gu;
const IDENTIFIER_SEGMENT_RE = /[A-Za-z0-9_./-]+/g;

function extractWordTokens(text: string, caseSensitive: boolean): WordToken[] {
  const tokens: WordToken[] = [];
  WORD_SEGMENT_RE.lastIndex = 0;
  for (let match = WORD_SEGMENT_RE.exec(text); match !== null; match = WORD_SEGMENT_RE.exec(text)) {
    const raw = match[0];
    const start = match.index;
    const end = start + raw.length;
    tokens.push({
      start,
      end,
      text: raw,
      folded: caseSensitive ? raw : raw.toLowerCase(),
    });
    // Also index camelCase sub-words (e.g. `ImageThumbnails` -> `Image`, `Thumbnails`).
    if (raw.length >= 4) {
      let subStart = 0;
      for (let i = 1; i < raw.length; i += 1) {
        const prev = raw.charCodeAt(i - 1);
        const curr = raw.charCodeAt(i);
        if (prev >= 97 && prev <= 122 && curr >= 65 && curr <= 90) {
          if (i - subStart >= 2) {
            const part = raw.slice(subStart, i);
            tokens.push({
              start: start + subStart,
              end: start + i,
              text: part,
              folded: caseSensitive ? part : part.toLowerCase(),
            });
          }
          subStart = i;
        }
      }
      if (subStart > 0 && raw.length - subStart >= 2) {
        const tail = raw.slice(subStart);
        tokens.push({
          start: start + subStart,
          end,
          text: tail,
          folded: caseSensitive ? tail : tail.toLowerCase(),
        });
      }
    }
  }
  return tokens;
}

function findExactSubstringHits(
  text: string,
  foldedText: string,
  foldedQuery: string,
  maxHits: number,
): InternalSpanHit[] {
  if (foldedQuery.length === 0) return [];
  const hits: InternalSpanHit[] = [];
  let cursor = 0;
  while (cursor <= foldedText.length - foldedQuery.length && hits.length < maxHits) {
    const idx = foldedText.indexOf(foldedQuery, cursor);
    if (idx === -1) break;
    const end = idx + foldedQuery.length;
    const boundaryBonus =
      (isBoundaryBefore(text, idx) ? 0.03 : 0) + (isBoundaryAfter(text, end) ? 0.03 : 0);
    hits.push({ start: idx, end, score: Math.min(1, 0.94 + boundaryBonus) });
    cursor = end;
  }
  return hits;
}

function overlapsAny(
  start: number,
  end: number,
  existing: ReadonlyArray<{ readonly start: number; readonly end: number }>,
): boolean {
  for (const item of existing) {
    if (start < item.end && end > item.start) return true;
  }
  return false;
}

/**
 * Matches a single query token against `text` using:
 * 1. Exact substring matches (score 0.94..1.0)
 * 2. Word-level Damerau-Levenshtein typo tolerance (substitutions, missing/extra chars, transpositions)
 * 3. VS Code-style camelCase/separator subsequence matching within single identifiers
 */
function findFuzzyTokenHits(
  text: string,
  foldedText: string,
  wordTokens: ReadonlyArray<WordToken>,
  token: string,
  caseSensitive: boolean,
  maxHits: number,
): InternalSpanHit[] {
  const foldedToken = caseSensitive ? token : token.toLowerCase();
  const hits = findExactSubstringHits(text, foldedText, foldedToken, maxHits);
  const maxEdits = maxFuzzyEditsForLength(foldedToken.length);

  if (maxEdits > 0 && hits.length < maxHits) {
    for (const word of wordTokens) {
      if (hits.length >= maxHits) break;
      if (overlapsAny(word.start, word.end, hits)) continue;

      const wLen = word.folded.length;
      const qLen = foldedToken.length;
      let distance = maxEdits + 1;
      let matchEnd = word.end;

      if (Math.abs(wLen - qLen) <= maxEdits) {
        distance = damerauLevenshteinBounded(foldedToken, word.folded, maxEdits);
      } else if (qLen >= 4 && wLen > qLen) {
        // Typo-tolerant prefix match (e.g. `mispell` -> `misspelling`).
        const prefixBudget = Math.max(1, maxEdits - 1);
        const candidatePrefix = word.folded.slice(0, Math.min(wLen, qLen + 1));
        const dSame = damerauLevenshteinBounded(
          foldedToken,
          word.folded.slice(0, qLen),
          prefixBudget,
        );
        const dPlus = damerauLevenshteinBounded(foldedToken, candidatePrefix, prefixBudget);
        if (dSame <= dPlus && dSame <= prefixBudget) {
          distance = dSame;
          matchEnd = word.start + qLen;
        } else if (dPlus <= prefixBudget) {
          distance = dPlus;
          matchEnd = word.start + candidatePrefix.length;
        }
      }

      if (distance > maxEdits) continue;

      // For short 3-4 character tokens, require the first character to match or
      // be transposed with the second character so common short words don't noise-match.
      if (qLen <= 4 && distance === 1) {
        const sameStart = word.folded[0] === foldedToken[0];
        const transposedStart =
          word.folded[0] === foldedToken[1] && word.folded[1] === foldedToken[0];
        if (!sameStart && !transposedStart) continue;
      }

      const denom = Math.max(qLen, matchEnd - word.start);
      const score = Math.max(0.45, 0.9 - (distance / denom) * 0.55);
      hits.push({ start: word.start, end: matchEnd, score });
    }
  }

  // VS Code-style camelCase / path / acronym subsequence match inside single identifier tokens.
  if (foldedToken.length >= 3 && hits.length < maxHits) {
    IDENTIFIER_SEGMENT_RE.lastIndex = 0;
    for (
      let match = IDENTIFIER_SEGMENT_RE.exec(text);
      match !== null && hits.length < maxHits;
      match = IDENTIFIER_SEGMENT_RE.exec(text)
    ) {
      const ident = match[0];
      if (ident.length <= foldedToken.length || ident.length > MAX_SUBSEQUENCE_TOKEN_LENGTH) {
        continue;
      }
      const identStart = match.index;
      const identEnd = identStart + ident.length;
      if (overlapsAny(identStart, identEnd, hits)) continue;

      const foldedIdent = caseSensitive ? ident : ident.toLowerCase();
      let qi = 0;
      let boundaryHits = 0;
      let firstPos = -1;
      let lastPos = -1;
      for (let i = 0; i < foldedIdent.length && qi < foldedToken.length; i += 1) {
        if (foldedIdent[i] === foldedToken[qi]) {
          const isBoundary =
            i === 0 ||
            ident[i - 1] === "_" ||
            ident[i - 1] === "-" ||
            ident[i - 1] === "/" ||
            ident[i - 1] === "." ||
            (ident.charCodeAt(i - 1) >= 97 &&
              ident.charCodeAt(i - 1) <= 122 &&
              ident.charCodeAt(i) >= 65 &&
              ident.charCodeAt(i) <= 90);
          if (qi === 0 && !isBoundary) {
            continue;
          }
          if (isBoundary) boundaryHits += 1;
          if (firstPos === -1) firstPos = i;
          lastPos = i;
          qi += 1;
        }
      }
      if (qi === foldedToken.length && firstPos !== -1 && lastPos !== -1) {
        const spanLen = lastPos - firstPos + 1;
        const density = foldedToken.length / spanLen;
        const boundaryRatio = boundaryHits / foldedToken.length;
        // Require either tight density or strong camelCase/separator acronym hits.
        if (boundaryHits >= 2 && (boundaryRatio >= 0.45 || density >= 0.4)) {
          const score = Math.min(0.84, 0.55 + boundaryRatio * 0.2 + density * 0.15);
          hits.push({
            start: identStart + firstPos,
            end: identStart + lastPos + 1,
            score,
          });
        }
      }
    }
  }

  hits.sort((left, right) => left.start - right.start || right.score - left.score);
  return dedupeOverlappingHits(hits);
}

function dedupeOverlappingHits(sortedHits: ReadonlyArray<InternalSpanHit>): InternalSpanHit[] {
  const result: InternalSpanHit[] = [];
  for (const hit of sortedHits) {
    const prev = result[result.length - 1];
    if (prev && hit.start < prev.end) {
      if (hit.score > prev.score) {
        result[result.length - 1] = hit;
      }
      continue;
    }
    result.push(hit);
  }
  return result;
}

function mergeSpans(
  spans: ReadonlyArray<{ readonly start: number; readonly end: number }>,
): Array<{ readonly start: number; readonly end: number }> {
  if (spans.length <= 1) return [...spans];
  const sorted = [...spans].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: Array<{ readonly start: number; readonly end: number }> = [sorted[0]!];
  for (let i = 1; i < sorted.length; i += 1) {
    const curr = sorted[i]!;
    const prev = merged[merged.length - 1]!;
    if (curr.start <= prev.end) {
      merged[merged.length - 1] = { start: prev.start, end: Math.max(prev.end, curr.end) };
    } else {
      merged.push(curr);
    }
  }
  return merged;
}

function findFuzzyRowHits(
  text: string,
  query: string,
  caseSensitive: boolean,
  maxHits: number,
): InternalSpanHit[] {
  const trimmed = query.trim();
  if (trimmed.length === 0 || text.length === 0) return [];
  const foldedText = caseSensitive ? text : text.toLowerCase();
  const tokens = trimmed
    .split(/\s+/)
    .filter((part) => part.length > 0)
    .slice(0, MAX_MULTI_TOKEN_QUERY_TOKENS);
  if (tokens.length === 0) return [];

  const wordTokens = extractWordTokens(text, caseSensitive);

  if (tokens.length === 1) {
    return findFuzzyTokenHits(text, foldedText, wordTokens, tokens[0]!, caseSensitive, maxHits);
  }

  // First capture exact full-phrase hits so exact phrases always score highest.
  const foldedPhrase = caseSensitive ? trimmed : trimmed.toLowerCase();
  const phraseHits = findExactSubstringHits(text, foldedText, foldedPhrase, maxHits).map((hit) => ({
    ...hit,
    score: 1.0,
  }));

  // Find candidate hits for each query token.
  const perTokenHits: InternalSpanHit[][] = [];
  const perTokenBudget = Math.max(maxHits * 2, 128);
  for (const tok of tokens) {
    const tokHits = findFuzzyTokenHits(
      text,
      foldedText,
      wordTokens,
      tok,
      caseSensitive,
      perTokenBudget,
    );
    if (tokHits.length === 0) {
      return phraseHits;
    }
    perTokenHits.push(tokHits);
  }

  // Anchor on the token with the fewest hits for fast pairing.
  let anchorIdx = 0;
  for (let i = 1; i < perTokenHits.length; i += 1) {
    if (perTokenHits[i]!.length < perTokenHits[anchorIdx]!.length) {
      anchorIdx = i;
    }
  }

  const combined: InternalSpanHit[] = [...phraseHits];
  for (const anchor of perTokenHits[anchorIdx]!) {
    if (combined.length >= maxHits * 2) break;
    const chosen: Array<{ readonly tokenIdx: number; readonly hit: InternalSpanHit }> = [
      { tokenIdx: anchorIdx, hit: anchor },
    ];
    let minStart = anchor.start;
    let maxEnd = anchor.end;
    let failed = false;

    for (let ti = 0; ti < perTokenHits.length; ti += 1) {
      if (ti === anchorIdx) continue;
      let bestHit: InternalSpanHit | null = null;
      let bestCost = Number.POSITIVE_INFINITY;
      for (const candidate of perTokenHits[ti]!) {
        const nextMin = Math.min(minStart, candidate.start);
        const nextMax = Math.max(maxEnd, candidate.end);
        if (nextMax - nextMin > MAX_MULTI_TOKEN_WINDOW_CHARS) continue;
        const dist = Math.abs(candidate.start - anchor.start);
        const orderPenalty = ti < anchorIdx === candidate.start <= anchor.start ? 0 : 25;
        const cost = dist + orderPenalty - candidate.score * 20;
        if (cost < bestCost) {
          bestCost = cost;
          bestHit = candidate;
        }
      }
      if (bestHit === null) {
        failed = true;
        break;
      }
      chosen.push({ tokenIdx: ti, hit: bestHit });
      minStart = Math.min(minStart, bestHit.start);
      maxEnd = Math.max(maxEnd, bestHit.end);
    }

    if (failed) continue;
    if (overlapsAny(minStart, maxEnd, phraseHits)) continue;

    chosen.sort((a, b) => a.tokenIdx - b.tokenIdx);
    let inOrderPairs = 0;
    let scoreSum = 0;
    for (let i = 0; i < chosen.length; i += 1) {
      scoreSum += chosen[i]!.hit.score;
      if (i > 0 && chosen[i]!.hit.start >= chosen[i - 1]!.hit.start) {
        inOrderPairs += 1;
      }
    }
    const avgTokenScore = scoreSum / chosen.length;
    const orderFactor = 0.88 + 0.12 * (inOrderPairs / Math.max(1, chosen.length - 1));
    const spanLen = Math.max(1, maxEnd - minStart);
    const totalTokenLen = chosen.reduce((acc, item) => acc + (item.hit.end - item.hit.start), 0);
    const compactness = Math.min(1, (totalTokenLen + chosen.length * 2) / spanLen);
    const score = Math.min(0.98, avgTokenScore * orderFactor * (0.78 + 0.22 * compactness));
    const mergedSpans = mergeSpans(
      chosen.map((item) => ({ start: item.hit.start, end: item.hit.end })),
    );

    combined.push({
      start: minStart,
      end: maxEnd,
      score,
      spans: mergedSpans,
    });
  }

  combined.sort((left, right) => left.start - right.start || right.score - left.score);
  return dedupeOverlappingHits(combined).slice(0, maxHits);
}

function findRegexRowHits(text: string, regex: RegExp, maxHits: number): InternalSpanHit[] {
  const hits: InternalSpanHit[] = [];
  regex.lastIndex = 0;
  let guard = 0;
  const maxIterations = maxHits + 256;

  for (
    let match = regex.exec(text);
    match !== null && hits.length < maxHits;
    match = regex.exec(text)
  ) {
    guard += 1;
    if (guard > maxIterations) break;
    const matched = match[0];
    if (matched.length === 0) {
      regex.lastIndex += 1;
      if (regex.lastIndex > text.length) break;
      continue;
    }
    hits.push({
      start: match.index,
      end: match.index + matched.length,
      score: 1,
    });
  }
  return hits;
}

function executeRowSearch(
  rows: ReadonlyArray<ChatSearchableRow>,
  query: string,
  options: {
    readonly mode: ChatLocalSearchMode;
    readonly caseSensitive: boolean;
    readonly source: "rendered" | "markdown";
    readonly maxMatches: number;
    readonly compiledRegex: RegExp | null;
  },
): { readonly matches: ChatLocalSearchMatch[]; readonly truncated: boolean } {
  const matches: ChatLocalSearchMatch[] = [];
  let truncated = false;
  const foldedExact = options.caseSensitive ? query : query.toLowerCase();

  const startedAt = typeof performance !== "undefined" ? performance.now() : 0;
  for (const row of rows) {
    if (matches.length >= options.maxMatches) {
      truncated = true;
      break;
    }
    if (options.mode === "regex" && startedAt > 0 && performance.now() - startedAt > 120) {
      truncated = true;
      break;
    }
    const text =
      options.source === "markdown"
        ? row.rawText
        : (row.renderedText ?? projectMarkdownToSearchText(row.rawText));
    if (text.length === 0) continue;

    const remaining = options.maxMatches - matches.length;
    let hits: InternalSpanHit[];
    if (options.mode === "regex" && options.compiledRegex !== null) {
      hits = findRegexRowHits(text, options.compiledRegex, remaining + 1);
    } else if (options.mode === "exact") {
      const foldedText = options.caseSensitive ? text : text.toLowerCase();
      hits = findExactSubstringHits(text, foldedText, foldedExact, remaining + 1);
    } else {
      hits = findFuzzyRowHits(text, query, options.caseSensitive, remaining + 1);
    }

    if (hits.length > remaining) {
      hits = hits.slice(0, remaining);
      truncated = true;
    }

    for (let i = 0; i < hits.length; i += 1) {
      const hit = hits[i]!;
      const spanEntries = (hit.spans ?? [{ start: hit.start, end: hit.end }]).map((span) => ({
        start: span.start,
        end: span.end,
        text: text.slice(span.start, span.end),
      }));
      matches.push({
        id: `${row.rowId}:${options.source}:${hit.start}:${hit.end}:${i}`,
        rowIndex: row.rowIndex,
        rowId: row.rowId,
        rowKind: row.kind,
        matchIndexInRow: i,
        source: options.source,
        start: hit.start,
        end: hit.end,
        matchedText: text.slice(hit.start, hit.end),
        spans: spanEntries,
        score: hit.score,
        snippet: buildChatSearchSnippet(text, hit.start, hit.end),
      });
    }
  }

  return { matches, truncated };
}

/**
 * Searches a chat's timeline rows locally using fuzzy (default), exact, or regex
 * matching across either rendered visible prose or raw Markdown source.
 */
export function searchChatRows(
  rows: ReadonlyArray<ChatSearchableRow>,
  rawQuery: string,
  options: ChatLocalSearchOptions,
): ChatLocalSearchResult {
  const query = rawQuery.slice(0, MAX_CHAT_LOCAL_SEARCH_QUERY_LENGTH);
  if (query.trim().length === 0 || rows.length === 0) {
    return {
      matches: [],
      truncated: false,
      invalidRegexMessage: null,
      rawMarkdownFallbackCount: 0,
    };
  }

  let compiledRegex: RegExp | null = null;
  if (options.mode === "regex") {
    try {
      compiledRegex = new RegExp(query, options.caseSensitive ? "gu" : "giu");
    } catch (error) {
      return {
        matches: [],
        truncated: false,
        invalidRegexMessage: error instanceof Error ? error.message : "Invalid regular expression",
        rawMarkdownFallbackCount: 0,
      };
    }
  }

  const maxMatches = options.maxMatches ?? MAX_CHAT_LOCAL_SEARCH_MATCHES;
  const source: "rendered" | "markdown" = options.markdownSource ? "markdown" : "rendered";
  const primary = executeRowSearch(rows, query, {
    mode: options.mode,
    caseSensitive: options.caseSensitive,
    source,
    maxMatches,
    compiledRegex,
  });

  // If rendered search found nothing, probe raw Markdown source so the UI can
  // offer a one-click jump into Markdown syntax search (e.g. `##`, `**`, URLs).
  let rawMarkdownFallbackCount = 0;
  if (!options.markdownSource && primary.matches.length === 0) {
    const fallback = executeRowSearch(rows, query, {
      mode: options.mode,
      caseSensitive: options.caseSensitive,
      source: "markdown",
      maxMatches: 99,
      compiledRegex,
    });
    rawMarkdownFallbackCount = fallback.matches.length;
  }

  return {
    matches: primary.matches,
    truncated: primary.truncated,
    invalidRegexMessage: null,
    rawMarkdownFallbackCount,
  };
}

/**
 * Picks the initial match index when a query produces results: chooses the
 * highest-scoring match, breaking ties in favor of the most recent match in
 * the chat (closest to where the user is actively reading).
 */
export function pickInitialChatSearchMatchIndex(
  matches: ReadonlyArray<ChatLocalSearchMatch>,
): number {
  if (matches.length === 0) return -1;
  let bestIdx = matches.length - 1;
  let bestScore = matches[bestIdx]!.score;
  for (let i = matches.length - 2; i >= 0; i -= 1) {
    if (matches[i]!.score > bestScore + 0.02) {
      bestScore = matches[i]!.score;
      bestIdx = i;
    }
  }
  return bestIdx;
}

/** Wraps match navigation cleanly forward (`+1`) or backward (`-1`). */
export function stepChatSearchMatchIndex(
  currentIndex: number,
  matchCount: number,
  delta: 1 | -1,
): number {
  if (matchCount <= 0) return -1;
  if (currentIndex < 0 || currentIndex >= matchCount) {
    return delta > 0 ? 0 : matchCount - 1;
  }
  return (currentIndex + delta + matchCount) % matchCount;
}
