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
import { registerChatLocalSearchTarget } from "./chatLocalSearchRegistry";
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
  readonly claimManualNavigation: (towardEnd: boolean) => void;
  readonly onEnsureThoughtExpanded: (rowId: string) => void;
}

export interface ChatLocalSearchController {
  readonly open: boolean;
  readonly query: string;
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
  const [activeIndex, setActiveIndex] = useState(-1);
  const [focusRequestId, setFocusRequestId] = useState(0);
  const [navNonce, setNavNonce] = useState(0);

  const restoreFocusRef = useRef<HTMLElement | null>(null);
  const previousThreadKeyRef = useRef(routeThreadKey);
  const openRef = useRef(open);
  openRef.current = open;
  const availableRef = useRef(available);
  availableRef.current = available;
  const paneRef = useRef(paneElement);
  paneRef.current = paneElement;
  const externalRootRef = useRef(rootRef);
  externalRootRef.current = rootRef;

  // Reset search state cleanly when navigating to a different thread.
  useEffect(() => {
    if (previousThreadKeyRef.current !== routeThreadKey) {
      previousThreadKeyRef.current = routeThreadKey;
      setOpen(false);
      setActiveIndex(-1);
      clearChatSearchHighlightsForPane(paneId);
    }
  }, [paneId, routeThreadKey]);

  // Lazy index: perform zero search work while the find bar is closed.
  const searchableRows = useMemo(
    () => (open ? buildSearchableRows(rows, proposedPlanMarkdowns) : []),
    [open, proposedPlanMarkdowns, rows],
  );

  const searchResult = useMemo(
    () =>
      open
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
    [caseSensitive, deferredQuery, markdownSource, mode, open, searchableRows],
  );

  const matches = searchResult.matches;
  const matchCount = matches.length;

  // Keep activeIndex valid and auto-select the highest-scoring / freshest match when query/options change.
  const queryOptionsKey = `${deferredQuery}\u0000${mode}\u0000${caseSensitive}\u0000${markdownSource}`;
  const lastQueryOptionsKeyRef = useRef(queryOptionsKey);
  const resolvedActiveIndex = useMemo(() => {
    if (!open || matchCount === 0) return -1;
    if (activeIndex >= 0 && activeIndex < matchCount) return activeIndex;
    return pickInitialChatSearchMatchIndex(matches);
  }, [activeIndex, matchCount, matches, open]);

  useEffect(() => {
    if (!open) {
      setActiveIndex(-1);
      return;
    }
    if (lastQueryOptionsKeyRef.current !== queryOptionsKey) {
      lastQueryOptionsKeyRef.current = queryOptionsKey;
      setActiveIndex(pickInitialChatSearchMatchIndex(matches));
      setNavNonce((n) => n + 1);
    } else if (matchCount === 0) {
      if (activeIndex !== -1) setActiveIndex(-1);
    } else if (activeIndex < 0 || activeIndex >= matchCount) {
      setActiveIndex(pickInitialChatSearchMatchIndex(matches));
    }
  }, [activeIndex, matchCount, matches, open, queryOptionsKey]);

  const activeMatch =
    resolvedActiveIndex >= 0 && resolvedActiveIndex < matchCount
      ? (matches[resolvedActiveIndex] ?? null)
      : null;
  const activeMatchId = activeMatch?.id ?? null;
  const activeRowId = open ? (activeMatch?.rowId ?? null) : null;

  const openFind = useCallback((initialQuery?: string) => {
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
  }, []);

  const closeFind = useCallback(() => {
    setOpen(false);
    setActiveIndex(-1);
    clearChatSearchHighlightsForPane(paneId);
    const restore = restoreFocusRef.current;
    restoreFocusRef.current = null;
    if (restore && restore.isConnected) {
      requestAnimationFrame(() => {
        restore.focus();
      });
    }
  }, [paneId]);

  const stepMatch = useCallback(
    (delta: 1 | -1) => {
      if (matchCount === 0) return;
      setActiveIndex((current) => stepChatSearchMatchIndex(current, matchCount, delta));
      setNavNonce((n) => n + 1);
    },
    [matchCount],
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

  // Auto-expand folded thoughts and scroll the virtualized list to the active match.
  useEffect(() => {
    if (!open || !activeMatch) return;
    if (activeMatch.rowKind === "thought") {
      onEnsureThoughtExpanded(activeMatch.rowId);
    }
    claimManualNavigation(false);
    void listRef.current?.scrollToIndex({
      index: activeMatch.rowIndex,
      animated: false,
      viewPosition: 0.35,
    });
  }, [activeMatch, claimManualNavigation, listRef, navNonce, onEnsureThoughtExpanded, open]);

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

  // Paint CSS Custom Highlights across mounted rows and re-sync when LegendList mounts rows on scroll.
  const shouldScrollActiveRangeRef = useRef(false);
  useEffect(() => {
    shouldScrollActiveRangeRef.current = open && activeMatch !== null;
  }, [activeMatch, navNonce, open]);

  useEffect(() => {
    if (!open || !viewportElement || matchesByRowId.size === 0) {
      clearChatSearchHighlightsForPane(paneId);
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
        scrollDomRangeIntoView(scrollContainer, activeRowScrollRange);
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
    };
  }, [activeMatchId, caseSensitive, matchesByRowId, navNonce, open, paneId, viewportElement]);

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
    open,
    query,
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
  };
}
