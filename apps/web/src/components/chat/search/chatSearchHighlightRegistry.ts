import type { ChatLocalSearchMatch } from "@t3tools/client-runtime/state/chat-local-search";
import {
  foldTextPreservingLength,
  projectMarkdownToSearchText,
} from "@t3tools/client-runtime/state/chat-local-search";

const HIGHLIGHT_MATCH_NAME = "chat-find-match";
const HIGHLIGHT_ACTIVE_NAME = "chat-find-active";

interface PaneHighlightBucket {
  readonly matches: ReadonlyArray<AbstractRange>;
  readonly active: ReadonlyArray<AbstractRange>;
}

const highlightsByPane = new Map<string, PaneHighlightBucket>();

interface HighlightRegistryLike {
  set: (name: string, value: unknown) => void;
  delete: (name: string) => boolean;
}

function getCssHighlights(): HighlightRegistryLike | null {
  if (typeof CSS === "undefined") return null;
  const candidate = (CSS as unknown as { highlights?: HighlightRegistryLike }).highlights;
  return candidate && typeof candidate.set === "function" ? candidate : null;
}

function createHighlightObject(ranges: ReadonlyArray<AbstractRange>): unknown {
  const HighlightCtor = (
    globalThis as unknown as { Highlight?: new (...args: AbstractRange[]) => unknown }
  ).Highlight;
  if (typeof HighlightCtor !== "function") return null;
  return new HighlightCtor(...ranges);
}

function syncDocumentHighlights(): void {
  const registry = getCssHighlights();
  if (!registry) return;

  const allMatches: AbstractRange[] = [];
  const allActive: AbstractRange[] = [];
  for (const bucket of highlightsByPane.values()) {
    for (const range of bucket.matches) allMatches.push(range);
    for (const range of bucket.active) allActive.push(range);
  }

  if (allMatches.length > 0) {
    const highlight = createHighlightObject(allMatches);
    if (highlight !== null) registry.set(HIGHLIGHT_MATCH_NAME, highlight);
  } else {
    registry.delete(HIGHLIGHT_MATCH_NAME);
  }

  if (allActive.length > 0) {
    const highlight = createHighlightObject(allActive);
    if (highlight !== null) registry.set(HIGHLIGHT_ACTIVE_NAME, highlight);
  } else {
    registry.delete(HIGHLIGHT_ACTIVE_NAME);
  }
}

export function setChatSearchHighlightsForPane(
  paneId: string,
  matches: ReadonlyArray<AbstractRange>,
  active: ReadonlyArray<AbstractRange>,
): void {
  if (matches.length === 0 && active.length === 0) {
    highlightsByPane.delete(paneId);
  } else {
    highlightsByPane.set(paneId, { matches, active });
  }
  syncDocumentHighlights();
}

export function clearChatSearchHighlightsForPane(paneId: string): void {
  if (!highlightsByPane.delete(paneId)) return;
  syncDocumentHighlights();
}

interface IndexedTextNode {
  readonly node: Text;
  readonly start: number;
  readonly end: number;
}

const SKIP_ELEMENT_SELECTOR =
  'button, svg, style, script, [data-chat-search-ignore], [data-chat-local-search-bar], [aria-hidden="true"], .sr-only';

function collectSearchableTextNodes(root: Element): {
  readonly nodes: IndexedTextNode[];
  readonly text: string;
} {
  const nodes: IndexedTextNode[] = [];
  const parts: string[] = [];
  let offset = 0;

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      if (parent.closest(SKIP_ELEMENT_SELECTOR) !== null) {
        return NodeFilter.FILTER_REJECT;
      }
      const value = node.nodeValue ?? "";
      return value.length > 0 ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
    },
  });

  for (let current = walker.nextNode(); current !== null; current = walker.nextNode()) {
    const textNode = current as Text;
    const value = textNode.nodeValue ?? "";
    const start = offset;
    const end = start + value.length;
    nodes.push({ node: textNode, start, end });
    parts.push(value);
    offset = end;
  }

  return { nodes, text: parts.join("") };
}

/** Index of the text node whose `[start, end)` contains `offset`, or -1. O(log N). */
function findNodeIndexContaining(nodes: ReadonlyArray<IndexedTextNode>, offset: number): number {
  let low = 0;
  let high = nodes.length - 1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    const entry = nodes[mid]!;
    if (offset < entry.start) high = mid - 1;
    else if (offset >= entry.end) low = mid + 1;
    else return mid;
  }
  return -1;
}

function resolveDomOffsets(
  nodes: ReadonlyArray<IndexedTextNode>,
  startOffset: number,
  endOffset: number,
): StaticRangeInit | null {
  if (endOffset <= startOffset || nodes.length === 0) return null;
  const startIndex = findNodeIndexContaining(nodes, startOffset);
  // The end offset is exclusive, so it lives in the node containing its last character.
  const endIndex = findNodeIndexContaining(nodes, endOffset - 1);
  if (startIndex === -1 || endIndex === -1) return null;
  const startEntry = nodes[startIndex]!;
  const endEntry = nodes[endIndex]!;
  return {
    startContainer: startEntry.node,
    startOffset: startOffset - startEntry.start,
    endContainer: endEntry.node,
    endOffset: endOffset - endEntry.start,
  };
}

/** A live `Range`: needed where layout is read (`getBoundingClientRect`) for scrolling. */
function createLiveRange(bounds: StaticRangeInit): Range | null {
  try {
    const range = document.createRange();
    range.setStart(bounds.startContainer, bounds.startOffset);
    range.setEnd(bounds.endContainer, bounds.endOffset);
    return range;
  } catch {
    return null;
  }
}

/**
 * Inactive matches only feed CSS Custom Highlights, which accept `StaticRange`. Static
 * ranges are not tracked by the document, so thousands of them cost nothing on each DOM
 * mutation of a streaming chat, unlike live `Range`s. Falls back to a live range where
 * `StaticRange` is missing.
 */
function createPaintOnlyRange(bounds: StaticRangeInit): AbstractRange | null {
  if (typeof StaticRange !== "function") return createLiveRange(bounds);
  try {
    return new StaticRange(bounds);
  } catch {
    return null;
  }
}

function compactContextChars(value: string): string {
  return value.replace(/[^\p{L}\p{N}]+/gu, "");
}

/**
 * How many occurrences of a needle are scored around the cursor. Matches arrive in
 * document order, so the right occurrence is almost always the first one at or after
 * the cursor; the window only absorbs drift from Markdown source that has no DOM text
 * (link hrefs, fences). Bounding it keeps a row with thousands of hits linear instead
 * of scoring every occurrence for every match.
 */
const CONTEXT_WINDOW_FORWARD = 32;
const CONTEXT_WINDOW_BACKWARD = 8;
const CONTEXT_CHARS = 24;
const CONTEXT_SLICE = 64;

function scoreOccurrence(
  foldedDom: string,
  occurrence: number,
  needleLength: number,
  targetBefore: string,
  targetAfter: string,
): number {
  let score = 0;
  if (targetBefore.length > 0) {
    const domBefore = compactContextChars(
      foldedDom.slice(Math.max(0, occurrence - CONTEXT_SLICE), occurrence),
    );
    let matched = 0;
    while (
      matched < targetBefore.length &&
      matched < domBefore.length &&
      targetBefore[targetBefore.length - 1 - matched] === domBefore[domBefore.length - 1 - matched]
    ) {
      matched += 1;
    }
    score += matched;
  }
  if (targetAfter.length > 0) {
    const afterStart = occurrence + needleLength;
    const domAfter = compactContextChars(
      foldedDom.slice(afterStart, Math.min(foldedDom.length, afterStart + CONTEXT_SLICE)),
    );
    let matched = 0;
    while (
      matched < targetAfter.length &&
      matched < domAfter.length &&
      targetAfter[matched] === domAfter[matched]
    ) {
      matched += 1;
    }
    score += matched;
  }
  return score;
}

/**
 * Picks the DOM occurrence of `needle` whose surrounding text best matches the
 * Markdown snippet context. Candidates are visited nearest-first (forward from the
 * cursor, then backward), so the first candidate with a perfect context score wins
 * immediately and ties keep the nearest forward occurrence.
 */
function findBestContextualDomOccurrence(
  foldedDom: string,
  needle: string,
  minCursor: number,
  beforeContext: string,
  afterContext: string,
): number {
  const step = Math.max(1, needle.length);
  const forward: number[] = [];
  for (
    let idx = foldedDom.indexOf(needle, minCursor);
    idx !== -1 && forward.length < CONTEXT_WINDOW_FORWARD;
    idx = foldedDom.indexOf(needle, idx + step)
  ) {
    forward.push(idx);
  }
  const backward: number[] = [];
  for (
    let idx = minCursor > 0 ? foldedDom.lastIndexOf(needle, minCursor - 1) : -1;
    idx !== -1 && backward.length < CONTEXT_WINDOW_BACKWARD;
    idx = idx > 0 ? foldedDom.lastIndexOf(needle, idx - 1) : -1
  ) {
    backward.push(idx);
  }
  const candidates = forward.concat(backward);
  if (candidates.length <= 1) return candidates[0] ?? -1;

  const targetBefore = compactContextChars(beforeContext).slice(-CONTEXT_CHARS);
  const targetAfter = compactContextChars(afterContext).slice(0, CONTEXT_CHARS);
  if (targetBefore.length === 0 && targetAfter.length === 0) return candidates[0]!;

  const perfectScore = targetBefore.length + targetAfter.length;
  let bestIdx = candidates[0]!;
  let bestScore = -1;
  for (const occurrence of candidates) {
    const score = scoreOccurrence(foldedDom, occurrence, needle.length, targetBefore, targetAfter);
    if (score > bestScore) {
      bestScore = score;
      bestIdx = occurrence;
      if (score === perfectScore) break;
    }
  }
  return bestIdx;
}

/**
 * Resolves DOM `Range` objects for every search match inside a single mounted
 * timeline row, seamlessly spanning inline Markdown elements (`<strong>`,
 * `<code>`, `<a>`, Shiki spans) without mutating React's DOM.
 */
export function buildDomHighlightRangesForRow(
  rowElement: Element,
  rowMatches: ReadonlyArray<ChatLocalSearchMatch>,
  activeMatchId: string | null,
  caseSensitive: boolean,
): {
  readonly matchRanges: AbstractRange[];
  readonly activeRanges: Range[];
} {
  if (rowMatches.length === 0) return { matchRanges: [], activeRanges: [] };
  const { nodes, text } = collectSearchableTextNodes(rowElement);
  if (nodes.length === 0 || text.length === 0) return { matchRanges: [], activeRanges: [] };

  const foldedDom = caseSensitive ? text : foldTextPreservingLength(text);
  const matchRanges: AbstractRange[] = [];
  const activeRanges: Range[] = [];
  let cursor = 0;

  for (const match of rowMatches) {
    const isActive = match.id === activeMatchId;
    let spanCursor = cursor;
    let firstSpanEnd = -1;
    const isMarkdown = match.source === "markdown";
    const beforeContext = isMarkdown
      ? (() => {
          const raw = projectMarkdownToSearchText(match.snippet.before.replace(/^…/u, ""));
          return caseSensitive ? raw : foldTextPreservingLength(raw);
        })()
      : "";
    const afterContext = isMarkdown
      ? (() => {
          const raw = projectMarkdownToSearchText(match.snippet.after.replace(/…$/u, ""));
          return caseSensitive ? raw : foldTextPreservingLength(raw);
        })()
      : "";

    for (let spanIdx = 0; spanIdx < match.spans.length; spanIdx += 1) {
      const span = match.spans[spanIdx]!;
      const candidateText = isMarkdown
        ? projectMarkdownToSearchText(span.text).trim() || span.text
        : span.text;
      if (candidateText.length === 0) continue;
      const needle = caseSensitive ? candidateText : foldTextPreservingLength(candidateText);

      let foundAt = -1;
      if (isMarkdown && spanIdx === 0) {
        foundAt = findBestContextualDomOccurrence(
          foldedDom,
          needle,
          spanCursor,
          beforeContext,
          match.spans.length === 1 ? afterContext : "",
        );
      } else {
        foundAt = foldedDom.indexOf(needle, spanCursor);
        if (foundAt === -1 && spanCursor > 0) {
          // Fallback from start of row if whitespace normalization shifted earlier cursor.
          foundAt = foldedDom.indexOf(needle, 0);
        }
      }
      if (foundAt === -1) continue;

      const foundEnd = foundAt + needle.length;
      const bounds = resolveDomOffsets(nodes, foundAt, foundEnd);
      if (bounds) {
        if (isActive) {
          const range = createLiveRange(bounds);
          if (range) activeRanges.push(range);
        } else {
          const range = createPaintOnlyRange(bounds);
          if (range) matchRanges.push(range);
        }
      }
      spanCursor = foundEnd;
      if (firstSpanEnd === -1) firstSpanEnd = foundEnd;
    }

    if (firstSpanEnd !== -1) {
      cursor = Math.max(cursor, firstSpanEnd);
    }
  }

  return { matchRanges, activeRanges };
}

function scrollRangeHorizontallyIntoView(scrollContainer: HTMLElement, range: Range): void {
  const startNode = range.startContainer;
  let ancestor: HTMLElement | null =
    startNode instanceof HTMLElement ? startNode : startNode.parentElement;
  while (ancestor && ancestor !== scrollContainer) {
    if (ancestor.scrollWidth > ancestor.clientWidth + 1) {
      const overflowX =
        typeof window !== "undefined" ? window.getComputedStyle(ancestor).overflowX : "";
      if (overflowX === "auto" || overflowX === "scroll") {
        const rangeRect = range.getBoundingClientRect();
        const ancestorRect = ancestor.getBoundingClientRect();
        if (rangeRect.width > 0 && ancestorRect.width > 0) {
          const padding = 16;
          if (
            rangeRect.left < ancestorRect.left + padding ||
            rangeRect.right > ancestorRect.right - padding
          ) {
            const desiredLeft = ancestorRect.left + (ancestorRect.width - rangeRect.width) / 2;
            const deltaX = rangeRect.left - desiredLeft;
            ancestor.scrollLeft = Math.max(0, ancestor.scrollLeft + deltaX);
          }
        }
      }
    }
    ancestor = ancestor.parentElement;
  }
}

/** Scrolls a matched DOM `Range` comfortably into view inside its vertical and horizontal scroll containers. */
export function scrollDomRangeIntoView(
  scrollContainer: HTMLElement | null,
  range: Range,
  topReservePx = 68,
): void {
  if (!scrollContainer) return;
  const rangeRect = range.getBoundingClientRect();
  if (rangeRect.width === 0 && rangeRect.height === 0) return;
  const containerRect = scrollContainer.getBoundingClientRect();
  const visibleTop = containerRect.top + topReservePx;
  const visibleBottom = containerRect.bottom - 36;
  if (rangeRect.top < visibleTop || rangeRect.bottom > visibleBottom) {
    const desiredTop = containerRect.top + containerRect.height * 0.35;
    const delta = rangeRect.top - desiredTop;
    scrollContainer.scrollTop = Math.max(0, scrollContainer.scrollTop + delta);
  }
  scrollRangeHorizontallyIntoView(scrollContainer, range);
}
