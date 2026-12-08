import type { LegendListRef } from "@legendapp/list/react-native";
import {
  CHAT_LOCAL_SEARCH_PENDING_HISTORY_DISARM_MS,
  createPendingChatSearchScrollState,
  MAX_CHAT_LOCAL_SEARCH_QUERY_LENGTH,
  pickInitialChatSearchMatchIndex,
  resolvePendingChatSearchScroll,
  searchChatRows,
  stepChatSearchMatchIndex,
  type ChatLocalSearchMode,
  type PendingChatSearchScrollState,
} from "@t3tools/client-runtime/state/chat-local-search";
import type { TurnId } from "@t3tools/contracts";
import {
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text, AppTextInput as TextInput } from "../../components/AppText";
import type { ThreadFeedEntry } from "../../lib/threadActivity";
import { useThemeColor } from "../../lib/useThemeColor";
import {
  buildMobileSearchableRows,
  collectCollapsedFoldTurnIds,
  collectCollapsedWorkGroupIds,
} from "./threadLocalSearch";

export function ThreadLocalSearchBar(props: {
  readonly presentedFeed: ReadonlyArray<ThreadFeedEntry>;
  readonly listRef: RefObject<LegendListRef | null>;
  readonly topInset?: number;
  readonly hasOlderHistory?: boolean;
  readonly olderHistoryLoading?: boolean;
  readonly onLoadOlderHistory?: () => void;
  readonly onEnsureRowExpanded?: (rowId: string) => void;
  readonly onExpandFoldedForSearch?: (
    turnIds: readonly TurnId[],
    workGroupIds: readonly string[],
  ) => void;
  readonly onActiveRowIdChange?: (rowId: string | null) => void;
  readonly onClose: () => void;
}) {
  const {
    presentedFeed,
    listRef,
    topInset = 0,
    hasOlderHistory = false,
    olderHistoryLoading = false,
    onLoadOlderHistory,
    onEnsureRowExpanded,
    onExpandFoldedForSearch,
    onActiveRowIdChange,
    onClose,
  } = props;
  const iconColor = useThemeColor("--color-icon");
  const iconSubtleColor = useThemeColor("--color-icon-subtle");
  const primaryFgColor = useThemeColor("--color-primary-foreground");

  const [query, setQuery] = useState("");
  const deferredQuery = useDeferredValue(query);
  const [mode, setMode] = useState<ChatLocalSearchMode>("fuzzy");
  const [markdownSource, setMarkdownSource] = useState(false);
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [selection, setSelection] = useState<{ readonly key: string; readonly index: number }>({
    key: "",
    index: -1,
  });
  const [navNonce, setNavNonce] = useState(0);

  const searchableRows = useMemo(() => buildMobileSearchableRows(presentedFeed), [presentedFeed]);
  const collapsedFoldTurnIds = useMemo(
    () => collectCollapsedFoldTurnIds(presentedFeed),
    [presentedFeed],
  );
  const collapsedWorkGroupIds = useMemo(
    () => collectCollapsedWorkGroupIds(presentedFeed),
    [presentedFeed],
  );
  const hasCollapsedFolds = collapsedFoldTurnIds.length > 0 || collapsedWorkGroupIds.length > 0;
  const result = useMemo(
    () =>
      searchChatRows(searchableRows, deferredQuery, {
        mode,
        caseSensitive,
        markdownSource,
      }),
    [caseSensitive, deferredQuery, markdownSource, mode, searchableRows],
  );

  const matches = result.matches;
  const matchCount = matches.length;
  const matchesRef = useRef(matches);
  matchesRef.current = matches;

  const queryKey = `${deferredQuery}\u0000${mode}\u0000${caseSensitive}\u0000${markdownSource}`;
  const resolvedActiveIndex = useMemo(() => {
    if (matchCount === 0) return -1;
    if (selection.key === queryKey && selection.index >= 0 && selection.index < matchCount) {
      return selection.index;
    }
    return pickInitialChatSearchMatchIndex(matches);
  }, [matchCount, matches, queryKey, selection]);

  const activeMatch =
    resolvedActiveIndex >= 0 && resolvedActiveIndex < matchCount
      ? (matches[resolvedActiveIndex] ?? null)
      : null;
  const activeMatchRef = useRef(activeMatch);
  activeMatchRef.current = activeMatch;

  useEffect(() => {
    onActiveRowIdChange?.(activeMatch?.rowId ?? null);
  }, [activeMatch?.rowId, onActiveRowIdChange]);

  useEffect(() => () => onActiveRowIdChange?.(null), [onActiveRowIdChange]);

  // Only scroll on explicit navigation (query/option/mode change, Next/Prev, or
  // explicit "Expand folded" / "Load earlier" uncovering matches). Strictly one-shot
  // so a 0-match, manual step, or failed load/expand disarms immediately.
  const pendingScrollAfterLoadRef = useRef<PendingChatSearchScrollState | null>(null);
  const pendingScrollDisarmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearPendingScroll = useCallback(() => {
    if (pendingScrollDisarmTimerRef.current !== null) {
      clearTimeout(pendingScrollDisarmTimerRef.current);
      pendingScrollDisarmTimerRef.current = null;
    }
    pendingScrollAfterLoadRef.current = null;
  }, []);

  useEffect(() => clearPendingScroll, [clearPendingScroll]);

  useEffect(() => {
    clearPendingScroll();
  }, [clearPendingScroll, queryKey]);

  useEffect(() => {
    const pending = pendingScrollAfterLoadRef.current;
    if (!pending) return;
    const outcome = resolvePendingChatSearchScroll(pending, {
      rowCount: presentedFeed.length,
      matches: matchesRef.current,
      hasOlderHistory,
      olderHistoryLoading,
    });
    if (outcome.action === "wait") {
      pendingScrollAfterLoadRef.current = outcome.nextState;
      if (outcome.clearTimer && pendingScrollDisarmTimerRef.current !== null) {
        clearTimeout(pendingScrollDisarmTimerRef.current);
        pendingScrollDisarmTimerRef.current = null;
      }
      return;
    }
    clearPendingScroll();
    if (outcome.action === "select") {
      setSelection({ key: queryKey, index: outcome.index });
      setNavNonce((n) => n + 1);
    }
  }, [
    clearPendingScroll,
    hasOlderHistory,
    matchCount,
    olderHistoryLoading,
    presentedFeed.length,
    queryKey,
  ]);

  const scrollTriggerKey = `${queryKey}\u0000${navNonce}`;
  useEffect(() => {
    const match = activeMatchRef.current;
    if (!match) return;
    if (match.rowKind === "thought") {
      onEnsureRowExpanded?.(match.rowId);
    }
    if (match.rowIndex >= 0 && match.rowIndex < presentedFeed.length) {
      listRef.current?.scrollToIndex({
        index: match.rowIndex,
        animated: true,
        viewPosition: 0.35,
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- intentionally gated on explicit navigation only
  }, [listRef, onEnsureRowExpanded, scrollTriggerKey]);

  const step = useCallback(
    (delta: 1 | -1) => {
      clearPendingScroll();
      const currentMatches = matchesRef.current;
      if (currentMatches.length === 0) return;
      setSelection((current) => {
        const baseIndex =
          current.key === queryKey && current.index >= 0 && current.index < currentMatches.length
            ? current.index
            : pickInitialChatSearchMatchIndex(currentMatches);
        return {
          key: queryKey,
          index: stepChatSearchMatchIndex(baseIndex, currentMatches.length, delta),
        };
      });
      setNavNonce((n) => n + 1);
    },
    [clearPendingScroll, queryKey],
  );

  const effectiveQuery = deferredQuery.trim();
  const isDeferredPending = query.trim() !== effectiveQuery;
  const hasQuery = effectiveQuery.length > 0;
  const showTimedOutNotice =
    !isDeferredPending &&
    hasQuery &&
    result.invalidRegexMessage === null &&
    result.truncated &&
    matchCount === 0;
  const countLabel =
    !hasQuery || isDeferredPending
      ? ""
      : result.invalidRegexMessage !== null
        ? "Invalid"
        : matchCount === 0
          ? result.truncated
            ? "Timed out"
            : "No matches"
          : `${Math.min(resolvedActiveIndex + 1, matchCount)}/${matchCount}${result.truncated ? "+" : ""}`;

  const placeholder =
    mode === "regex"
      ? markdownSource
        ? "Regex in Markdown…"
        : "Regex in chat…"
      : markdownSource
        ? "Find in Markdown…"
        : "Find in chat…";

  return (
    <View
      className="z-20 mx-3 mb-2 rounded-2xl border border-border bg-card px-3 py-2 shadow-sm"
      style={topInset > 0 ? { marginTop: topInset } : undefined}
    >
      <View className="flex-row items-center gap-2">
        <SymbolView name="magnifyingglass" size={16} tintColor={iconSubtleColor} />
        <TextInput
          autoFocus
          accessibilityLabel="Find in chat"
          maxLength={MAX_CHAT_LOCAL_SEARCH_QUERY_LENGTH}
          placeholder={placeholder}
          returnKeyType="search"
          value={query}
          onChangeText={setQuery}
          onSubmitEditing={() => step(1)}
          className="min-h-9 flex-1 text-base text-foreground"
        />
        <Text
          accessibilityLiveRegion="polite"
          className={
            countLabel
              ? result.invalidRegexMessage !== null || matchCount === 0
                ? "text-xs font-t3-medium text-danger-foreground"
                : "text-xs font-t3-medium text-foreground-muted"
              : "pointer-events-none absolute h-0 w-0 opacity-0"
          }
        >
          {countLabel}
        </Text>
        <Pressable
          accessibilityLabel="Previous match"
          accessibilityRole="button"
          hitSlop={4}
          disabled={matchCount === 0}
          onPress={() => step(-1)}
          className="min-h-9 min-w-9 items-center justify-center rounded-lg"
        >
          <SymbolView
            name="chevron.up"
            size={16}
            tintColor={matchCount === 0 ? iconSubtleColor : iconColor}
          />
        </Pressable>
        <Pressable
          accessibilityLabel="Next match"
          accessibilityRole="button"
          hitSlop={4}
          disabled={matchCount === 0}
          onPress={() => step(1)}
          className="min-h-9 min-w-9 items-center justify-center rounded-lg"
        >
          <SymbolView
            name="chevron.down"
            size={16}
            tintColor={matchCount === 0 ? iconSubtleColor : iconColor}
          />
        </Pressable>
        <Pressable
          accessibilityLabel="Close chat search"
          accessibilityRole="button"
          hitSlop={4}
          onPress={onClose}
          className="min-h-9 min-w-9 items-center justify-center rounded-lg"
        >
          <SymbolView name="xmark" size={16} tintColor={iconColor} />
        </Pressable>
      </View>

      <View className="mt-1.5 flex-row flex-wrap items-center gap-1.5">
        <Pressable
          accessibilityLabel="Fuzzy search"
          accessibilityRole="button"
          accessibilityState={{ selected: mode === "fuzzy" }}
          hitSlop={6}
          onPress={() => setMode((current) => (current === "fuzzy" ? "exact" : "fuzzy"))}
          className={
            mode === "fuzzy"
              ? "min-h-8 flex-row items-center gap-1 rounded-full bg-primary px-2.5 py-1"
              : "min-h-8 flex-row items-center gap-1 rounded-full bg-subtle-strong px-2.5 py-1"
          }
        >
          <SymbolView
            name="sparkles"
            size={13}
            tintColor={mode === "fuzzy" ? primaryFgColor : iconSubtleColor}
          />
          <Text
            className={
              mode === "fuzzy"
                ? "text-xs font-t3-medium text-primary-foreground"
                : "text-xs font-t3-medium text-foreground-muted"
            }
          >
            Fuzzy
          </Text>
        </Pressable>

        <Pressable
          accessibilityLabel="Search Markdown source"
          accessibilityRole="button"
          accessibilityState={{ selected: markdownSource }}
          hitSlop={6}
          onPress={() => setMarkdownSource((current) => !current)}
          className={
            markdownSource
              ? "min-h-8 flex-row items-center gap-1 rounded-full bg-primary px-2.5 py-1"
              : "min-h-8 flex-row items-center gap-1 rounded-full bg-subtle-strong px-2.5 py-1"
          }
        >
          <SymbolView
            name="chevron.left.forwardslash.chevron.right"
            size={13}
            tintColor={markdownSource ? primaryFgColor : iconSubtleColor}
          />
          <Text
            className={
              markdownSource
                ? "text-xs font-t3-medium text-primary-foreground"
                : "text-xs font-t3-medium text-foreground-muted"
            }
          >
            Markdown
          </Text>
        </Pressable>

        <Pressable
          accessibilityLabel="Match case"
          accessibilityRole="button"
          accessibilityState={{ selected: caseSensitive }}
          hitSlop={6}
          onPress={() => setCaseSensitive((current) => !current)}
          className={
            caseSensitive
              ? "min-h-8 flex-row items-center rounded-full bg-primary px-2.5 py-1"
              : "min-h-8 flex-row items-center rounded-full bg-subtle-strong px-2.5 py-1"
          }
        >
          <Text
            className={
              caseSensitive
                ? "text-xs font-t3-medium text-primary-foreground"
                : "text-xs font-t3-medium text-foreground-muted"
            }
          >
            Aa
          </Text>
        </Pressable>

        <Pressable
          accessibilityLabel="Use regular expression"
          accessibilityRole="button"
          accessibilityState={{ selected: mode === "regex" }}
          hitSlop={6}
          onPress={() => setMode((current) => (current === "regex" ? "fuzzy" : "regex"))}
          className={
            mode === "regex"
              ? "min-h-8 flex-row items-center rounded-full bg-primary px-2.5 py-1"
              : "min-h-8 flex-row items-center rounded-full bg-subtle-strong px-2.5 py-1"
          }
        >
          <Text
            className={
              mode === "regex"
                ? "text-xs font-t3-medium text-primary-foreground"
                : "text-xs font-t3-medium text-foreground-muted"
            }
          >
            .*
          </Text>
        </Pressable>

        {!isDeferredPending &&
        !markdownSource &&
        hasQuery &&
        result.invalidRegexMessage === null &&
        matchCount === 0 &&
        result.rawMarkdownFallbackCount > 0 ? (
          <Pressable
            accessibilityLabel="Switch to Markdown source search"
            accessibilityRole="button"
            hitSlop={6}
            onPress={() => setMarkdownSource(true)}
            className="min-h-8 justify-center rounded-full bg-subtle-strong px-2.5 py-1"
          >
            <Text className="text-xs font-t3-medium text-primary">
              {result.rawMarkdownFallbackCount} in MD
            </Text>
          </Pressable>
        ) : null}

        {hasQuery && hasCollapsedFolds && onExpandFoldedForSearch ? (
          <Pressable
            accessibilityLabel="Expand folded turns and tool calls to include in search"
            accessibilityRole="button"
            hitSlop={6}
            onPress={() => {
              clearPendingScroll();
              pendingScrollAfterLoadRef.current = createPendingChatSearchScrollState({
                kind: "expand",
                rowCount: presentedFeed.length,
                matches: matchesRef.current,
                olderHistoryLoading: false,
              });
              onExpandFoldedForSearch(collapsedFoldTurnIds, collapsedWorkGroupIds);
            }}
            className="min-h-8 justify-center rounded-full bg-subtle-strong px-2.5 py-1"
          >
            <Text className="text-xs font-t3-medium text-foreground-muted">Expand folded</Text>
          </Pressable>
        ) : null}

        {hasQuery && hasOlderHistory && onLoadOlderHistory ? (
          <Pressable
            accessibilityLabel="Load earlier messages"
            accessibilityRole="button"
            hitSlop={6}
            disabled={olderHistoryLoading}
            onPress={() => {
              clearPendingScroll();
              pendingScrollAfterLoadRef.current = createPendingChatSearchScrollState({
                kind: "history",
                rowCount: presentedFeed.length,
                matches: matchesRef.current,
                olderHistoryLoading: Boolean(olderHistoryLoading),
              });
              if (!olderHistoryLoading) {
                pendingScrollDisarmTimerRef.current = setTimeout(() => {
                  pendingScrollDisarmTimerRef.current = null;
                  if (
                    pendingScrollAfterLoadRef.current &&
                    !pendingScrollAfterLoadRef.current.sawLoading
                  ) {
                    pendingScrollAfterLoadRef.current = null;
                  }
                }, CHAT_LOCAL_SEARCH_PENDING_HISTORY_DISARM_MS);
              }
              onLoadOlderHistory();
            }}
            className="min-h-8 justify-center rounded-full bg-subtle-strong px-2.5 py-1"
          >
            <Text className="text-xs font-t3-medium text-foreground-muted">
              {olderHistoryLoading ? "Loading…" : "Load earlier"}
            </Text>
          </Pressable>
        ) : null}
      </View>

      {!isDeferredPending && result.invalidRegexMessage !== null ? (
        <View className="mt-1.5 rounded-lg bg-subtle px-2 py-1">
          <Text
            accessibilityRole="alert"
            className="text-xs text-danger-foreground"
            numberOfLines={1}
          >
            {result.invalidRegexMessage}
          </Text>
        </View>
      ) : showTimedOutNotice ? (
        <View className="mt-1.5 rounded-lg bg-subtle px-2 py-1">
          <Text className="text-xs text-danger-foreground" numberOfLines={1}>
            Search timed out — try a simpler pattern
          </Text>
        </View>
      ) : !isDeferredPending && markdownSource && activeMatch ? (
        <View className="mt-1.5 rounded-lg bg-subtle px-2 py-1">
          <Text className="text-xs text-foreground-muted" numberOfLines={1}>
            L{activeMatch.snippet.lineNumber} · {activeMatch.snippet.before}
            <Text className="font-t3-bold text-foreground">{activeMatch.snippet.match}</Text>
            {activeMatch.snippet.after}
          </Text>
        </View>
      ) : null}
    </View>
  );
}
