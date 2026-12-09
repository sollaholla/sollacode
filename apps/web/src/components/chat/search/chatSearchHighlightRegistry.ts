import type { ChatLocalSearchMatch } from "@t3tools/client-runtime/state/chat-local-search";
import {
  foldTextPreservingLength,
  projectMarkdownToSearchText,
} from "@t3tools/client-runtime/state/chat-local-search";

const HIGHLIGHT_MATCH_NAME = "chat-find-match";
const HIGHLIGHT_ACTIVE_NAME = "chat-find-active";

interface PaneHighlightBucket {
  readonly matches: ReadonlyArray<Range>;
  readonly active: ReadonlyArray<Range>;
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

function createHighlightObject(ranges: ReadonlyArray<Range>): unknown {
  const HighlightCtor = (globalThis as unknown as { Highlight?: new (...args: Range[]) => unknown })
    .Highlight;
  if (typeof HighlightCtor !== "function") return null;
  return new HighlightCtor(...ranges);
}

function syncDocumentHighlights(): void {
  const registry = getCssHighlights();
  if (!registry) return;

  const allMatches: Range[] = [];
  const allActive: Range[] = [];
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
  matches: ReadonlyArray<Range>,
  active: ReadonlyArray<Range>,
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

function buildRangeFromDomOffsets(
  nodes: ReadonlyArray<IndexedTextNode>,
  startOffset: number,
  endOffset: number,
): Range | null {
  if (endOffset <= startOffset || nodes.length === 0) return null;
  let startNode: Text | null = null;
  let startLocal = 0;
  let endNode: Text | null = null;
  let endLocal = 0;

  for (const entry of nodes) {
    if (startNode === null && startOffset >= entry.start && startOffset < entry.end) {
      startNode = entry.node;
      startLocal = startOffset - entry.start;
    }
    if (endOffset > entry.start && endOffset <= entry.end) {
      endNode = entry.node;
      endLocal = endOffset - entry.start;
      break;
    }
  }

  if (!startNode || !endNode) return null;
  try {
    const range = document.createRange();
    range.setStart(startNode, startLocal);
    range.setEnd(endNode, endLocal);
    return range;
  } catch {
    return null;
  }
}

function compactContextChars(value: string): string {
  return value.replace(/[^\p{L}\p{N}]+/gu, "");
}

function findBestContextualDomOccurrence(
  foldedDom: string,
  needle: string,
  minCursor: number,
  beforeContext: string,
  afterContext: string,
): number {
  const occurrences: number[] = [];
  let pos = 0;
  while (pos <= foldedDom.length - needle.length && occurrences.length < 2_000) {
    const idx = foldedDom.indexOf(needle, pos);
    if (idx === -1) break;
    occurrences.push(idx);
    pos = idx + Math.max(1, needle.length);
  }
  if (occurrences.length === 2_000 && minCursor > occurrences[occurrences.length - 1]!) {
    let tailPos = minCursor;
    let tailCount = 0;
    while (tailPos <= foldedDom.length - needle.length && tailCount < 256) {
      const idx = foldedDom.indexOf(needle, tailPos);
      if (idx === -1) break;
      occurrences.push(idx);
      tailPos = idx + Math.max(1, needle.length);
      tailCount += 1;
    }
  }
  if (occurrences.length === 0) return -1;
  if (occurrences.length === 1) return occurrences[0]!;

  const targetBefore = compactContextChars(beforeContext).slice(-24);
  const targetAfter = compactContextChars(afterContext).slice(0, 24);
  if (targetBefore.length === 0 && targetAfter.length === 0) {
    const next = occurrences.find((occ) => occ >= minCursor);
    return next ?? occurrences[0]!;
  }

  let bestIdx = occurrences[0]!;
  let bestScore = -1;
  let bestDistance = Number.POSITIVE_INFINITY;

  for (const occ of occurrences) {
    let score = 0;
    if (targetBefore.length > 0) {
      const domBefore = compactContextChars(foldedDom.slice(Math.max(0, occ - 64), occ));
      let matched = 0;
      while (
        matched < targetBefore.length &&
        matched < domBefore.length &&
        targetBefore[targetBefore.length - 1 - matched] ===
          domBefore[domBefore.length - 1 - matched]
      ) {
        matched += 1;
      }
      score += matched;
    }
    if (targetAfter.length > 0) {
      const domAfter = compactContextChars(
        foldedDom.slice(occ + needle.length, Math.min(foldedDom.length, occ + needle.length + 64)),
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
    const distance = occ >= minCursor ? occ - minCursor : foldedDom.length + (minCursor - occ);
    if (score > bestScore || (score === bestScore && distance < bestDistance)) {
      bestScore = score;
      bestDistance = distance;
      bestIdx = occ;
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
  readonly matchRanges: Range[];
  readonly activeRanges: Range[];
} {
  if (rowMatches.length === 0) return { matchRanges: [], activeRanges: [] };
  const { nodes, text } = collectSearchableTextNodes(rowElement);
  if (nodes.length === 0 || text.length === 0) return { matchRanges: [], activeRanges: [] };

  const foldedDom = caseSensitive ? text : foldTextPreservingLength(text);
  const matchRanges: Range[] = [];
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
      const range = buildRangeFromDomOffsets(nodes, foundAt, foundEnd);
      if (range) {
        if (isActive) activeRanges.push(range);
        else matchRanges.push(range);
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
