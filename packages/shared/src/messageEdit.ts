/**
 * Follow-up message edits: lets the user edit a message they already sent by
 * sending a new linked follow-up message instead of rewinding the thread.
 *
 * The follow-up message carries:
 * - an id linking back to the original message (`edited-message:<encodedId>:<uuid>`)
 *   so clients can link original ↔ edited bi-directionally and scroll between them;
 * - a structured prompt that explicitly distinguishes editing an earlier message
 *   from sending a new/duplicate request, displays an inline Markdown diff using
 *   strikethrough (`~~removed~~`) and `<ins>added</ins>` with a clear note for
 *   the model, and preserves `<edited_message>` so web, mobile, and Spark clients
 *   render the collapsed "Edited message" chip cleanly.
 */
import { stripHeldMessagePrefix } from "./heldMessages.ts";

export const EDITED_MESSAGE_ID_PREFIX = "edited-message:";
export const EDITED_MESSAGE_HEADER = "[Edited previous message — not a new request]";
const LEGACY_EDITED_MESSAGE_HEADER = "[Edited message]";
export const EDITED_MESSAGE_ORIGINAL_MAX_CHARS = 180;
export const EDITED_MESSAGE_DIFF_MAX_CHARS = 1_600;

const EDITED_MESSAGE_OPEN_TAG = "<edited_message>";
const EDITED_MESSAGE_CLOSE_TAG = "</edited_message>";
const EDIT_DIFF_OPEN_TAG = "<edit_diff>";
const EDIT_DIFF_CLOSE_TAG = "</edit_diff>";
const LEGACY_EDIT_CHANGES_OPEN_TAG = "<edit_changes>";
const LEGACY_EDIT_CHANGES_CLOSE_TAG = "</edit_changes>";
const ORIGINAL_LINE_PREFIX = "Original message (truncated): ";

const EDITED_MESSAGE_MODEL_NOTE =
  "Note: The user edited a message they already sent earlier in this conversation — this is an update to that earlier message, NOT a new or duplicate request. In the diff below, markdown strikethrough (`~~removed~~`) marks text removed from the original message and `<ins>added</ins>` marks newly added text (unchanged text is kept for context). Review what actually changed: if the edit only fixes a typo or wording with no meaningful impact on your work, acknowledge it briefly without redoing work; if the edit meaningfully changes requirements, scope, or details, proceed to make only the changes needed to match the updated message.";

const SINGLE_LINE_CONTEXT_RADIUS = 100;
const SINGLE_LINE_MIDDLE_CONTEXT_RADIUS = 60;
const MAX_COMPACTED_CONTEXT_LINE_CHARS = 160;
const MAX_LINE_EDIT_DISTANCE = 256;
const MAX_TOKEN_EDIT_DISTANCE = 256;
const DIFF_TRUNCATED_SUFFIX = "… (diff truncated)";

export interface ParsedEditedMessagePrompt {
  readonly originalExcerpt: string;
  readonly editedText: string;
  readonly changesSummary: string;
}

export interface ParsedEditedMessage extends ParsedEditedMessagePrompt {
  readonly originalMessageId: string | null;
}

export function makeEditedMessageId(originalMessageId: string, uniqueId: string): string {
  return `${EDITED_MESSAGE_ID_PREFIX}${encodeURIComponent(originalMessageId)}:${uniqueId}`;
}

export function parseEditedMessageId(
  messageId: string,
): { readonly originalMessageId: string } | null {
  const raw = stripHeldMessagePrefix(messageId);
  if (!raw.startsWith(EDITED_MESSAGE_ID_PREFIX)) return null;
  const rest = raw.slice(EDITED_MESSAGE_ID_PREFIX.length);
  const sep = rest.indexOf(":");
  if (sep <= 0) return null;
  try {
    const originalMessageId = decodeURIComponent(rest.slice(0, sep));
    return originalMessageId.length > 0 ? { originalMessageId } : null;
  } catch {
    return null;
  }
}

export function truncateOriginalMessage(
  originalText: string,
  maxChars: number = EDITED_MESSAGE_ORIGINAL_MAX_CHARS,
): string {
  const collapsed = originalText.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function escapeCloseTag(text: string, closeTag: string): string {
  return text.replaceAll(closeTag, closeTag.replace("</", "<\\/"));
}

function unescapeCloseTag(text: string, closeTag: string): string {
  return text.replaceAll(closeTag.replace("</", "<\\/"), closeTag);
}

function truncatePlainSpan(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function escapeDelCoreBounded(core: string, maxChars?: number): string {
  const escapeFull = (raw: string): string => {
    const escapedTildes = raw.replaceAll("~", "\\~");
    return escapedTildes.replace(/\\+$/, (run) => (run.length % 2 === 1 ? `${run}\\` : run));
  };
  const full = escapeFull(core);
  if (maxChars === undefined || full.length <= maxChars) return full;
  // Shrink raw prefix so escaped output + `…` stays strictly within `maxChars` without
  // splitting any `\~` or `\\` escape sequence.
  const target = Math.max(1, maxChars - 1);
  let acc = "";
  for (const ch of core) {
    const piece = ch === "~" ? "\\~" : ch;
    if (acc.length + piece.length > target) break;
    acc += piece;
  }
  acc = acc.trimEnd();
  if (acc.endsWith("\\") && !acc.endsWith("\\\\") && acc.length + 1 > target) {
    acc = acc.slice(0, -1);
  }
  return `${acc}…`;
}

function escapeInsCoreBounded(core: string, maxChars?: number): string {
  const full = core.replaceAll("</ins>", "<\\/ins>");
  if (maxChars === undefined || full.length <= maxChars) return full;
  const truncated = truncatePlainSpan(core, Math.max(1, maxChars));
  const escaped = truncated.replaceAll("</ins>", "<\\/ins>");
  if (escaped.length <= maxChars) return escaped;
  // If escaping `</ins>` pushed length over budget, trim raw chars before escaping again.
  let end = Math.max(1, truncated.length - (escaped.length - maxChars) - 1);
  while (
    end > 1 &&
    `${core.slice(0, end).trimEnd()}…`.replaceAll("</ins>", "<\\/ins>").length > maxChars
  ) {
    end -= 1;
  }
  return `${core.slice(0, end).trimEnd()}…`.replaceAll("</ins>", "<\\/ins>");
}

/**
 * Wraps non-whitespace core text in GFM strikethrough (`~~...~~`) or `<ins>...</ins>`,
 * keeping leading/trailing whitespace outside the delimiters, escaping every `~`
 * (preventing 3+ tilde runs that GFM §6.5 rejects), doubling odd trailing
 * backslashes so a trailing `\` never escapes the closing `~~`, and enforcing
 * `maxCoreChars` on the *escaped* content so escaping never busts the budget.
 */
function wrapMarkedSpan(text: string, kind: "del" | "ins", maxCoreChars?: number): string {
  const match = /^(\s*)([\s\S]*?)(\s*)$/.exec(text);
  if (!match) return text;
  const leading = match[1] ?? "";
  const core = match[2] ?? "";
  const trailing = match[3] ?? "";
  if (core.length === 0) return text;
  if (kind === "del") {
    return `${leading}~~${escapeDelCoreBounded(core, maxCoreChars)}~~${trailing}`;
  }
  return `${leading}<ins>${escapeInsCoreBounded(core, maxCoreChars)}</ins>${trailing}`;
}

function tokenizeLine(line: string): Array<string> {
  return line.match(/\s+|[\p{L}\p{N}_'-]+|[^\s\p{L}\p{N}_'-]+/gu) ?? [];
}

interface DiffOp {
  readonly kind: "equal" | "del" | "ins";
  readonly value: string;
}

/**
 * Bounded Myers shortest-edit-script diff (`O((N + M) * D)` with `D <= maxEditDistance`).
 * Handles arbitrarily long lines or documents when the actual edit distance is bounded,
 * avoiding the `O(N * M)` blowup that drops edits separated by long unchanged spans.
 */
function computeMyersOps(
  oldItems: ReadonlyArray<string>,
  newItems: ReadonlyArray<string>,
  maxEditDistance: number,
): Array<DiffOp> {
  let prefix = 0;
  while (
    prefix < oldItems.length &&
    prefix < newItems.length &&
    oldItems[prefix] === newItems[prefix]
  ) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < oldItems.length - prefix &&
    suffix < newItems.length - prefix &&
    oldItems[oldItems.length - 1 - suffix] === newItems[newItems.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const ops: Array<DiffOp> = [];
  for (let i = 0; i < prefix; i += 1) {
    ops.push({ kind: "equal", value: oldItems[i]! });
  }

  const midOld = oldItems.slice(prefix, oldItems.length - suffix);
  const midNew = newItems.slice(prefix, newItems.length - suffix);
  const n = midOld.length;
  const m = midNew.length;

  if (n === 0) {
    for (const item of midNew) ops.push({ kind: "ins", value: item });
  } else if (m === 0) {
    for (const item of midOld) ops.push({ kind: "del", value: item });
  } else {
    const maxD = Math.min(n + m, maxEditDistance);
    const offset = maxD;
    const v = new Int32Array(2 * maxD + 1);
    const trace: Array<Int32Array> = [];
    let foundD = -1;

    for (let d = 0; d <= maxD; d += 1) {
      trace.push(v.slice());
      for (let k = -d; k <= d; k += 2) {
        let x: number;
        if (k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!)) {
          x = v[offset + k + 1]!;
        } else {
          x = v[offset + k - 1]! + 1;
        }
        let y = x - k;
        while (x < n && y < m && midOld[x] === midNew[y]) {
          x += 1;
          y += 1;
        }
        v[offset + k] = x;
        if (x >= n && y >= m) {
          foundD = d;
          break;
        }
      }
      if (foundD >= 0) break;
    }

    if (foundD >= 0) {
      const midOpsReversed: Array<DiffOp> = [];
      let x = n;
      let y = m;
      for (let d = foundD; d > 0; d -= 1) {
        const prevV = trace[d]!;
        const k = x - y;
        let prevK: number;
        if (k === -d || (k !== d && prevV[offset + k - 1]! < prevV[offset + k + 1]!)) {
          prevK = k + 1;
        } else {
          prevK = k - 1;
        }
        const prevX = prevV[offset + prevK]!;
        const prevY = prevX - prevK;
        while (x > prevX && y > prevY) {
          x -= 1;
          y -= 1;
          midOpsReversed.push({ kind: "equal", value: midOld[x]! });
        }
        if (x === prevX) {
          y -= 1;
          midOpsReversed.push({ kind: "ins", value: midNew[y]! });
        } else {
          x -= 1;
          midOpsReversed.push({ kind: "del", value: midOld[x]! });
        }
      }
      while (x > 0 && y > 0) {
        x -= 1;
        y -= 1;
        midOpsReversed.push({ kind: "equal", value: midOld[x]! });
      }
      for (let idx = midOpsReversed.length - 1; idx >= 0; idx -= 1) {
        ops.push(midOpsReversed[idx]!);
      }
    } else {
      for (const item of midOld) ops.push({ kind: "del", value: item });
      for (const item of midNew) ops.push({ kind: "ins", value: item });
    }
  }

  for (let i = oldItems.length - suffix; i < oldItems.length; i += 1) {
    ops.push({ kind: "equal", value: oldItems[i]! });
  }
  return ops;
}

function mergeAdjacentOps(ops: ReadonlyArray<DiffOp>): Array<DiffOp> {
  const merged: Array<DiffOp> = [];
  for (const op of ops) {
    const prev = merged.at(-1);
    if (prev && prev.kind === op.kind) {
      merged[merged.length - 1] = { kind: prev.kind, value: prev.value + op.value };
    } else {
      merged.push(op);
    }
  }
  return merged;
}

function trimEdgeEqualSegment(
  text: string,
  side: "leading" | "trailing",
  maxChars: number,
): string {
  if (text.length <= maxChars) return text;
  if (side === "leading") {
    const sliceStart = text.length - maxChars;
    const nextSpace = text.indexOf(" ", sliceStart);
    const trimmed =
      nextSpace >= 0 && nextSpace < text.length - 1
        ? text.slice(nextSpace + 1)
        : text.slice(sliceStart);
    return `…${trimmed}`;
  }
  const sliceEnd = maxChars;
  const lastSpace = text.lastIndexOf(" ", sliceEnd);
  const trimmed = lastSpace > 0 ? text.slice(0, lastSpace) : text.slice(0, sliceEnd);
  return `${trimmed}…`;
}

function trimMiddleEqualSegment(text: string, radius: number): string {
  if (text.length <= radius * 2 + 5) return text;
  const headSlice = text.slice(0, radius);
  const lastSpace = headSlice.lastIndexOf(" ");
  const head = lastSpace > 0 ? headSlice.slice(0, lastSpace) : headSlice;

  const tailStart = text.length - radius;
  const nextSpace = text.indexOf(" ", tailStart);
  const tail =
    nextSpace >= 0 && nextSpace < text.length - 1
      ? text.slice(nextSpace + 1)
      : text.slice(tailStart);

  return `${head} … ${tail}`;
}

function renderInlineOps(
  ops: ReadonlyArray<DiffOp>,
  trimLongEquals: boolean,
  maxMarkedSpanChars?: number,
): string {
  const merged = mergeAdjacentOps(ops);
  const out: Array<string> = [];
  for (let index = 0; index < merged.length; index += 1) {
    const op = merged[index]!;
    if (op.kind === "equal") {
      let segment = op.value;
      if (trimLongEquals) {
        if (index === 0) {
          segment = trimEdgeEqualSegment(segment, "leading", SINGLE_LINE_CONTEXT_RADIUS);
        } else if (index === merged.length - 1) {
          segment = trimEdgeEqualSegment(segment, "trailing", SINGLE_LINE_CONTEXT_RADIUS);
        } else {
          segment = trimMiddleEqualSegment(segment, SINGLE_LINE_MIDDLE_CONTEXT_RADIUS);
        }
      }
      out.push(segment);
      continue;
    }
    const prev = merged[index - 1];
    const formatted = wrapMarkedSpan(op.value, op.kind, maxMarkedSpanChars);
    if (
      op.kind === "ins" &&
      prev?.kind === "del" &&
      out.length > 0 &&
      !/\s$/.test(out[out.length - 1]!) &&
      !/^\s/.test(formatted) &&
      formatted.includes("<ins>")
    ) {
      out.push(` ${formatted}`);
    } else {
      out.push(formatted);
    }
  }
  return out.join("");
}

function formatBoundedWholeLineRewrite(
  oldLine: string,
  newLine: string,
  maxChars: number,
): Array<string> {
  const perSideBudget = Math.max(40, Math.floor((maxChars - 40) / 2));
  const lines: Array<string> = [];
  if (oldLine.trim().length > 0) {
    lines.push(wrapMarkedSpan(oldLine, "del", perSideBudget));
  }
  if (newLine.trim().length > 0) {
    lines.push(wrapMarkedSpan(newLine, "ins", perSideBudget));
  }
  return lines;
}

/**
 * Formats a paired `(oldLine, newLine)` change using inline Markdown strikethrough
 * (`~~removed~~`) and `<ins>added</ins>`. Falls back to separate bounded removed
 * and added lines when the line was almost completely rewritten.
 */
function formatModifiedLinePair(
  oldLine: string,
  newLine: string,
  maxChars: number,
  forceTrimLongEquals = false,
): Array<string> {
  if (oldLine === newLine) return [oldLine];
  if (oldLine.trim().length === 0) {
    return newLine.trim().length === 0
      ? []
      : [wrapMarkedSpan(newLine, "ins", Math.max(40, maxChars - 24))];
  }
  if (newLine.trim().length === 0) {
    return [wrapMarkedSpan(oldLine, "del", Math.max(40, maxChars - 24))];
  }

  const oldTokens = tokenizeLine(oldLine);
  const newTokens = tokenizeLine(newLine);
  const ops = computeMyersOps(oldTokens, newTokens, MAX_TOKEN_EDIT_DISTANCE);
  let sharedNonWsChars = 0;
  let sharedWordCount = 0;
  for (const op of ops) {
    if (op.kind === "equal" && op.value.trim().length > 0) {
      sharedNonWsChars += op.value.trim().length;
      if (/[\p{L}\p{N}]/u.test(op.value)) sharedWordCount += 1;
    }
  }
  const maxNonWsChars = Math.max(
    oldLine.replace(/\s+/g, "").length,
    newLine.replace(/\s+/g, "").length,
    1,
  );
  const similarity = sharedNonWsChars / maxNonWsChars;

  if (sharedWordCount === 0 || similarity < 0.2) {
    return formatBoundedWholeLineRewrite(oldLine, newLine, maxChars);
  }

  if (!forceTrimLongEquals) {
    const fullInline = renderInlineOps(ops, false);
    if (fullInline.length <= maxChars) {
      return [fullInline];
    }
  }
  const trimmedInline = renderInlineOps(ops, true);
  if (trimmedInline.length <= maxChars) {
    return [trimmedInline];
  }
  const tightInline = renderInlineOps(ops, true, Math.max(40, Math.floor((maxChars - 80) / 4)));
  if (tightInline.length <= maxChars) {
    return [tightInline];
  }
  return formatBoundedWholeLineRewrite(oldLine, newLine, maxChars);
}

type RawDiffBlock =
  | { readonly changed: false; readonly lines: ReadonlyArray<string> }
  | {
      readonly changed: true;
      readonly delLines: ReadonlyArray<string>;
      readonly insLines: ReadonlyArray<string>;
    };

function renderChangedHunk(
  delLines: ReadonlyArray<string>,
  insLines: ReadonlyArray<string>,
  maxLineChars: number,
  forceTrimLongEquals: boolean,
): Array<string> {
  const renderedHunk: Array<string> = [];
  const pairCount = Math.min(delLines.length, insLines.length);
  for (let pairIndex = 0; pairIndex < pairCount; pairIndex += 1) {
    renderedHunk.push(
      ...formatModifiedLinePair(
        delLines[pairIndex]!,
        insLines[pairIndex]!,
        maxLineChars,
        forceTrimLongEquals,
      ),
    );
  }
  const standaloneMax = Math.max(40, maxLineChars - 24);
  for (let i = pairCount; i < delLines.length; i += 1) {
    const line = delLines[i]!;
    if (line.trim().length > 0) renderedHunk.push(wrapMarkedSpan(line, "del", standaloneMax));
  }
  for (let i = pairCount; i < insLines.length; i += 1) {
    const line = insLines[i]!;
    if (line.trim().length > 0) renderedHunk.push(wrapMarkedSpan(line, "ins", standaloneMax));
  }
  return renderedHunk;
}

/**
 * Bounds a list of already-formatted Markdown diff lines strictly at line
 * boundaries so `~~...~~` and `<ins>...</ins>` spans are never cut in half.
 */
function capDiffLines(lines: ReadonlyArray<string>, maxChars: number): string {
  const full = lines.join("\n");
  if (full.length <= maxChars) return full;

  const budget = Math.max(0, maxChars - DIFF_TRUNCATED_SUFFIX.length - 1);
  const kept: Array<string> = [];
  let used = 0;
  for (const line of lines) {
    const addition = kept.length === 0 ? line.length : line.length + 1;
    if (used + addition > budget) break;
    kept.push(line);
    used += addition;
  }
  kept.push(DIFF_TRUNCATED_SUFFIX);
  return kept.join("\n");
}

/**
 * Formats a Markdown diff between the original and edited message text using
 * strikethrough (`~~removed~~`) for deleted text and `<ins>added</ins>` for
 * newly added text, keeping surrounding context bounded for large messages.
 */
export function summarizeMessageEditChanges(originalText: string, editedText: string): string {
  const normalizedOld = originalText.replaceAll("\r\n", "\n").replaceAll("\r", "\n").trim();
  const normalizedNew = editedText.replaceAll("\r\n", "\n").replaceAll("\r", "\n").trim();
  if (normalizedOld === normalizedNew) return "";

  const oldLines = normalizedOld.length === 0 ? [] : normalizedOld.split("\n");
  const newLines = normalizedNew.length === 0 ? [] : normalizedNew.split("\n");

  const lineOps = computeMyersOps(oldLines, newLines, MAX_LINE_EDIT_DISTANCE);
  const blocks: Array<RawDiffBlock> = [];

  let index = 0;
  while (index < lineOps.length) {
    if (lineOps[index]!.kind === "equal") {
      const equalLines: Array<string> = [];
      while (index < lineOps.length && lineOps[index]!.kind === "equal") {
        equalLines.push(lineOps[index]!.value);
        index += 1;
      }
      blocks.push({ changed: false, lines: equalLines });
      continue;
    }

    const delLines: Array<string> = [];
    const insLines: Array<string> = [];
    while (index < lineOps.length && lineOps[index]!.kind !== "equal") {
      const op = lineOps[index]!;
      if (op.kind === "del") delLines.push(op.value);
      else insLines.push(op.value);
      index += 1;
    }

    const hasVisibleChange =
      delLines.some((line) => line.trim().length > 0) ||
      insLines.some((line) => line.trim().length > 0);
    if (hasVisibleChange) {
      blocks.push({ changed: true, delLines, insLines });
    }
  }

  const fullLines = blocks.flatMap((block) =>
    block.changed
      ? renderChangedHunk(block.delLines, block.insLines, EDITED_MESSAGE_DIFF_MAX_CHARS, false)
      : block.lines,
  );
  const fullText = fullLines.join("\n");
  if (fullText.length <= EDITED_MESSAGE_DIFF_MAX_CHARS) {
    return fullText;
  }

  // Compaction path: collapse unchanged context blocks AND re-render changed
  // hunks with edge/middle equal trimming and a reserved margin for context +
  // truncation suffix so changed lines are never starved out of the budget.
  const changedBlockCount = blocks.filter((block) => block.changed).length;
  const compactedHunkBudget = Math.max(
    240,
    Math.min(
      EDITED_MESSAGE_DIFF_MAX_CHARS - 260,
      Math.floor((EDITED_MESSAGE_DIFF_MAX_CHARS - 260) / Math.max(1, changedBlockCount)),
    ),
  );
  const compactedLines: Array<string> = [];
  for (let blockIndex = 0; blockIndex < blocks.length; blockIndex += 1) {
    const block = blocks[blockIndex]!;
    if (block.changed) {
      compactedLines.push(
        ...renderChangedHunk(block.delLines, block.insLines, compactedHunkBudget, true),
      );
      continue;
    }
    const lines = block.lines;
    const isLeading = blockIndex === 0;
    const isTrailing = blockIndex === blocks.length - 1;
    if (isLeading) {
      if (lines.length > 1) compactedLines.push("…");
      compactedLines.push(
        trimEdgeEqualSegment(lines[lines.length - 1]!, "leading", MAX_COMPACTED_CONTEXT_LINE_CHARS),
      );
    } else if (isTrailing) {
      compactedLines.push(
        trimEdgeEqualSegment(lines[0]!, "trailing", MAX_COMPACTED_CONTEXT_LINE_CHARS),
      );
      if (lines.length > 1) compactedLines.push("…");
    } else if (lines.length > 2) {
      compactedLines.push(
        trimEdgeEqualSegment(lines[0]!, "trailing", MAX_COMPACTED_CONTEXT_LINE_CHARS),
        "…",
        trimEdgeEqualSegment(lines[lines.length - 1]!, "leading", MAX_COMPACTED_CONTEXT_LINE_CHARS),
      );
    } else {
      for (const line of lines) {
        compactedLines.push(truncatePlainSpan(line, MAX_COMPACTED_CONTEXT_LINE_CHARS));
      }
    }
  }

  return capDiffLines(compactedLines, EDITED_MESSAGE_DIFF_MAX_CHARS);
}

/**
 * Formats the prompt sent to the agent when a user edits an earlier message.
 * Leads with an explicit note distinguishing an edit from a new/duplicate
 * message, shows a Markdown strikethrough diff (`~~removed~~` / `<ins>added</ins>`),
 * and includes the clean final edited message for reference and client parsing.
 */
export function formatEditedMessagePrompt(input: {
  readonly originalText: string;
  readonly editedText: string;
}): string {
  const originalExcerpt = truncateOriginalMessage(input.originalText);
  const editedText = input.editedText.replaceAll("\r\n", "\n").replaceAll("\r", "\n").trim();
  const markdownDiff = summarizeMessageEditChanges(input.originalText, editedText);

  const lines = [
    EDITED_MESSAGE_HEADER,
    EDITED_MESSAGE_MODEL_NOTE,
    `${ORIGINAL_LINE_PREFIX}${originalExcerpt}`,
  ];
  if (markdownDiff.length > 0) {
    lines.push(
      "",
      EDIT_DIFF_OPEN_TAG,
      escapeCloseTag(markdownDiff, EDIT_DIFF_CLOSE_TAG),
      EDIT_DIFF_CLOSE_TAG,
    );
  }
  lines.push(
    "",
    EDITED_MESSAGE_OPEN_TAG,
    escapeCloseTag(editedText, EDITED_MESSAGE_CLOSE_TAG),
    EDITED_MESSAGE_CLOSE_TAG,
  );
  return lines.join("\n");
}

function findLineAnchoredCloseTag(text: string, closeTag: string, fromIndex: number): number {
  let cursor = fromIndex;
  while (cursor <= text.length) {
    const idx = text.indexOf(closeTag, cursor);
    if (idx < 0) return -1;
    const atLineStart = idx === 0 || text[idx - 1] === "\n";
    const afterEnd = idx + closeTag.length;
    const atLineEnd = afterEnd === text.length || text[afterEnd] === "\n";
    if (atLineStart && atLineEnd) return idx;
    cursor = idx + closeTag.length;
  }
  return -1;
}

function extractLineAnchoredBlock(
  text: string,
  openTag: string,
  closeTag: string,
  fromIndex: number,
  requireExactPosition = false,
): { readonly content: string; readonly startIndex: number; readonly endIndex: number } | null {
  let start: number;
  if (requireExactPosition) {
    const expected = `${openTag}\n`;
    if (!text.startsWith(expected, fromIndex)) return null;
    start = fromIndex;
  } else {
    const marker = `\n${openTag}\n`;
    const found = text.indexOf(marker, fromIndex);
    if (found < 0) return null;
    start = found + 1;
  }
  const contentStart = start + openTag.length + 1;
  const end = findLineAnchoredCloseTag(text, closeTag, contentStart);
  if (end < 0) return null;
  const raw = text.slice(contentStart, end).replace(/\n$/, "");
  return {
    content: unescapeCloseTag(raw, closeTag),
    startIndex: start,
    endIndex: end + closeTag.length,
  };
}

function findEditedMessageHeader(normalized: string): {
  readonly index: number;
  readonly headerLength: number;
  readonly isLegacy: boolean;
} | null {
  const candidates: ReadonlyArray<{ readonly header: string; readonly isLegacy: boolean }> = [
    { header: EDITED_MESSAGE_HEADER, isLegacy: false },
    { header: LEGACY_EDITED_MESSAGE_HEADER, isLegacy: true },
  ];
  for (const { header, isLegacy } of candidates) {
    const marker = `${header}\n`;
    let cursor = 0;
    while (cursor <= normalized.length) {
      const index = normalized.indexOf(marker, cursor);
      if (index < 0) break;
      const atLineStart = index === 0 || normalized[index - 1] === "\n";
      if (atLineStart) {
        // Allow at most a short leading line (e.g. effort tag) before the header,
        // never match when a user merely quoted the header mid-conversation.
        const leading = normalized.slice(0, index).trim();
        if (!(leading.length > 0 && leading.includes("\n")) && leading.length <= 40) {
          return { index, headerLength: header.length, isLegacy };
        }
      }
      cursor = index + 1;
    }
  }
  return null;
}

function findOriginalExcerptLine(
  body: string,
  fromIndex: number,
  maxEndIndex: number,
): { readonly excerpt: string; readonly lineEndIndex: number } | null {
  let cursor = fromIndex;
  while (cursor < maxEndIndex) {
    const nextNewline = body.indexOf("\n", cursor);
    const lineEnd = nextNewline >= 0 && nextNewline < maxEndIndex ? nextNewline : maxEndIndex;
    const line = body.slice(cursor, lineEnd);
    if (line.startsWith(ORIGINAL_LINE_PREFIX)) {
      return {
        excerpt: line.slice(ORIGINAL_LINE_PREFIX.length).trim(),
        lineEndIndex: lineEnd,
      };
    }
    if (nextNewline < 0 || nextNewline >= maxEndIndex) break;
    cursor = nextNewline + 1;
  }
  return null;
}

/**
 * Parses an edited-message prompt (both current Markdown-diff format and legacy
 * `[Edited message]` format) back into its clean UI fields. Tolerates a leading
 * single-line effort prefix or trailing `<interrupted_background_tasks>` block.
 */
export function parseEditedMessagePrompt(text: string): ParsedEditedMessagePrompt | null {
  const normalized = text.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  const header = findEditedMessageHeader(normalized);
  if (header === null) return null;

  const body = normalized.slice(header.index);
  const afterHeader = header.headerLength + 1;

  if (header.isLegacy) {
    const originalLine = findOriginalExcerptLine(body, afterHeader, body.length);
    if (originalLine === null) return null;
    const editedBlock = extractLineAnchoredBlock(
      body,
      EDITED_MESSAGE_OPEN_TAG,
      EDITED_MESSAGE_CLOSE_TAG,
      originalLine.lineEndIndex,
    );
    if (editedBlock === null) return null;
    const legacyChanges = extractLineAnchoredBlock(
      body,
      LEGACY_EDIT_CHANGES_OPEN_TAG,
      LEGACY_EDIT_CHANGES_CLOSE_TAG,
      editedBlock.endIndex,
    );
    return {
      originalExcerpt: originalLine.excerpt,
      editedText: editedBlock.content,
      changesSummary: legacyChanges?.content ?? "",
    };
  }

  const originalLine = findOriginalExcerptLine(body, afterHeader, body.length);
  if (originalLine === null) return null;

  // `<edit_diff>` is only valid when immediately following the `Original message (truncated):`
  // line + blank separator, so literal `<edit_diff>` inside `<edited_message>` never hijacks parsing.
  let nextSearchFrom = originalLine.lineEndIndex;
  let changesSummary = "";
  if (body.startsWith("\n\n", originalLine.lineEndIndex)) {
    const diffBlock = extractLineAnchoredBlock(
      body,
      EDIT_DIFF_OPEN_TAG,
      EDIT_DIFF_CLOSE_TAG,
      originalLine.lineEndIndex + 2,
      true,
    );
    if (diffBlock !== null) {
      changesSummary = diffBlock.content;
      nextSearchFrom = diffBlock.endIndex;
    }
  }

  const editedBlock = extractLineAnchoredBlock(
    body,
    EDITED_MESSAGE_OPEN_TAG,
    EDITED_MESSAGE_CLOSE_TAG,
    nextSearchFrom,
  );
  if (editedBlock === null) return null;

  return {
    originalExcerpt: originalLine.excerpt,
    editedText: editedBlock.content,
    changesSummary,
  };
}

export function parseEditedMessage(message: {
  readonly id: string;
  readonly text: string;
  readonly senderThreadId?: string | null | undefined;
}): ParsedEditedMessage | null {
  if (message.senderThreadId) return null;
  const parsed = parseEditedMessagePrompt(message.text);
  if (parsed === null) return null;
  const parsedId = parseEditedMessageId(message.id);
  return {
    ...parsed,
    originalMessageId: parsedId?.originalMessageId ?? null,
  };
}

interface EditLinkMessageLike {
  readonly id: string;
  readonly role: string;
  readonly text: string;
  readonly senderThreadId?: string | null | undefined;
}

/**
 * Bi-directional index linking original messages to the edited follow-up
 * messages that superseded them (oldest to newest), and vice versa. Edits
 * made from an earlier receipt also update the first message in that chain.
 */
export function buildEditedMessageLinks<Message extends EditLinkMessageLike>(
  messages: ReadonlyArray<Message>,
): {
  readonly editsByOriginalId: ReadonlyMap<string, ReadonlyArray<Message>>;
  readonly originalIdByEditId: ReadonlyMap<string, string>;
} {
  const editsByOriginalId = new Map<string, Array<Message>>();
  const originalIdByEditId = new Map<string, string>();
  for (const message of messages) {
    if (message.role !== "user" || message.senderThreadId) continue;
    const parsedId = parseEditedMessageId(message.id);
    if (parsedId === null) continue;
    if (parseEditedMessagePrompt(message.text) === null) continue;
    originalIdByEditId.set(message.id, parsedId.originalMessageId);
    let targetId = parsedId.originalMessageId;
    while (true) {
      const list = editsByOriginalId.get(targetId);
      if (list === undefined) editsByOriginalId.set(targetId, [message]);
      else list.push(message);
      const parent = parseEditedMessageId(targetId);
      if (parent === null) break;
      targetId = parent.originalMessageId;
    }
  }
  return { editsByOriginalId, originalIdByEditId };
}

/** Cheap signature of edit links so memoized timelines skip rebuilds while streaming. */
export function editedMessagesSignature(messages: ReadonlyArray<EditLinkMessageLike>): string {
  let signature = "";
  for (const message of messages) {
    if (message.role !== "user" || message.senderThreadId) continue;
    const parsedId = parseEditedMessageId(message.id);
    if (parsedId !== null) {
      signature += `${message.id}>${parsedId.originalMessageId};`;
    }
  }
  return signature;
}
