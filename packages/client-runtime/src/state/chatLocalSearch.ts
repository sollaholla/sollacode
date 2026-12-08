import { redactEndpointHost } from "@t3tools/shared/endpointRedaction";
import {
  extractInlineSensitiveSegments,
  formatRedactedSensitivePlaceholder,
  isSensitiveRemoteUrl,
} from "@t3tools/shared/sensitiveTextRedaction";

export const MAX_CHAT_LOCAL_SEARCH_QUERY_LENGTH = 200;
export const MAX_CHAT_LOCAL_SEARCH_MATCHES = 2_000;
const MAX_MULTI_TOKEN_QUERY_TOKENS = 10;
const MAX_MULTI_TOKEN_WINDOW_CHARS = 160;
const MAX_SUBSEQUENCE_TOKEN_LENGTH = 80;
const SNIPPET_MAX_CHARS = 96;
const SNIPPET_MAX_LEAD_CHARS = 20;
const MARKDOWN_PROJECTION_CACHE_LIMIT = 512;
const REGEX_TIME_BUDGET_MS = 120;
const MAX_REGEX_REPETITION_BOUND = 50;
const MAX_REGEX_UNBOUNDED_QUANTIFIERS = 4;
const MAX_REGEX_WILDCARD_UNBOUNDED_QUANTIFIERS = 2;
const SNIPPET_URL_ENDPOINT_RE = /\b(?:https?|wss?):\/\/[^\s<>()"'`[\]]+/gi;
const SIGNED_ASSET_PATH_RE = /\/api\/assets\//i;
const HOST_RELATIVE_SIGNED_ASSET_RE =
  /(?:\/api\/relay\/[^/\s<>()"'`[\]]+)?\/api\/assets\/[^\s<>()"'`[\]?#]+(?:[?#][^\s<>()"'`[\]]*)?/gi;

const markdownProjectionCache = new Map<string, string>();

/**
 * Lowercases text while strictly preserving 1-to-1 UTF-16 code unit offsets
 * (so characters like `İ` whose standard `.toLowerCase()` expands to 2 code
 * units never shift match start/end indices).
 */
export function foldTextPreservingLength(text: string): string {
  const lower = text.toLowerCase();
  if (lower.length === text.length) return lower;
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    const folded = ch.toLowerCase();
    out += folded.length === 1 ? folded : (folded[0] ?? ch);
  }
  return out;
}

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

function isTableDelimiterLine(rawLine: string): boolean {
  let hasDash = false;
  let hasPipe = false;
  let dashRun = 0;
  let maxDashRun = 0;
  for (let i = 0; i < rawLine.length; i += 1) {
    const ch = rawLine[i]!;
    if (ch === "-") {
      hasDash = true;
      dashRun += 1;
      if (dashRun > maxDashRun) maxDashRun = dashRun;
      continue;
    }
    dashRun = 0;
    if (ch === "|") {
      hasPipe = true;
      continue;
    }
    if (ch === ":" || ch === " " || ch === "\t" || ch === "\r") continue;
    return false;
  }
  return hasDash && hasPipe && maxDashRun >= 1;
}

function buildMatchingUrlParenMap(line: string): ReadonlyMap<number, number> {
  const map = new Map<number, number>();
  const stack: number[] = [];
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === "(") {
      stack.push(i);
    } else if (ch === ")" && stack.length > 0) {
      map.set(stack.pop()!, i);
    }
  }
  return map;
}

/**
 * Strips common Markdown syntax into a clean visible-text projection matching
 * what `ChatMarkdown` renders, while keeping code contents, headings, list
 * items, table cells, and link labels intact. Strictly linear O(n).
 */
export function projectMarkdownToSearchText(markdown: string): string {
  if (markdown.length === 0) return "";
  const cached = markdownProjectionCache.get(markdown);
  if (cached !== undefined) {
    markdownProjectionCache.delete(markdown);
    markdownProjectionCache.set(markdown, cached);
    return cached;
  }

  const lines = markdown.split("\n");
  const strippedLines = lines.map(() => "");
  const inFenceFlags = new Uint8Array(lines.length);
  const skipLineFlags = new Uint8Array(lines.length);
  const tableRowFlags = new Uint8Array(lines.length);
  const tableDelimiterFlags = new Uint8Array(lines.length);

  let inFence: { readonly marker: string; readonly length: number } | null = null;
  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i]!;
    const trimmed = rawLine.trimStart();
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceMatch) {
      const markerChar = fenceMatch[1]![0]!;
      const markerLen = fenceMatch[1]!.length;
      if (inFence === null) {
        inFence = { marker: markerChar, length: markerLen };
        skipLineFlags[i] = 1;
        continue;
      }
      if (
        inFence.marker === markerChar &&
        markerLen >= inFence.length &&
        trimmed.slice(markerLen).trim().length === 0
      ) {
        inFence = null;
        skipLineFlags[i] = 1;
        continue;
      }
    }

    if (inFence !== null) {
      inFenceFlags[i] = 1;
      strippedLines[i] = rawLine;
      continue;
    }

    if (isThematicBreakLine(rawLine)) {
      skipLineFlags[i] = 1;
      continue;
    }

    const unquoted = rawLine.replace(/^\s{0,3}(?:>\s?)+/, "");
    if (isTableDelimiterLine(unquoted)) {
      skipLineFlags[i] = 1;
      tableDelimiterFlags[i] = 1;
      if (i > 0 && inFenceFlags[i - 1] === 0 && skipLineFlags[i - 1] === 0) {
        const headerLine = strippedLines[i - 1] ?? "";
        if (headerLine.includes("|")) {
          tableRowFlags[i - 1] = 1;
        }
      }
      continue;
    }

    strippedLines[i] = unquoted;
    if (i > 0 && (tableRowFlags[i - 1] === 1 || tableDelimiterFlags[i - 1] === 1)) {
      if (unquoted.trim().length > 0 && unquoted.includes("|")) {
        tableRowFlags[i] = 1;
      }
    }
  }

  const out: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (skipLineFlags[i] === 1) continue;
    if (inFenceFlags[i] === 1) {
      out.push(strippedLines[i]!);
      continue;
    }
    let line = strippedLines[i]!;
    if (tableRowFlags[i] === 1) {
      line = stripInlineMarkdown(line, 0, true).trim();
    } else {
      // Strip ATX headings (`### Title ###`).
      const headingMatch = /^\s{0,3}#{1,6}\s+/.exec(line);
      if (headingMatch) {
        line = stripTrailingAtxHashes(line.slice(headingMatch[0].length));
      }
      // Strip task-list / bullet / ordered list markers.
      line = line.replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, "");
      // Strip inline syntax cleanly in strict linear time.
      line = stripInlineMarkdown(line, 0, false);
    }
    out.push(line);
  }

  const projected = out.join("\n");
  if (markdownProjectionCache.size >= MARKDOWN_PROJECTION_CACHE_LIMIT) {
    const oldestKey = markdownProjectionCache.keys().next().value;
    if (oldestKey !== undefined) {
      markdownProjectionCache.delete(oldestKey);
    }
  }
  markdownProjectionCache.set(markdown, projected);
  return projected;
}

function stripInlineMarkdown(line: string, depth: number, stripTablePipes: boolean): string {
  if (depth >= 4 || line.length === 0) return line;
  let result = "";
  let index = 0;
  const len = line.length;
  const parenMap = line.includes("](") ? buildMatchingUrlParenMap(line) : null;
  let nextCloseBracket = -2;
  const unclosedTicks = new Set<number>();
  const unclosedDouble = new Set<string>();
  const unclosedSingle = new Set<string>();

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
      if (!unclosedTicks.has(ticks)) {
        const delimiter = "`".repeat(ticks);
        const close = line.indexOf(delimiter, index + ticks);
        if (close !== -1) {
          result += line.slice(index + ticks, close);
          index = close + ticks;
          continue;
        }
        unclosedTicks.add(ticks);
      }
    }

    // GFM table cell delimiter outside inline code spans
    if (stripTablePipes && ch === "|") {
      if (result.length > 0 && !result.endsWith(" ")) {
        result += " ";
      }
      index += 1;
      while (index < len && (line[index] === " " || line[index] === "\t")) index += 1;
      continue;
    }

    // Image `![alt](url)` or link `[label](url)`
    if (
      nextCloseBracket !== -1 &&
      parenMap !== null &&
      ((ch === "!" && line[index + 1] === "[") || ch === "[")
    ) {
      const labelStart = ch === "!" ? index + 2 : index + 1;
      if (nextCloseBracket < labelStart) {
        nextCloseBracket = line.indexOf("]", labelStart);
      }
      const labelEnd = nextCloseBracket;
      if (labelEnd !== -1 && line[labelEnd + 1] === "(") {
        const urlEnd = parenMap.get(labelEnd + 1) ?? -1;
        if (urlEnd !== -1) {
          const label = line.slice(labelStart, labelEnd);
          result += stripInlineMarkdown(label, depth + 1, false);
          index = urlEnd + 1;
          continue;
        }
      }
    }

    // Double markers: `**`, `__`, `~~`
    if (
      (ch === "*" || ch === "_" || ch === "~") &&
      index + 1 < len &&
      line[index + 1] === ch &&
      !unclosedDouble.has(ch)
    ) {
      const close = line.indexOf(ch + ch, index + 2);
      if (close === -1) {
        unclosedDouble.add(ch);
      } else if (close > index + 2) {
        const prevChar = index > 0 ? line[index - 1]! : " ";
        const nextAfterClose = close + 2 < len ? line[close + 2]! : " ";
        const isSnakeCase = ch === "_" && /\w/.test(prevChar) && /\w/.test(nextAfterClose);
        if (!isSnakeCase) {
          result += stripInlineMarkdown(line.slice(index + 2, close), depth + 1, stripTablePipes);
          index = close + 2;
          continue;
        }
      }
    }

    // Single emphasis markers `*text*` or `_text_` (never break snake_case)
    if ((ch === "*" || ch === "_") && !unclosedSingle.has(ch)) {
      const prevChar = index > 0 ? line[index - 1]! : " ";
      const nextChar = index + 1 < len ? line[index + 1]! : " ";
      const canOpen =
        nextChar !== " " && nextChar !== "\t" && (ch === "*" || !/[A-Za-z0-9]/.test(prevChar));
      if (canOpen) {
        const close = line.indexOf(ch, index + 1);
        if (close === -1) {
          unclosedSingle.add(ch);
        } else if (close > index + 1) {
          const beforeClose = line[close - 1]!;
          const afterClose = close + 1 < len ? line[close + 1]! : " ";
          const canClose =
            beforeClose !== " " &&
            beforeClose !== "\t" &&
            (ch === "*" || !/[A-Za-z0-9]/.test(afterClose));
          if (canClose) {
            result += stripInlineMarkdown(line.slice(index + 1, close), depth + 1, stripTablePipes);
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

/**
 * Redacts all sensitive URLs (credentials, private hosts, IPs, localhost, signed
 * asset paths) and inline PII (emails, IPv4, IPv6, private hostnames) across an
 * entire line BEFORE truncation, while preserving exact `[relStart, relEnd]`
 * highlight offsets even when Unicode surrogate pairs or URLs change string length.
 */
function redactLinePreservingOffsets(
  rawLine: string,
  relStart: number,
  relEnd: number,
): { readonly line: string; readonly start: number; readonly end: number } {
  // Fast path: emails require `@`, IPv6/URLs require `:`, IPv4/private hosts require `.`,
  // and host-relative signed asset links contain `/api/assets/`.
  if (
    !rawLine.includes("@") &&
    !rawLine.includes(":") &&
    !rawLine.includes(".") &&
    !SIGNED_ASSET_PATH_RE.test(rawLine)
  ) {
    return { line: rawLine, start: relStart, end: relEnd };
  }
  const replacements: Array<{
    readonly start: number;
    readonly end: number;
    readonly replacement: string;
  }> = [];

  // 1a. Full sensitive URLs (credentials, localhost, private hosts, IPs, signed assets).
  const coveredSpans: Array<{ readonly start: number; readonly end: number }> = [];
  SNIPPET_URL_ENDPOINT_RE.lastIndex = 0;
  for (
    let match = SNIPPET_URL_ENDPOINT_RE.exec(rawLine);
    match !== null;
    match = SNIPPET_URL_ENDPOINT_RE.exec(rawLine)
  ) {
    const rawUrl = match[0];
    if (isSensitiveRemoteUrl(rawUrl) || SIGNED_ASSET_PATH_RE.test(rawUrl)) {
      const start = match.index;
      const end = start + rawUrl.length;
      coveredSpans.push({ start, end });
      replacements.push({ start, end, replacement: redactEndpointHost(rawUrl) });
    }
  }

  // 1b. Host-relative signed asset paths (`/api/assets/<token>` or `/api/relay/<env>/api/assets/<token>`).
  if (SIGNED_ASSET_PATH_RE.test(rawLine)) {
    HOST_RELATIVE_SIGNED_ASSET_RE.lastIndex = 0;
    for (
      let match = HOST_RELATIVE_SIGNED_ASSET_RE.exec(rawLine);
      match !== null;
      match = HOST_RELATIVE_SIGNED_ASSET_RE.exec(rawLine)
    ) {
      const start = match.index;
      const end = start + match[0].length;
      const overlapsUrl = coveredSpans.some((span) => start < span.end && end > span.start);
      if (overlapsUrl) continue;
      coveredSpans.push({ start, end });
      replacements.push({ start, end, replacement: redactEndpointHost(match[0]) });
    }
  }

  coveredSpans.sort((a, b) => a.start - b.start);

  // 2. Inline emails, IPv4, IPv6, and private hostnames outside already-redacted URLs/assets.
  const scanGap = (gapStart: number, gapEnd: number) => {
    if (gapEnd <= gapStart) return;
    const slice = rawLine.slice(gapStart, gapEnd);
    const segments = extractInlineSensitiveSegments(slice);
    let offset = gapStart;
    for (const segment of segments) {
      if (segment.sensitive) {
        replacements.push({
          start: offset,
          end: offset + segment.text.length,
          replacement: formatRedactedSensitivePlaceholder(segment.text),
        });
      }
      offset += segment.text.length;
    }
  };

  let scanCursor = 0;
  for (const span of coveredSpans) {
    if (span.start > scanCursor) {
      scanGap(scanCursor, span.start);
    }
    scanCursor = Math.max(scanCursor, span.end);
  }
  scanGap(scanCursor, rawLine.length);

  if (replacements.length === 0) {
    return { line: rawLine, start: relStart, end: relEnd };
  }

  replacements.sort((a, b) => a.start - b.start);

  let out = "";
  let rawCursor = 0;
  let mappedStart: number | null = null;
  let mappedEnd: number | null = null;

  for (const rep of replacements) {
    if (rep.start < rawCursor) continue;
    const gapStartOut = out.length;
    if (rep.start > rawCursor) {
      if (mappedStart === null && relStart >= rawCursor && relStart <= rep.start) {
        mappedStart = gapStartOut + (relStart - rawCursor);
      }
      if (mappedEnd === null && relEnd >= rawCursor && relEnd <= rep.start) {
        mappedEnd = gapStartOut + (relEnd - rawCursor);
      }
      out += rawLine.slice(rawCursor, rep.start);
    }

    const repStartOut = out.length;
    const repEndOut = repStartOut + rep.replacement.length;
    if (mappedStart === null && relStart >= rep.start && relStart < rep.end) {
      mappedStart = repStartOut;
    }
    if (mappedEnd === null && relEnd > rep.start && relEnd <= rep.end) {
      mappedEnd = repEndOut;
    } else if (mappedEnd === null && relEnd === rep.start) {
      mappedEnd = repStartOut;
    }
    out += rep.replacement;
    rawCursor = rep.end;
  }

  const tailStartOut = out.length;
  if (rawCursor < rawLine.length) {
    if (mappedStart === null && relStart >= rawCursor) {
      mappedStart = tailStartOut + (relStart - rawCursor);
    }
    if (mappedEnd === null && relEnd >= rawCursor) {
      mappedEnd = tailStartOut + (relEnd - rawCursor);
    }
    out += rawLine.slice(rawCursor);
  }

  const finalStart = Math.max(0, Math.min(mappedStart ?? out.length, out.length));
  const finalEnd = Math.max(finalStart, Math.min(mappedEnd ?? finalStart, out.length));
  return { line: out, start: finalStart, end: finalEnd };
}

function adjustStartOffLowSurrogate(text: string, index: number, maxIndex: number): number {
  if (index > 0 && index < text.length) {
    const code = text.charCodeAt(index);
    if (code >= 0xdc00 && code <= 0xdfff && index + 1 <= maxIndex) {
      return index + 1;
    }
  }
  return index;
}

function adjustEndOffHighSurrogate(text: string, index: number, minIndex: number): number {
  if (index > minIndex && index > 0 && index < text.length) {
    const code = text.charCodeAt(index - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      return index - 1;
    }
  }
  return index;
}

/** Builds a bounded, PII-redacted single-line preview snippet with 1-based line number. */
export function buildChatSearchSnippet(
  text: string,
  start: number,
  end: number,
  precomputedLineNumber?: number,
): ChatLocalSearchSnippet {
  const safeStart = Math.max(0, Math.min(start, text.length));
  const safeEnd = Math.max(safeStart, Math.min(end, text.length));
  let lineNumber = precomputedLineNumber ?? 1;
  if (precomputedLineNumber === undefined) {
    for (let i = 0; i < safeStart; i += 1) {
      if (text.charCodeAt(i) === 10) lineNumber += 1;
    }
  }
  const lineStart = text.lastIndexOf("\n", Math.max(0, safeStart - 1)) + 1;
  const nextNewline = text.indexOf("\n", safeStart);
  const lineEnd = nextNewline === -1 ? text.length : nextNewline;
  const clampedMatchEnd = Math.min(safeEnd, lineEnd);

  const rawLine = text.slice(lineStart, lineEnd);
  const rawRelStart = safeStart - lineStart;
  const rawRelEnd = Math.max(rawRelStart, clampedMatchEnd - lineStart);
  const redacted = redactLinePreservingOffsets(rawLine, rawRelStart, rawRelEnd);
  const safeLine = redacted.line;
  const relStart = redacted.start;
  const relEnd = redacted.end;

  if (safeLine.length <= SNIPPET_MAX_CHARS && relStart <= SNIPPET_MAX_LEAD_CHARS) {
    return {
      lineNumber,
      before: safeLine.slice(0, relStart),
      match: safeLine.slice(relStart, relEnd),
      after: safeLine.slice(relEnd),
    };
  }

  const matchLen = relEnd - relStart;
  const remaining = Math.max(20, SNIPPET_MAX_CHARS - Math.min(matchLen, 60));
  const lead = Math.min(SNIPPET_MAX_LEAD_CHARS, Math.floor(remaining * 0.35));
  const rawWinStart = Math.max(0, relStart - lead);
  const rawWinEnd = Math.min(safeLine.length, Math.max(relEnd, rawWinStart + SNIPPET_MAX_CHARS));
  const adjustedStart = adjustStartOffLowSurrogate(safeLine, rawWinStart, relStart);
  const winEnd = adjustEndOffHighSurrogate(safeLine, rawWinEnd, relEnd);

  const prefix = adjustedStart > 0 ? "…" : "";
  const suffix = winEnd < safeLine.length ? "…" : "";
  const matchSliceEnd = Math.min(relEnd, winEnd);
  return {
    lineNumber,
    before: `${prefix}${safeLine.slice(adjustedStart, relStart)}`,
    match: safeLine.slice(relStart, matchSliceEnd),
    after: `${safeLine.slice(matchSliceEnd, winEnd)}${suffix}`,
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
      folded: caseSensitive ? raw : foldTextPreservingLength(raw),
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
              folded: caseSensitive ? part : foldTextPreservingLength(part),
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
          folded: caseSensitive ? tail : foldTextPreservingLength(tail),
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
  const foldedToken = caseSensitive ? token : foldTextPreservingLength(token);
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
        // Typo-tolerant prefix match covering substituted, missing, AND extra letters
        // (e.g. `mispell` -> `misspelling`, `auuthent` -> `authentication`).
        const prefixBudget = Math.max(1, maxEdits - 1);
        const prefixLengths = [qLen - 1, qLen, Math.min(wLen, qLen + 1)];
        for (const pLen of prefixLengths) {
          if (pLen < 3 || pLen > wLen) continue;
          const d = damerauLevenshteinBounded(
            foldedToken,
            word.folded.slice(0, pLen),
            prefixBudget,
          );
          if (d < distance && d <= prefixBudget) {
            distance = d;
            matchEnd = word.start + pLen;
          }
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

      const foldedIdent = caseSensitive ? ident : foldTextPreservingLength(ident);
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
  const foldedText = caseSensitive ? text : foldTextPreservingLength(text);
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
  const foldedPhrase = caseSensitive ? trimmed : foldTextPreservingLength(trimmed);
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

type RegexAtomKind =
  | { readonly kind: "literal"; readonly char: string }
  | { readonly kind: "digit" }
  | { readonly kind: "space" }
  | { readonly kind: "word" }
  | { readonly kind: "wildcard" }
  | { readonly kind: "other" };

function areRegexAtomsProvablyDisjoint(a: RegexAtomKind, b: RegexAtomKind): boolean {
  if (a.kind === "literal" && b.kind === "literal") {
    return a.char.toLowerCase() !== b.char.toLowerCase();
  }
  if (
    (a.kind === "space" && (b.kind === "word" || b.kind === "digit")) ||
    (b.kind === "space" && (a.kind === "word" || a.kind === "digit"))
  ) {
    return true;
  }
  if (a.kind === "literal" && b.kind === "space") return !/\s/.test(a.char);
  if (b.kind === "literal" && a.kind === "space") return !/\s/.test(b.char);
  if (a.kind === "literal" && b.kind === "digit") return !/[0-9]/.test(a.char);
  if (b.kind === "literal" && a.kind === "digit") return !/[0-9]/.test(b.char);
  return false;
}

/**
 * Linear-time static ReDoS guard for interactive chat regex search.
 * Rejects backreferences, nested/variable-length/alternation repeating quantifiers
 * (including nested groups like `((a|aa))+` or optional-in-repeat `(a?a)+`),
 * lookaround repetitions, adjacent overlapping unbounded quantifiers (`.*.*`,
 * `a+a+`), and excessive unbounded quantifier chains before `new RegExp()` runs.
 */
function validateSafeSearchRegex(pattern: string): string | null {
  interface GroupFrame {
    hasRepeating: boolean;
    hasVariableLength: boolean;
    hasAlternation: boolean;
    isLookaround: boolean;
    prevUnboundedAtom: RegexAtomKind | null;
  }
  const stack: GroupFrame[] = [
    {
      hasRepeating: false,
      hasVariableLength: false,
      hasAlternation: false,
      isLookaround: false,
      prevUnboundedAtom: null,
    },
  ];
  let inCharClass = false;
  let charClassNegated = false;
  let lastClosedGroup: GroupFrame | null = null;
  let lastWasQuantifier = false;
  let lastAtom: RegexAtomKind | null = null;
  let totalUnbounded = 0;
  let wildcardUnbounded = 0;

  const parseQuantifier = (
    pos: number,
  ): {
    readonly end: number;
    readonly repeating: boolean;
    readonly variableLength: boolean;
    readonly unbounded: boolean;
    readonly invalidBound: boolean;
  } | null => {
    const ch = pattern[pos];
    if (ch === "*" || ch === "+") {
      const end = pattern[pos + 1] === "?" ? pos + 2 : pos + 1;
      return {
        end,
        repeating: true,
        variableLength: true,
        unbounded: true,
        invalidBound: false,
      };
    }
    if (ch === "?") {
      const end = pattern[pos + 1] === "?" ? pos + 2 : pos + 1;
      return {
        end,
        repeating: false,
        variableLength: true,
        unbounded: false,
        invalidBound: false,
      };
    }
    if (ch === "{") {
      const match = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(pos));
      if (!match) return null;
      const min = Number(match[1]);
      const maxStr = match[2];
      const max = maxStr === undefined ? min : maxStr === "" ? Infinity : Number(maxStr);
      const invalidBound =
        min > MAX_REGEX_REPETITION_BOUND ||
        (Number.isFinite(max) && max > MAX_REGEX_REPETITION_BOUND) ||
        max < min;
      const repeating = max > 1;
      const variableLength = max !== min;
      const unbounded = !Number.isFinite(max) || max - min >= 10;
      const after = pos + match[0].length;
      const end = pattern[after] === "?" ? after + 1 : after;
      return { end, repeating, variableLength, unbounded, invalidBound };
    }
    return null;
  };

  const isOptionalNextQuantifier = (pos: number): boolean => {
    const ch = pattern[pos];
    return ch === "?" || ch === "*" || pattern.startsWith("{0,", pos);
  };

  const currentFrame = () => stack[stack.length - 1]!;

  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === "\\") {
      const next = pattern[i + 1];
      if (!inCharClass && next !== undefined && ((next >= "1" && next <= "9") || next === "k")) {
        return "Backreferences are not supported in chat regex search";
      }
      i += 1;
      if (!inCharClass) {
        lastClosedGroup = null;
        lastWasQuantifier = false;
        if (next === "d") lastAtom = { kind: "digit" };
        else if (next === "s") lastAtom = { kind: "space" };
        else if (next === "w") lastAtom = { kind: "word" };
        else if (next === "D" || next === "S" || next === "W") lastAtom = { kind: "wildcard" };
        else if (next === "b" || next === "B") {
          // Zero-width boundary assertions do not separate adjacent unbounded quantifiers.
          lastAtom = null;
        } else {
          lastAtom = next !== undefined ? { kind: "literal", char: next } : { kind: "other" };
        }
        // Only non-zero-width required atoms break adjacency unless followed by `?`/`*`/`{0,...}`.
        if (lastAtom !== null) {
          const nextQ = parseQuantifier(i + 1);
          const isOptional = nextQ !== null && isOptionalNextQuantifier(i + 1);
          const isUnbounded = nextQ !== null && nextQ.unbounded;
          if (!isOptional && !isUnbounded) {
            currentFrame().prevUnboundedAtom = null;
          }
        }
      }
      continue;
    }

    if (inCharClass) {
      if (ch === "]") {
        inCharClass = false;
        lastClosedGroup = null;
        lastWasQuantifier = false;
        lastAtom = charClassNegated ? { kind: "wildcard" } : { kind: "other" };
        const nextQ = parseQuantifier(i + 1);
        const isOptional = nextQ !== null && isOptionalNextQuantifier(i + 1);
        const isUnbounded = nextQ !== null && nextQ.unbounded;
        if (!isOptional && !isUnbounded) {
          currentFrame().prevUnboundedAtom = null;
        }
      }
      continue;
    }

    if (ch === "[") {
      inCharClass = true;
      charClassNegated = pattern[i + 1] === "^";
      lastClosedGroup = null;
      lastWasQuantifier = false;
      lastAtom = null;
      continue;
    }

    if (ch === "(") {
      let isLookaround = false;
      if (pattern[i + 1] === "?") {
        const prefix = pattern.slice(i + 2, i + 4);
        if (
          prefix.startsWith("=") ||
          prefix.startsWith("!") ||
          prefix === "<=" ||
          prefix === "<!"
        ) {
          isLookaround = true;
        }
      }
      stack.push({
        hasRepeating: false,
        hasVariableLength: false,
        hasAlternation: false,
        isLookaround,
        prevUnboundedAtom: isLookaround ? null : currentFrame().prevUnboundedAtom,
      });
      lastClosedGroup = null;
      lastWasQuantifier = false;
      lastAtom = null;
      continue;
    }

    if (ch === ")") {
      if (stack.length > 1) {
        const closed = stack.pop()!;
        const parent = currentFrame();
        if (closed.hasRepeating) parent.hasRepeating = true;
        if (closed.hasVariableLength) parent.hasVariableLength = true;
        if (closed.hasAlternation) parent.hasAlternation = true;
        if (closed.prevUnboundedAtom !== null) {
          parent.prevUnboundedAtom = closed.prevUnboundedAtom;
        } else if (!closed.isLookaround) {
          const nextQ = parseQuantifier(i + 1);
          const isOptional = nextQ !== null && isOptionalNextQuantifier(i + 1);
          if (!isOptional && !closed.hasVariableLength) {
            parent.prevUnboundedAtom = null;
          }
        }
        lastClosedGroup = closed;
      } else {
        lastClosedGroup = null;
      }
      lastWasQuantifier = false;
      lastAtom = { kind: "other" };
      continue;
    }

    if (ch === "|") {
      const frame = currentFrame();
      frame.hasAlternation = true;
      frame.prevUnboundedAtom = null;
      lastClosedGroup = null;
      lastWasQuantifier = false;
      lastAtom = null;
      continue;
    }

    const quant = parseQuantifier(i);
    if (quant !== null) {
      if (quant.invalidBound) {
        return "Pattern repetition count is too large for chat regex search";
      }
      const frame = currentFrame();
      if (quant.variableLength) {
        frame.hasVariableLength = true;
      }
      if (quant.repeating) {
        if (lastWasQuantifier) {
          return "Pattern is too complex (nested quantifiers)";
        }
        if (
          lastClosedGroup !== null &&
          (lastClosedGroup.hasRepeating ||
            lastClosedGroup.hasVariableLength ||
            lastClosedGroup.hasAlternation)
        ) {
          return "Pattern is too complex (nested or ambiguous quantifiers)";
        }
        for (const ancestor of stack) {
          if (ancestor.isLookaround) {
            return "Pattern is too complex (repeating quantifier inside lookaround)";
          }
        }
        frame.hasRepeating = true;
      }
      if (quant.unbounded) {
        totalUnbounded += 1;
        const atom: RegexAtomKind = lastAtom ?? { kind: "other" };
        if (atom.kind === "wildcard") {
          wildcardUnbounded += 1;
        }
        if (
          totalUnbounded > MAX_REGEX_UNBOUNDED_QUANTIFIERS ||
          wildcardUnbounded > MAX_REGEX_WILDCARD_UNBOUNDED_QUANTIFIERS
        ) {
          return "Pattern is too complex (too many repeating wildcards or quantifiers)";
        }
        if (
          frame.prevUnboundedAtom !== null &&
          !areRegexAtomsProvablyDisjoint(frame.prevUnboundedAtom, atom)
        ) {
          return "Pattern is too complex (adjacent overlapping quantifiers)";
        }
        frame.prevUnboundedAtom = atom;
      }
      i = quant.end - 1;
      lastClosedGroup = null;
      lastWasQuantifier = true;
      continue;
    }

    // Anchors `^` / `$` are zero-width and do not break adjacency.
    if (ch === "^" || ch === "$") {
      lastClosedGroup = null;
      lastWasQuantifier = false;
      lastAtom = null;
      continue;
    }

    lastClosedGroup = null;
    lastWasQuantifier = false;
    lastAtom = ch === "." ? { kind: "wildcard" } : { kind: "literal", char: ch };
    const nextQ = parseQuantifier(i + 1);
    const isOptional = nextQ !== null && isOptionalNextQuantifier(i + 1);
    const isUnbounded = nextQ !== null && nextQ.unbounded;
    if (!isOptional && !isUnbounded) {
      currentFrame().prevUnboundedAtom = null;
    }
  }

  return null;
}

function findRegexRowHits(
  text: string,
  regex: RegExp,
  maxHits: number,
  deadlineMs: number,
): { readonly hits: InternalSpanHit[]; readonly timedOut: boolean } {
  const hits: InternalSpanHit[] = [];
  regex.lastIndex = 0;
  let guard = 0;
  let timedOut = false;
  const maxIterations = maxHits + 256;

  for (
    let match = regex.exec(text);
    match !== null && hits.length < maxHits;
    match = regex.exec(text)
  ) {
    guard += 1;
    if (guard > maxIterations) break;
    if (deadlineMs > 0 && (guard & 15) === 0 && performance.now() > deadlineMs) {
      timedOut = true;
      break;
    }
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
  return { hits, timedOut };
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
    readonly deadlineMs: number;
  },
): { readonly matches: ChatLocalSearchMatch[]; readonly truncated: boolean } {
  const matches: ChatLocalSearchMatch[] = [];
  let truncated = false;
  const foldedExact = options.caseSensitive ? query : foldTextPreservingLength(query);

  for (const row of rows) {
    if (matches.length >= options.maxMatches) {
      truncated = true;
      break;
    }
    if (options.deadlineMs > 0 && performance.now() > options.deadlineMs) {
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
      const regexResult = findRegexRowHits(
        text,
        options.compiledRegex,
        remaining + 1,
        options.deadlineMs,
      );
      hits = regexResult.hits;
      if (regexResult.timedOut) truncated = true;
    } else if (options.mode === "exact") {
      const foldedText = options.caseSensitive ? text : foldTextPreservingLength(text);
      hits = findExactSubstringHits(text, foldedText, foldedExact, remaining + 1);
    } else {
      hits = findFuzzyRowHits(text, query, options.caseSensitive, remaining + 1);
    }

    if (hits.length > remaining) {
      hits = hits.slice(0, remaining);
      truncated = true;
    }

    // Track 1-based line numbers incrementally across sorted hits in O(N) total per row.
    let lineCursor = 0;
    let lineNumber = 1;
    for (let i = 0; i < hits.length; i += 1) {
      const hit = hits[i]!;
      const hitStart = Math.max(0, Math.min(hit.start, text.length));
      if (hitStart < lineCursor) {
        lineCursor = 0;
        lineNumber = 1;
      }
      while (lineCursor < hitStart) {
        if (text.charCodeAt(lineCursor) === 10) lineNumber += 1;
        lineCursor += 1;
      }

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
        snippet: buildChatSearchSnippet(text, hit.start, hit.end, lineNumber),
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
    const safetyError = validateSafeSearchRegex(query);
    if (safetyError !== null) {
      return {
        matches: [],
        truncated: false,
        invalidRegexMessage: safetyError,
        rawMarkdownFallbackCount: 0,
      };
    }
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

  const deadlineMs =
    options.mode === "regex" && typeof performance !== "undefined"
      ? performance.now() + REGEX_TIME_BUDGET_MS
      : 0;
  const maxMatches = options.maxMatches ?? MAX_CHAT_LOCAL_SEARCH_MATCHES;
  const source: "rendered" | "markdown" = options.markdownSource ? "markdown" : "rendered";
  const primary = executeRowSearch(rows, query, {
    mode: options.mode,
    caseSensitive: options.caseSensitive,
    source,
    maxMatches,
    compiledRegex,
    deadlineMs,
  });

  // If rendered search found nothing (and didn't exhaust time budget), probe raw
  // Markdown source so the UI can offer a one-click switch to MD mode.
  let rawMarkdownFallbackCount = 0;
  if (
    !options.markdownSource &&
    primary.matches.length === 0 &&
    !primary.truncated &&
    (deadlineMs === 0 || performance.now() < deadlineMs)
  ) {
    const fallback = executeRowSearch(rows, query, {
      mode: options.mode,
      caseSensitive: options.caseSensitive,
      source: "markdown",
      maxMatches: 99,
      compiledRegex,
      deadlineMs,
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
