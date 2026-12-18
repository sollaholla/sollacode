import { extractAgentStopSignoff } from "@t3tools/shared/agentMode";
import {
  isIncomingMessagesOrigin,
  parseIncomingMessagesText,
} from "@t3tools/shared/incomingMessagesDisplay";
import { unwrapProposedPlanBlocks } from "@t3tools/shared/proposedPlans";
import { hasChatSender, stripSenderIntroduction } from "@t3tools/shared/senderIntroduction";
import {
  extractInlineSensitiveSegments,
  findSensitiveEndpointSpans,
  formatRedactedSensitivePlaceholder,
  mayContainSensitiveText,
} from "@t3tools/shared/sensitiveTextRedaction";
import { parseSettingsUpdatePrompt } from "@t3tools/shared/settingsPrompt";
import { visibleAttachmentMessageText } from "@t3tools/shared/userMessagePresentation";

import { compileLinearRegex, type CompiledLinearRegex } from "./linearRegex.ts";

export const MAX_CHAT_LOCAL_SEARCH_QUERY_LENGTH = 200;
export const MAX_CHAT_LOCAL_SEARCH_MATCHES = 2_000;
const MAX_MULTI_TOKEN_QUERY_TOKENS = 10;
const MAX_MULTI_TOKEN_WINDOW_CHARS = 160;
const MAX_SUBSEQUENCE_TOKEN_LENGTH = 80;
const SNIPPET_MAX_CHARS = 96;
const SNIPPET_MAX_LEAD_CHARS = 18;
const MARKDOWN_PROJECTION_CACHE_LIMIT = 512;
const REGEX_TIME_BUDGET_MS = 120;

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
 * Strips server-authored Messages-bridge prompt scaffolding, chat-to-chat sender
 * self-introductions, synthetic settings-update prompt wrappers, and image-only
 * bootstrap prompts from user text so Web and Mobile local chat search index
 * only what the user actually sees.
 */
export function extractVisibleSearchableUserEnvelope(input: {
  readonly text: string;
  readonly senderThreadId?: string | null | undefined;
  readonly senderThreadTitle?: string | null | undefined;
  readonly hasImageAttachments?: boolean | undefined;
  readonly settingsUpdateDescription?: string | null | undefined;
}): string {
  if (input.settingsUpdateDescription && input.settingsUpdateDescription.trim().length > 0) {
    return input.settingsUpdateDescription.trim();
  }
  if (!input.senderThreadId) {
    const settingsUpdate = parseSettingsUpdatePrompt(input.text);
    if (settingsUpdate !== null) {
      return settingsUpdate.description;
    }
  }
  const incomingMessages = isIncomingMessagesOrigin(input)
    ? parseIncomingMessagesText(input.text)
    : null;
  const baseText =
    incomingMessages !== null
      ? incomingMessages.body
      : hasChatSender(input)
        ? stripSenderIntroduction(input.text)
        : input.text;
  return visibleAttachmentMessageText(baseText, Boolean(input.hasImageAttachments));
}

/**
 * Unwraps `<proposed_plan>` envelope tags and strips trailing `AGENT_STOP`
 * signoff control tokens from assistant text for local chat search parity.
 */
export function extractVisibleSearchableAssistantText(input: {
  readonly text: string;
  readonly streaming?: boolean | undefined;
}): string {
  const unwrapped = unwrapProposedPlanBlocks(input.text);
  return input.streaming ? unwrapped : extractAgentStopSignoff(unwrapped).text;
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

  let inFence: {
    readonly marker: string;
    readonly length: number;
    readonly quoteDepth: number;
  } | null = null;
  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i]!;
    let quoteDepth = 0;
    let unquoted = rawLine;
    const quoteMatch = /^\s{0,3}(?:>\s?)+/.exec(rawLine);
    if (quoteMatch) {
      for (let k = 0; k < quoteMatch[0].length; k += 1) {
        if (quoteMatch[0][k] === ">") quoteDepth += 1;
      }
      unquoted = rawLine.slice(quoteMatch[0].length);
    }

    if (inFence !== null && quoteDepth < inFence.quoteDepth) {
      inFence = null;
    }

    const fenceCandidate =
      inFence !== null ? (inFence.quoteDepth > 0 ? unquoted : rawLine) : unquoted;
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(fenceCandidate);
    if (fenceMatch) {
      const markerChar = fenceMatch[1]![0]!;
      const markerLen = fenceMatch[1]!.length;
      const info = fenceCandidate.slice(fenceMatch[0].length);
      if (inFence === null) {
        // CommonMark §4.5: backtick code fence info strings cannot contain backticks
        // (so standalone inline code spans like ```` ```inline code``` ```` stay inline).
        if (markerChar !== "`" || !info.includes("`")) {
          inFence = { marker: markerChar, length: markerLen, quoteDepth };
          skipLineFlags[i] = 1;
          continue;
        }
      } else if (
        inFence.marker === markerChar &&
        markerLen >= inFence.length &&
        info.trim().length === 0
      ) {
        inFence = null;
        skipLineFlags[i] = 1;
        continue;
      }
    }

    if (inFence !== null) {
      inFenceFlags[i] = 1;
      strippedLines[i] = inFence.quoteDepth > 0 ? unquoted : rawLine;
      continue;
    }

    if (isThematicBreakLine(rawLine)) {
      skipLineFlags[i] = 1;
      continue;
    }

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

function buildBacktickRunIndex(line: string): Map<number, number[]> {
  const indexByLen = new Map<number, number[]>();
  let i = 0;
  const len = line.length;
  while (i < len) {
    if (line[i] !== "`") {
      i += 1;
      continue;
    }
    const start = i;
    while (i < len && line[i] === "`") i += 1;
    const runLen = i - start;
    const positions = indexByLen.get(runLen);
    if (positions) {
      positions.push(start);
    } else {
      indexByLen.set(runLen, [start]);
    }
  }
  return indexByLen;
}

function stripInlineMarkdown(line: string, depth: number, stripTablePipes: boolean): string {
  if (depth >= 4 || line.length === 0) return line;
  let result = "";
  let index = 0;
  const len = line.length;
  const parenMap = line.includes("](") ? buildMatchingUrlParenMap(line) : null;
  const backtickRuns = line.includes("`") ? buildBacktickRunIndex(line) : null;
  const backtickCursors = backtickRuns !== null ? new Map<number, number>() : null;
  let nextCloseBracket = -2;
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

    // Inline code span: `` `code` `` -> `code` (exact CommonMark run-length matching in O(n))
    if (ch === "`") {
      let ticks = 1;
      while (index + ticks < len && line[index + ticks] === "`") ticks += 1;
      let close = -1;
      if (backtickRuns !== null && backtickCursors !== null) {
        const positions = backtickRuns.get(ticks);
        if (positions !== undefined) {
          let cursor = backtickCursors.get(ticks) ?? 0;
          while (cursor < positions.length && positions[cursor]! <= index) {
            cursor += 1;
          }
          backtickCursors.set(ticks, cursor);
          if (cursor < positions.length) {
            close = positions[cursor]!;
          }
        }
      }
      if (close !== -1) {
        result += line.slice(index + ticks, close);
        index = close + ticks;
        continue;
      }
      // Unclosed backtick run stays literal (CommonMark) and skips the full run in O(ticks).
      result += line.slice(index, index + ticks);
      index += ticks;
      continue;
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

    // Double markers: `**`, `__`, `~~` (and triple `***` / `___` bold+italic)
    if (
      (ch === "*" || ch === "_" || ch === "~") &&
      index + 1 < len &&
      line[index + 1] === ch &&
      !unclosedDouble.has(ch)
    ) {
      let close = line.indexOf(ch + ch, index + 2);
      if (close === -1) {
        unclosedDouble.add(ch);
      } else if (close > index + 2) {
        if (
          (ch === "*" || ch === "_") &&
          line[index + 2] === ch &&
          close + 2 < len &&
          line[close + 2] === ch &&
          close > index + 3
        ) {
          close += 1;
        }
        const prevChar = index > 0 ? line[index - 1]! : " ";
        const nextAfterClose = close + 2 < len ? line[close + 2]! : " ";
        const isSnakeCase =
          ch === "_" && (/[A-Za-z0-9_]/.test(prevChar) || /[A-Za-z0-9]/.test(nextAfterClose));
        if (!isSnakeCase) {
          result += stripInlineMarkdown(line.slice(index + 2, close), depth + 1, stripTablePipes);
          index = close + 2;
          continue;
        }
      }
    }

    // Single emphasis markers `*text*` or `_text_` (never break snake_case, while supporting `_foo_bar_`)
    if ((ch === "*" || ch === "_") && !unclosedSingle.has(ch)) {
      const prevChar = index > 0 ? line[index - 1]! : " ";
      const nextChar = index + 1 < len ? line[index + 1]! : " ";
      const canOpen =
        nextChar !== " " && nextChar !== "\t" && (ch === "*" || !/[A-Za-z0-9_]/.test(prevChar));
      if (canOpen) {
        if (ch === "*") {
          const close = line.indexOf(ch, index + 1);
          if (close === -1) {
            unclosedSingle.add(ch);
          } else if (close > index + 1) {
            const beforeClose = line[close - 1]!;
            if (beforeClose !== " " && beforeClose !== "\t") {
              result += stripInlineMarkdown(
                line.slice(index + 1, close),
                depth + 1,
                stripTablePipes,
              );
              index = close + 1;
              continue;
            }
          }
        } else {
          // Advance past intraword `_` delimiters (e.g. `_foo_bar_`) in strictly O(n) time:
          // either we jump `index` past `close`, or we mark `_` unclosed for the rest of the line.
          let searchFrom = index + 1;
          let validClose = -1;
          while (searchFrom < len) {
            const candidate = line.indexOf("_", searchFrom);
            if (candidate === -1) break;
            if (candidate > index + 1) {
              const beforeClose = line[candidate - 1]!;
              const afterClose = candidate + 1 < len ? line[candidate + 1]! : " ";
              if (beforeClose !== " " && beforeClose !== "\t" && !/[A-Za-z0-9_]/.test(afterClose)) {
                validClose = candidate;
                break;
              }
            }
            searchFrom = candidate + 1;
          }
          if (validClose === -1) {
            unclosedSingle.add("_");
          } else {
            result += stripInlineMarkdown(
              line.slice(index + 1, validClose),
              depth + 1,
              stripTablePipes,
            );
            index = validClose + 1;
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

interface LineRedactionSegment {
  readonly rawStart: number;
  readonly rawEnd: number;
  readonly outStart: number;
  readonly outEnd: number;
}

interface PreparedRedactedLine {
  readonly lineStart: number;
  readonly lineEnd: number;
  readonly safeLine: string;
  readonly segments: ReadonlyArray<LineRedactionSegment>;
}

/**
 * Redacts all sensitive URLs (credentials, private hosts, IPs, localhost, signed
 * asset paths) and inline PII (emails, IPv4, IPv6, private hostnames) across an
 * entire line ONCE, returning offset-mapping metadata so multiple hits on a long
 * line reuse the same redacted line in O(log R) instead of rescanning the line.
 */
function prepareRedactedLine(
  rawLine: string,
  lineStart: number,
  lineEnd: number,
): PreparedRedactedLine {
  if (!mayContainSensitiveText(rawLine)) {
    return { lineStart, lineEnd, safeLine: rawLine, segments: [] };
  }
  const replacements: Array<{
    readonly start: number;
    readonly end: number;
    readonly replacement: string;
  }> = [];

  // 1. Sensitive URLs (any scheme with credentials/private host/IP/localhost),
  //    SCP authorities, and host-relative `/api/assets/<token>` paths — also masking
  //    any inline emails/IPs/private hosts embedded inside the preserved path without
  //    re-parsing already-redacted endpoints (which would percent-encode `•••••`).
  const endpointSpans = findSensitiveEndpointSpans(rawLine);
  for (const span of endpointSpans) {
    const inlineSegments = extractInlineSensitiveSegments(span.replacement);
    const maskedReplacement = inlineSegments.some((segment) => segment.sensitive)
      ? inlineSegments
          .map((segment) =>
            segment.sensitive ? formatRedactedSensitivePlaceholder(segment.text) : segment.text,
          )
          .join("")
      : span.replacement;
    replacements.push({
      start: span.start,
      end: span.end,
      replacement: maskedReplacement,
    });
  }

  // 2. Inline emails, IPv4, IPv6, and private hostnames outside already-redacted endpoints.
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
  for (const span of endpointSpans) {
    if (span.start > scanCursor) {
      scanGap(scanCursor, span.start);
    }
    scanCursor = Math.max(scanCursor, span.end);
  }
  scanGap(scanCursor, rawLine.length);

  if (replacements.length === 0) {
    return { lineStart, lineEnd, safeLine: rawLine, segments: [] };
  }

  replacements.sort((a, b) => a.start - b.start);

  let out = "";
  let rawCursor = 0;
  const segments: LineRedactionSegment[] = [];

  for (const rep of replacements) {
    if (rep.start < rawCursor) continue;
    if (rep.start > rawCursor) {
      out += rawLine.slice(rawCursor, rep.start);
    }
    const outStart = out.length;
    const outEnd = outStart + rep.replacement.length;
    segments.push({ rawStart: rep.start, rawEnd: rep.end, outStart, outEnd });
    out += rep.replacement;
    rawCursor = rep.end;
  }

  if (rawCursor < rawLine.length) {
    out += rawLine.slice(rawCursor);
  }

  return { lineStart, lineEnd, safeLine: out, segments };
}

function mapRawOffsetThroughLineRedaction(
  rawOffset: number,
  segments: ReadonlyArray<LineRedactionSegment>,
  safeLineLength: number,
  isEnd: boolean,
): number {
  if (segments.length === 0) {
    return Math.max(0, Math.min(rawOffset, safeLineLength));
  }
  // Find the rightmost segment with `rawStart <= rawOffset`.
  let lo = 0;
  let hi = segments.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (segments[mid]!.rawStart <= rawOffset) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  const idx = lo - 1;
  if (idx < 0) {
    return Math.max(0, Math.min(rawOffset, safeLineLength));
  }
  const seg = segments[idx]!;
  let mapped: number;
  if (!isEnd) {
    mapped = rawOffset < seg.rawEnd ? seg.outStart : seg.outEnd + (rawOffset - seg.rawEnd);
  } else if (rawOffset === seg.rawStart) {
    mapped = seg.outStart;
  } else if (rawOffset <= seg.rawEnd) {
    mapped = seg.outEnd;
  } else {
    mapped = seg.outEnd + (rawOffset - seg.rawEnd);
  }
  return Math.max(0, Math.min(mapped, safeLineLength));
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

function buildSnippetFromPreparedLine(
  prepared: PreparedRedactedLine,
  safeStart: number,
  safeEnd: number,
  lineNumber: number,
): ChatLocalSearchSnippet {
  const clampedMatchEnd = Math.min(safeEnd, prepared.lineEnd);
  const rawRelStart = safeStart - prepared.lineStart;
  const rawRelEnd = Math.max(rawRelStart, clampedMatchEnd - prepared.lineStart);
  const safeLine = prepared.safeLine;
  const relStart = mapRawOffsetThroughLineRedaction(
    rawRelStart,
    prepared.segments,
    safeLine.length,
    false,
  );
  const relEnd = Math.max(
    relStart,
    mapRawOffsetThroughLineRedaction(rawRelEnd, prepared.segments, safeLine.length, true),
  );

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
  const lineStart = safeStart === 0 ? 0 : text.lastIndexOf("\n", safeStart - 1) + 1;
  const nextNewline = text.indexOf("\n", safeStart);
  const lineEnd = nextNewline === -1 ? text.length : nextNewline;
  const prepared = prepareRedactedLine(text.slice(lineStart, lineEnd), lineStart, lineEnd);
  return buildSnippetFromPreparedLine(prepared, safeStart, safeEnd, lineNumber);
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

function lowerBoundByStart(
  sortedHits: ReadonlyArray<{ readonly start: number }>,
  targetStart: number,
): number {
  let lo = 0;
  let hi = sortedHits.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sortedHits[mid]!.start < targetStart) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

/** O(log n) overlap test against strictly sorted, non-overlapping spans. */
function overlapsAnySorted(
  start: number,
  end: number,
  sortedSpans: ReadonlyArray<{ readonly start: number; readonly end: number }>,
): boolean {
  if (sortedSpans.length === 0) return false;
  const idx = lowerBoundByStart(sortedSpans, start);
  if (idx < sortedSpans.length && sortedSpans[idx]!.start < end) {
    return true;
  }
  if (idx > 0 && sortedSpans[idx - 1]!.end > start) {
    return true;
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
  getWordTokens: () => ReadonlyArray<WordToken>,
  token: string,
  caseSensitive: boolean,
  maxHits: number,
): InternalSpanHit[] {
  const foldedToken = caseSensitive ? token : foldTextPreservingLength(token);
  const exactHits = findExactSubstringHits(text, foldedText, foldedToken, maxHits);
  const hits: InternalSpanHit[] = [...exactHits];
  const maxEdits = maxFuzzyEditsForLength(foldedToken.length);

  if (maxEdits > 0 && hits.length < maxHits) {
    const wordTokens = getWordTokens();
    const wordScoreCache = new Map<
      string,
      { readonly score: number; readonly matchLen: number } | null
    >();
    let lastWordHitEnd = -1;
    for (const word of wordTokens) {
      if (hits.length >= maxHits) break;
      if (word.start < lastWordHitEnd) continue;
      if (overlapsAnySorted(word.start, word.end, exactHits)) continue;

      let cached = wordScoreCache.get(word.folded);
      if (cached === undefined) {
        const wLen = word.folded.length;
        const qLen = foldedToken.length;
        let distance = maxEdits + 1;
        let matchLen = wLen;

        if (Math.abs(wLen - qLen) <= maxEdits) {
          distance = damerauLevenshteinBounded(foldedToken, word.folded, maxEdits);
        } else if (qLen >= 4 && wLen > qLen) {
          // Typo-tolerant prefix match covering substituted, missing, AND extra letters
          // (e.g. `mispell` -> `misspelling`, `auuthent` -> `authentication`).
          const prefixBudget = Math.max(1, maxEdits - 1);
          const prefixLengths = [qLen - 1, qLen, Math.min(wLen, qLen + 1)];
          for (const rawPLen of prefixLengths) {
            let pLen = rawPLen;
            // Never split a UTF-16 supplementary-plane surrogate pair at the prefix boundary.
            if (pLen > 0 && pLen < wLen) {
              const boundaryCode = word.folded.charCodeAt(pLen - 1);
              if (boundaryCode >= 0xd800 && boundaryCode <= 0xdbff) {
                pLen += 1;
              }
            }
            if (pLen < 3 || pLen > wLen) continue;
            const d = damerauLevenshteinBounded(
              foldedToken,
              word.folded.slice(0, pLen),
              prefixBudget,
            );
            if (d < distance && d <= prefixBudget) {
              distance = d;
              matchLen = pLen;
            }
          }
        }

        if (distance > maxEdits) {
          cached = null;
        } else if (
          // For short 3-4 character tokens, require the first character to match or
          // be transposed with the second character so common short words don't noise-match.
          qLen <= 4 &&
          distance === 1 &&
          word.folded[0] !== foldedToken[0] &&
          !(word.folded[0] === foldedToken[1] && word.folded[1] === foldedToken[0])
        ) {
          cached = null;
        } else {
          const denom = Math.max(qLen, matchLen);
          cached = {
            score: Math.max(0.45, 0.9 - (distance / denom) * 0.55),
            matchLen,
          };
        }
        wordScoreCache.set(word.folded, cached);
      }

      if (cached === null) continue;
      const matchEnd = word.start + cached.matchLen;
      hits.push({ start: word.start, end: matchEnd, score: cached.score });
      if (matchEnd > lastWordHitEnd) {
        lastWordHitEnd = matchEnd;
      }
    }
  }

  // Sort & dedupe before subsequence pass so overlap checks stay O(log H).
  hits.sort((left, right) => left.start - right.start || right.score - left.score);
  const preSubseqHits = dedupeOverlappingHits(hits);

  // VS Code-style camelCase / path / acronym subsequence match inside single identifier tokens.
  if (foldedToken.length >= 3 && preSubseqHits.length < maxHits) {
    const subseqHits: InternalSpanHit[] = [];
    IDENTIFIER_SEGMENT_RE.lastIndex = 0;
    for (
      let match = IDENTIFIER_SEGMENT_RE.exec(text);
      match !== null && preSubseqHits.length + subseqHits.length < maxHits;
      match = IDENTIFIER_SEGMENT_RE.exec(text)
    ) {
      const ident = match[0];
      if (ident.length <= foldedToken.length || ident.length > MAX_SUBSEQUENCE_TOKEN_LENGTH) {
        continue;
      }
      const identStart = match.index;
      const identEnd = identStart + ident.length;
      if (overlapsAnySorted(identStart, identEnd, preSubseqHits)) continue;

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
          subseqHits.push({
            start: identStart + firstPos,
            end: identStart + lastPos + 1,
            score,
          });
        }
      }
    }
    if (subseqHits.length > 0) {
      const merged = [...preSubseqHits, ...subseqHits];
      merged.sort((left, right) => left.start - right.start || right.score - left.score);
      return dedupeOverlappingHits(merged);
    }
  }

  return preSubseqHits;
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

  let cachedWordTokens: WordToken[] | null = null;
  const getWordTokens = (): ReadonlyArray<WordToken> => {
    if (cachedWordTokens === null) {
      cachedWordTokens = extractWordTokens(text, caseSensitive);
    }
    return cachedWordTokens;
  };

  if (tokens.length === 1) {
    return findFuzzyTokenHits(text, foldedText, getWordTokens, tokens[0]!, caseSensitive, maxHits);
  }

  // First capture exact full-phrase hits so exact phrases always score highest.
  const foldedPhrase = caseSensitive ? trimmed : foldTextPreservingLength(trimmed);
  const phraseHits = findExactSubstringHits(text, foldedText, foldedPhrase, maxHits).map((hit) => ({
    ...hit,
    score: 1.0,
  }));

  // Find candidate hits for each query token (deduplicating repeated query tokens).
  const perTokenHits: InternalSpanHit[][] = [];
  const tokenHitsCache = new Map<string, InternalSpanHit[]>();
  const perTokenBudget = Math.max(maxHits * 2, 128);
  for (const tok of tokens) {
    const cacheKey = caseSensitive ? tok : foldTextPreservingLength(tok);
    let tokHits = tokenHitsCache.get(cacheKey);
    if (tokHits === undefined) {
      tokHits = findFuzzyTokenHits(
        text,
        foldedText,
        getWordTokens,
        tok,
        caseSensitive,
        perTokenBudget,
      );
      tokenHitsCache.set(cacheKey, tokHits);
    }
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
      const candidates = perTokenHits[ti]!;
      const minCandidateStart = maxEnd - MAX_MULTI_TOKEN_WINDOW_CHARS;
      const maxCandidateStart = minStart + MAX_MULTI_TOKEN_WINDOW_CHARS;
      let bestHit: InternalSpanHit | null = null;
      let bestCost = Number.POSITIVE_INFINITY;
      for (
        let ci = lowerBoundByStart(candidates, minCandidateStart);
        ci < candidates.length;
        ci += 1
      ) {
        const candidate = candidates[ci]!;
        if (candidate.start > maxCandidateStart) break;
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
    if (overlapsAnySorted(minStart, maxEnd, phraseHits)) continue;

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

function findRegexRowHits(
  text: string,
  regex: CompiledLinearRegex,
  maxHits: number,
  deadlineMs: number,
): { readonly hits: InternalSpanHit[]; readonly timedOut: boolean } {
  const { hits, timedOut } = regex.findMatches(text, maxHits, deadlineMs);
  return {
    hits: hits.map((hit) => ({ start: hit.start, end: hit.end, score: 1 })),
    timedOut,
  };
}

function executeRowSearch(
  rows: ReadonlyArray<ChatSearchableRow>,
  query: string,
  options: {
    readonly mode: ChatLocalSearchMode;
    readonly caseSensitive: boolean;
    readonly source: "rendered" | "markdown";
    readonly maxMatches: number;
    readonly compiledRegex: CompiledLinearRegex | null;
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

    // Track 1-based line numbers incrementally and cache full-line redaction per line
    // so dense hits on a huge single-line blob (e.g. minified JSON/JS) redact once.
    let lineCursor = 0;
    let lineNumber = 1;
    let cachedLine: PreparedRedactedLine | null = null;
    for (let i = 0; i < hits.length; i += 1) {
      const hit = hits[i]!;
      const hitStart = Math.max(0, Math.min(hit.start, text.length));
      const hitEnd = Math.max(hitStart, Math.min(hit.end, text.length));
      if (hitStart < lineCursor) {
        lineCursor = 0;
        lineNumber = 1;
      }
      while (lineCursor < hitStart) {
        if (text.charCodeAt(lineCursor) === 10) lineNumber += 1;
        lineCursor += 1;
      }

      if (cachedLine === null || hitStart < cachedLine.lineStart || hitStart > cachedLine.lineEnd) {
        const lineStart = hitStart === 0 ? 0 : text.lastIndexOf("\n", hitStart - 1) + 1;
        const nextNewline = text.indexOf("\n", hitStart);
        const lineEnd = nextNewline === -1 ? text.length : nextNewline;
        cachedLine = prepareRedactedLine(text.slice(lineStart, lineEnd), lineStart, lineEnd);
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
        snippet: buildSnippetFromPreparedLine(cachedLine, hitStart, hitEnd, lineNumber),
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

  let compiledRegex: CompiledLinearRegex | null = null;
  if (options.mode === "regex") {
    const compiled = compileLinearRegex(query, options.caseSensitive);
    if (!compiled.ok) {
      return {
        matches: [],
        truncated: false,
        invalidRegexMessage: compiled.error,
        rawMarkdownFallbackCount: 0,
      };
    }
    compiledRegex = compiled.regex;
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

export const CHAT_LOCAL_SEARCH_PENDING_HISTORY_DISARM_MS = 1_500;

export interface PendingChatSearchScrollState {
  readonly kind: "expand" | "history";
  readonly baselineRowCount: number;
  readonly baselineMatchCount: number;
  readonly baselineMatchIds: ReadonlySet<string>;
  readonly sawLoading: boolean;
}

export type ResolvePendingChatSearchScrollResult =
  | {
      readonly action: "wait";
      readonly nextState: PendingChatSearchScrollState;
      readonly clearTimer: boolean;
    }
  | { readonly action: "disarm" }
  | { readonly action: "select"; readonly index: number };

/** Captures the pre-expand/pre-history baseline for one-shot post-load match targeting. */
export function createPendingChatSearchScrollState(input: {
  readonly kind: "expand" | "history";
  readonly rowCount: number;
  readonly matches: ReadonlyArray<ChatLocalSearchMatch>;
  readonly olderHistoryLoading: boolean;
}): PendingChatSearchScrollState {
  return {
    kind: input.kind,
    baselineRowCount: input.rowCount,
    baselineMatchCount: input.matches.length,
    baselineMatchIds: new Set(input.matches.map((match) => match.id)),
    sawLoading: input.kind === "history" && input.olderHistoryLoading,
  };
}

/**
 * Advances the shared Web/Mobile one-shot post-load scroll state machine:
 * waits while older history is still loading, disarms on failed/no-op/0-new-match
 * outcomes, or selects the first newly uncovered match index.
 */
export function resolvePendingChatSearchScroll(
  pending: PendingChatSearchScrollState,
  input: {
    readonly rowCount: number;
    readonly matches: ReadonlyArray<ChatLocalSearchMatch>;
    readonly hasOlderHistory: boolean;
    readonly olderHistoryLoading: boolean;
  },
): ResolvePendingChatSearchScrollResult {
  if (pending.kind === "history") {
    if (input.olderHistoryLoading) {
      return {
        action: "wait",
        nextState: pending.sawLoading ? pending : { ...pending, sawLoading: true },
        clearTimer: true,
      };
    }
    if (!pending.sawLoading && input.rowCount === pending.baselineRowCount) {
      return input.hasOlderHistory
        ? { action: "wait", nextState: pending, clearTimer: false }
        : { action: "disarm" };
    }
  } else if (input.rowCount === pending.baselineRowCount) {
    return { action: "wait", nextState: pending, clearTimer: false };
  }

  if (input.matches.length === 0) {
    return { action: "disarm" };
  }
  const firstNewIndex = input.matches.findIndex((match) => !pending.baselineMatchIds.has(match.id));
  if (firstNewIndex === -1 && input.matches.length <= pending.baselineMatchCount) {
    return { action: "disarm" };
  }
  const nextIndex =
    pending.baselineMatchCount === 0
      ? pickInitialChatSearchMatchIndex(input.matches)
      : firstNewIndex !== -1
        ? firstNewIndex
        : 0;
  return { action: "select", index: nextIndex };
}
