import type { LegendListRef } from "@legendapp/list/react";
import {
  pickInitialChatSearchMatchIndex,
  projectMarkdownToSearchText,
  searchChatRows,
  stepChatSearchMatchIndex,
  type ChatLocalSearchMatch,
  type ChatLocalSearchMode,
  type ChatSearchableRow,
} from "@t3tools/client-runtime/state/chat-local-search";
import { extractAgentStopSignoff } from "@t3tools/shared/agentMode";
import {
  isIncomingMessagesOrigin,
  parseIncomingMessagesText,
} from "@t3tools/shared/incomingMessagesDisplay";
import { hasChatSender, stripSenderIntroduction } from "@t3tools/shared/senderIntroduction";
import {
  useCallback,
  useDeferredValue,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";

import { extractTrailingElementContexts } from "~/lib/elementContext";
import { extractTrailingInterruptedTasksNotice } from "../../../lib/interruptedTasksNotice";
import { extractTrailingPreviewAnnotation } from "~/lib/previewAnnotation";
import { deriveDisplayedUserMessageState } from "~/lib/terminalContext";
import { visibleAssistantMessageText, type MessagesTimelineRow } from "../MessagesTimeline.logic";
import {
  notifyChatLocalSearchAvailabilityChanged,
  registerChatLocalSearchTarget,
} from "./chatLocalSearchRegistry";
import {
  buildDomHighlightRangesForRow,
  clearChatSearchHighlightsForPane,
  scrollDomRangeIntoView,
  setChatSearchHighlightsForPane,
} from "./chatSearchHighlightRegistry";

function extractSearchableUserText(row: Extract<MessagesTimelineRow, { kind: "message" }>): string {
  const incomingMessages = isIncomingMessagesOrigin(row.message)
    ? parseIncomingMessagesText(row.message.text)
    : null;
  const interrupted = extractTrailingInterruptedTasksNotice(
    incomingMessages !== null
      ? incomingMessages.body
      : hasChatSender(row.message)
        ? stripSenderIntroduction(row.message.text)
        : row.message.text,
  );
  const displayed = deriveDisplayedUserMessageState(interrupted.promptText);
  let visibleText = displayed.visibleText;
  while (true) {
    const extracted = extractTrailingPreviewAnnotation(visibleText);
    if (!extracted.annotation) break;
    visibleText = extracted.promptText;
  }
  return extractTrailingElementContexts(visibleText).promptText;
}

function buildSearchableRows(
  rows: ReadonlyArray<MessagesTimelineRow>,
  proposedPlanMarkdowns: ReadonlySet<string>,
): ChatSearchableRow[] {
  const result: ChatSearchableRow[] = [];
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
    const row = rows[rowIndex]!;
    if (row.kind === "message") {
      if (row.message.role === "assistant") {
        const visible = visibleAssistantMessageText(row.message.text, proposedPlanMarkdowns);
        const rawText = row.message.streaming ? visible : extractAgentStopSignoff(visible).text;
        if (rawText.trim().length > 0) {
          result.push({
            rowIndex,
            rowId: row.id,
            kind: "message",
            rawText,
            renderedText: projectMarkdownToSearchText(rawText),
          });
        }
      } else if (row.message.role === "user") {
        const rawText = extractSearchableUserText(row);
        if (rawText.trim().length > 0) {
          result.push({
            rowIndex,
            rowId: row.id,
            kind: "message",
            rawText,
            renderedText: projectMarkdownToSearchText(rawText),
          });
        }
      }
      continue;
    }

    if (row.kind === "thought") {
      if (row.text.trim().length > 0) {
        result.push({
          rowIndex,
          rowId: row.id,
          kind: "thought",
          rawText: row.text,
          renderedText: projectMarkdownToSearchText(row.text),
        });
      }
      continue;
    }

    if (row.kind === "proposed-plan") {
      if (row.proposedPlan.planMarkdown.trim().length > 0) {
        result.push({
          rowIndex,
          rowId: row.id,
          kind: "proposed-plan",
          rawText: row.proposedPlan.planMarkdown,
          renderedText: projectMarkdownToSearchText(row.proposedPlan.planMarkdown),
        });
      }
      continue;
    }

    if (row.kind === "work") {
      const parts: string[] = [];
      for (const entry of row.groupedEntries) {
        if (entry.label) parts.push(entry.label);
        if (entry.detail) parts.push(entry.detail);
        if (entry.command) parts.push(entry.command);
        if (entry.changedFiles?.length) parts.push(entry.changedFiles.join(" "));
      }
      const rawText = parts.join("\n").trim();
      if (rawText.length > 0) {
        result.push({
          rowIndex,
          rowId: row.id,
          kind: "work",
          rawText,
          renderedText: rawText,
        });
      }
    }
  }
  return result;
}

export interface UseChatLocalSearchOptions {
  readonly routeThreadKey: string;
  readonly embeddedSideChat: boolean;
  readonly available: boolean;
  readonly rows: ReadonlyArray<MessagesTimelineRow>;
  readonly proposedPlanMarkdowns: ReadonlySet<string>;
  readonly listRef: RefObject<LegendListRef | null>;
  readonly viewportElement: HTMLDivElement | null;
  readonly paneElement: HTMLDivElement | null;
  readonly rootRef: RefObject<HTMLDivElement | null> | null;
  readonly hasOlderHistory?: boolean;
  readonly olderHistoryLoading: boolean;
  readonly claimManualNavigation: (towardEnd: boolean) => void;
  readonly onEnsureThoughtExpanded: (rowId: string) => void;
}

export interface ChatLocalSearchController {
  readonly open: boolean;
  readonly query: string;
  readonly deferredQuery: string;
  readonly mode: ChatLocalSearchMode;
  readonly caseSensitive: boolean;
  readonly markdownSource: boolean;
  readonly activeIndex: number;
  readonly matchCount: number;
  readonly truncated: boolean;
  readonly invalidRegexMessage: string | null;
  readonly rawMarkdownFallbackCount: number;
  readonly activeMatch: ChatLocalSearchMatch | null;
  readonly activeRowId: string | null;
  readonly focusRequestId: number;
  readonly openFind: (initialQuery?: string) => void;
  readonly closeFind: () => void;
  readonly setQuery: (value: string) => void;
  readonly toggleFuzzy: () => void;
  readonly toggleMarkdownSource: () => void;
  readonly toggleCaseSensitive: () => void;
  readonly toggleRegex: () => void;
  readonly nextMatch: () => void;
  readonly previousMatch: () => void;
  readonly requestScrollOnNextMatch: (kind: "expand" | "history") => void;
}

function clearActiveRowMarkers(viewportElement: HTMLElement | null): void {
  if (!viewportElement) return;
  for (const el of viewportElement.querySelectorAll<HTMLElement>(
    '[data-chat-search-active-row="true"]',
  )) {
    el.removeAttribute("data-chat-search-active-row");
  }
}

export function useChatLocalSearch({
  routeThreadKey,
  embeddedSideChat,
  available,
  rows,
  proposedPlanMarkdowns,
  listRef,
  viewportElement,
  paneElement,
  rootRef,
  hasOlderHistory = true,
  olderHistoryLoading,
  claimManualNavigation,
  onEnsureThoughtExpanded,
}: UseChatLocalSearchOptions): ChatLocalSearchController {
  const paneId = useId();
  const [open, setOpen] = useState(false);
  const [query, setQueryState] = useState("");
  const deferredQuery = useDeferredValue(query);
  const [mode, setMode] = useState<ChatLocalSearchMode>("fuzzy");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [markdownSource, setMarkdownSource] = useState(false);
  const [selection, setSelection] = useState<{ readonly key: string; readonly index: number }>({
    key: "",
    index: -1,
  });
  const [focusRequestId, setFocusRequestId] = useState(0);
  const [navNonce, setNavNonce] = useState(0);

  const isActive = open && available;
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  const previousThreadKeyRef = useRef(routeThreadKey);
  const openRef = useRef(isActive);
  openRef.current = isActive;
  const availableRef = useRef(available);
  availableRef.current = available;
  const paneRef = useRef(paneElement);
  paneRef.current = paneElement;
  const externalRootRef = useRef(rootRef);
  externalRootRef.current = rootRef;

  // Keep reactive command-palette and mobile-menu availability synced with `available`.
  useEffect(() => {
    notifyChatLocalSearchAvailabilityChanged();
  }, [available, paneElement]);

  // Close & clear highlights whenever the chat pane becomes unavailable (e.g. terminal/maximized right panel).
  useEffect(() => {
    if (!available && open) {
      setOpen(false);
      setSelection({ key: "", index: -1 });
      clearChatSearchHighlightsForPane(paneId);
      clearActiveRowMarkers(viewportElement);
    }
  }, [available, open, paneId, viewportElement]);

  // Reset search state cleanly when navigating to a different thread.
  useEffect(() => {
    if (previousThreadKeyRef.current !== routeThreadKey) {
      previousThreadKeyRef.current = routeThreadKey;
      setOpen(false);
      setSelection({ key: "", index: -1 });
      clearChatSearchHighlightsForPane(paneId);
      clearActiveRowMarkers(viewportElement);
    }
  }, [paneId, routeThreadKey, viewportElement]);

  // Lazy index: perform zero search work while the find bar is closed or unavailable.
  const searchableRows = useMemo(
    () => (isActive ? buildSearchableRows(rows, proposedPlanMarkdowns) : []),
    [isActive, proposedPlanMarkdowns, rows],
  );

  const searchResult = useMemo(
    () =>
      isActive
        ? searchChatRows(searchableRows, deferredQuery, {
            mode,
            caseSensitive,
            markdownSource,
          })
        : {
            matches: [],
            truncated: false,
            invalidRegexMessage: null,
            rawMarkdownFallbackCount: 0,
          },
    [caseSensitive, deferredQuery, isActive, markdownSource, mode, searchableRows],
  );

  const matches = searchResult.matches;
  const matchCount = matches.length;
  const matchesRef = useRef(matches);
  matchesRef.current = matches;

  // Derive active index synchronously on render 1 when query/options change (zero double-scroll).
  const queryOptionsKey = `${deferredQuery}\u0000${mode}\u0000${caseSensitive}\u0000${markdownSource}`;
  const resolvedActiveIndex = useMemo(() => {
    if (!isActive || matchCount === 0) return -1;
    if (selection.key === queryOptionsKey && selection.index >= 0 && selection.index < matchCount) {
      return selection.index;
    }
    return pickInitialChatSearchMatchIndex(matches);
  }, [isActive, matchCount, matches, queryOptionsKey, selection]);

  const activeMatch =
    resolvedActiveIndex >= 0 && resolvedActiveIndex < matchCount
      ? (matches[resolvedActiveIndex] ?? null)
      : null;
  const activeMatchRef = useRef(activeMatch);
  activeMatchRef.current = activeMatch;
  const activeMatchId = activeMatch?.id ?? null;
  const activeRowId = isActive ? (activeMatch?.rowId ?? null) : null;

  const openFind = useCallback((initialQuery?: string) => {
    if (!availableRef.current) return;
    if (!openRef.current && typeof document !== "undefined") {
      const current = document.activeElement;
      if (
        current instanceof HTMLElement &&
        current !== document.body &&
        !current.closest("[data-chat-local-search-bar]")
      ) {
        restoreFocusRef.current = current;
      }
    }
    if (initialQuery !== undefined && initialQuery.trim().length > 0) {
      setQueryState(initialQuery);
    }
    setOpen(true);
    setFocusRequestId((n) => n + 1);
    setNavNonce((n) => n + 1);
  }, []);

  const closeFind = useCallback(() => {
    if (pendingScrollDisarmTimerRef.current !== null) {
      clearTimeout(pendingScrollDisarmTimerRef.current);
      pendingScrollDisarmTimerRef.current = null;
    }
    pendingScrollAfterLoadRef.current = null;
    setOpen(false);
    setSelection({ key: "", index: -1 });
    clearChatSearchHighlightsForPane(paneId);
    clearActiveRowMarkers(viewportElement);
    const restore = restoreFocusRef.current;
    restoreFocusRef.current = null;
    if (restore && restore.isConnected) {
      requestAnimationFrame(() => {
        restore.focus();
      });
    }
  }, [paneId, viewportElement]);

  const stepMatch = useCallback(
    (delta: 1 | -1) => {
      const currentMatches = matchesRef.current;
      if (currentMatches.length === 0) return;
      setSelection((current) => {
        const baseIndex =
          current.key === queryOptionsKey &&
          current.index >= 0 &&
          current.index < currentMatches.length
            ? current.index
            : pickInitialChatSearchMatchIndex(currentMatches);
        return {
          key: queryOptionsKey,
          index: stepChatSearchMatchIndex(baseIndex, currentMatches.length, delta),
        };
      });
      setNavNonce((n) => n + 1);
    },
    [queryOptionsKey],
  );

  const nextMatch = useCallback(() => stepMatch(1), [stepMatch]);
  const previousMatch = useCallback(() => stepMatch(-1), [stepMatch]);
  const stepMatchRef = useRef(stepMatch);
  stepMatchRef.current = stepMatch;

  // Register this chat pane for hover-first / focus-second `Cmd+F` & `Cmd+G` targeting.
  useEffect(() => {
    return registerChatLocalSearchTarget({
      id: paneId,
      embeddedSideChat,
      getPaneElement: () => paneRef.current,
      getRootElement: () => externalRootRef.current?.current ?? paneRef.current,
      isAvailable: () => availableRef.current,
      isOpen: () => openRef.current,
      openFind,
      stepMatch: (delta) => stepMatchRef.current(delta),
    });
  }, [embeddedSideChat, openFind, paneId]);

  // Only scroll on explicit navigation (query/option/mode change, Next/Prev/Open,
  // or user-initiated "Expand folded" / "Load earlier" uncovering matches). Strictly
  // one-shot so a 0-match or failed load/expand disarms immediately and streaming never hijacks scroll.
  const pendingScrollAfterLoadRef = useRef<{
    readonly kind: "expand" | "history";
    readonly baselineRowCount: number;
    readonly baselineMatchCount: number;
    readonly baselineMatchIds: ReadonlySet<string>;
    sawLoading: boolean;
  } | null>(null);
  const pendingScrollDisarmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearPendingScroll = useCallback(() => {
    if (pendingScrollDisarmTimerRef.current !== null) {
      clearTimeout(pendingScrollDisarmTimerRef.current);
      pendingScrollDisarmTimerRef.current = null;
    }
    pendingScrollAfterLoadRef.current = null;
  }, []);

  useEffect(() => clearPendingScroll, [clearPendingScroll]);

  const requestScrollOnNextMatch = useCallback(
    (kind: "expand" | "history") => {
      clearPendingScroll();
      pendingScrollAfterLoadRef.current = {
        kind,
        baselineRowCount: rows.length,
        baselineMatchCount: matchesRef.current.length,
        baselineMatchIds: new Set(matchesRef.current.map((match) => match.id)),
        sawLoading: kind === "history" && olderHistoryLoading,
      };
      // If a history request fails or no-ops before toggling `olderHistoryLoading`,
      // disarm automatically so a later streamed token can never hijack scroll.
      if (kind === "history" && !olderHistoryLoading) {
        pendingScrollDisarmTimerRef.current = setTimeout(() => {
          pendingScrollDisarmTimerRef.current = null;
          if (pendingScrollAfterLoadRef.current && !pendingScrollAfterLoadRef.current.sawLoading) {
            pendingScrollAfterLoadRef.current = null;
          }
        }, 1_500);
      }
    },
    [clearPendingScroll, olderHistoryLoading, rows.length],
  );

  useEffect(() => {
    clearPendingScroll();
  }, [clearPendingScroll, queryOptionsKey]);

  useEffect(() => {
    const pending = pendingScrollAfterLoadRef.current;
    if (!pending) return;
    if (!isActive) {
      clearPendingScroll();
      return;
    }
    if (pending.kind === "history") {
      if (olderHistoryLoading) {
        pending.sawLoading = true;
        if (pendingScrollDisarmTimerRef.current !== null) {
          clearTimeout(pendingScrollDisarmTimerRef.current);
          pendingScrollDisarmTimerRef.current = null;
        }
        return;
      }
      if (!pending.sawLoading && rows.length === pending.baselineRowCount) {
        if (!hasOlderHistory) clearPendingScroll();
        return;
      }
    } else if (rows.length === pending.baselineRowCount) {
      return;
    }

    clearPendingScroll();
    const currentMatches = matchesRef.current;
    if (currentMatches.length === 0) return;
    const firstNewIndex = currentMatches.findIndex(
      (match) => !pending.baselineMatchIds.has(match.id),
    );
    if (firstNewIndex === -1 && currentMatches.length <= pending.baselineMatchCount) {
      return;
    }
    const nextIndex =
      pending.baselineMatchCount === 0
        ? pickInitialChatSearchMatchIndex(currentMatches)
        : firstNewIndex !== -1
          ? firstNewIndex
          : 0;
    setSelection({ key: queryOptionsKey, index: nextIndex });
    setNavNonce((n) => n + 1);
  }, [
    clearPendingScroll,
    hasOlderHistory,
    isActive,
    matchCount,
    olderHistoryLoading,
    queryOptionsKey,
    rows.length,
  ]);

  const navigationTriggerKey = `${isActive ? 1 : 0}\u0000${queryOptionsKey}\u0000${navNonce}`;
  const shouldScrollActiveRangeRef = useRef(false);

  useEffect(() => {
    const match = activeMatchRef.current;
    if (!isActive || !match) {
      shouldScrollActiveRangeRef.current = false;
      return;
    }
    shouldScrollActiveRangeRef.current = true;
    if (match.rowKind === "thought") {
      onEnsureThoughtExpanded(match.rowId);
    }
    claimManualNavigation(false);
    void listRef.current?.scrollToIndex({
      index: match.rowIndex,
      animated: false,
      viewPosition: 0.35,
    });
  }, [claimManualNavigation, isActive, listRef, navigationTriggerKey, onEnsureThoughtExpanded]);

  // Group matches by rowId so DOM highlighting only touches mounted timeline rows.
  const matchesByRowId = useMemo(() => {
    const map = new Map<string, ChatLocalSearchMatch[]>();
    for (const match of matches) {
      const bucket = map.get(match.rowId);
      if (bucket) bucket.push(match);
      else map.set(match.rowId, [match]);
    }
    return map;
  }, [matches]);

  // Paint CSS Custom Highlights and mark the active row directly in the DOM so stepping
  // Next/Prev triggers zero React re-renders across mounted timeline rows.
  useEffect(() => {
    if (!isActive || !viewportElement || matchesByRowId.size === 0) {
      clearChatSearchHighlightsForPane(paneId);
      clearActiveRowMarkers(viewportElement);
      return;
    }

    let rafId: number | null = null;
    const syncHighlights = () => {
      rafId = null;
      const allMatchRanges: Range[] = [];
      const allActiveRanges: Range[] = [];
      let activeRowScrollRange: Range | null = null;

      const rowElements = viewportElement.querySelectorAll<HTMLElement>("[data-timeline-row-id]");
      for (const rowEl of rowElements) {
        const rowId = rowEl.dataset.timelineRowId;
        if (!rowId) continue;
        if (rowId === activeRowId) {
          rowEl.setAttribute("data-chat-search-active-row", "true");
        } else if (rowEl.hasAttribute("data-chat-search-active-row")) {
          rowEl.removeAttribute("data-chat-search-active-row");
        }
        const rowMatches = matchesByRowId.get(rowId);
        if (!rowMatches || rowMatches.length === 0) continue;
        const { matchRanges, activeRanges } = buildDomHighlightRangesForRow(
          rowEl,
          rowMatches,
          activeMatchId,
          caseSensitive,
        );
        for (const r of matchRanges) allMatchRanges.push(r);
        for (const r of activeRanges) {
          allActiveRanges.push(r);
          if (activeRowScrollRange === null) activeRowScrollRange = r;
        }
      }

      setChatSearchHighlightsForPane(paneId, allMatchRanges, allActiveRanges);

      if (shouldScrollActiveRangeRef.current && activeRowScrollRange !== null) {
        shouldScrollActiveRangeRef.current = false;
        const scrollContainer =
          viewportElement.querySelector<HTMLElement>(".scrollbar-gutter-both") ?? viewportElement;
        const barEl = viewportElement.querySelector<HTMLElement>("[data-chat-local-search-bar]");
        const barOverlaysScroller =
          barEl !== null &&
          typeof window !== "undefined" &&
          window.getComputedStyle(barEl).position === "absolute";
        const topReservePx = barOverlaysScroller
          ? Math.ceil(barEl.getBoundingClientRect().height) + 20
          : 24;
        scrollDomRangeIntoView(scrollContainer, activeRowScrollRange, topReservePx);
      }
    };

    const scheduleSync = () => {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(syncHighlights);
    };

    syncHighlights();

    const observer =
      typeof MutationObserver !== "undefined" ? new MutationObserver(scheduleSync) : null;
    observer?.observe(viewportElement, { childList: true, subtree: true });

    return () => {
      observer?.disconnect();
      if (rafId !== null) cancelAnimationFrame(rafId);
      clearChatSearchHighlightsForPane(paneId);
      clearActiveRowMarkers(viewportElement);
    };
  }, [
    activeMatchId,
    activeRowId,
    caseSensitive,
    isActive,
    matchesByRowId,
    navigationTriggerKey,
    paneId,
    viewportElement,
  ]);

  useEffect(() => () => clearChatSearchHighlightsForPane(paneId), [paneId]);

  const setQuery = useCallback((value: string) => {
    setQueryState(value);
  }, []);

  const toggleFuzzy = useCallback(() => {
    setMode((current) => (current === "fuzzy" ? "exact" : "fuzzy"));
  }, []);

  const toggleMarkdownSource = useCallback(() => {
    setMarkdownSource((current) => !current);
  }, []);

  const toggleCaseSensitive = useCallback(() => {
    setCaseSensitive((current) => !current);
  }, []);

  const toggleRegex = useCallback(() => {
    setMode((current) => (current === "regex" ? "fuzzy" : "regex"));
  }, []);

  return {
    open: isActive,
    query,
    deferredQuery,
    mode,
    caseSensitive,
    markdownSource,
    activeIndex: resolvedActiveIndex,
    matchCount,
    truncated: searchResult.truncated,
    invalidRegexMessage: searchResult.invalidRegexMessage,
    rawMarkdownFallbackCount: searchResult.rawMarkdownFallbackCount,
    activeMatch,
    activeRowId,
    focusRequestId,
    openFind,
    closeFind,
    setQuery,
    toggleFuzzy,
    toggleMarkdownSource,
    toggleCaseSensitive,
    toggleRegex,
    nextMatch,
    previousMatch,
    requestScrollOnNextMatch,
  };
}
