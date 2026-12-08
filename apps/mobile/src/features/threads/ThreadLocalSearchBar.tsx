import type { LegendListRef } from "@legendapp/list/react-native";
import {
  MAX_CHAT_LOCAL_SEARCH_QUERY_LENGTH,
  pickInitialChatSearchMatchIndex,
  projectMarkdownToSearchText,
  searchChatRows,
  stepChatSearchMatchIndex,
  type ChatLocalSearchMatch,
  type ChatLocalSearchMode,
  type ChatSearchableRow,
} from "@t3tools/client-runtime/state/chat-local-search";
import { redactSensitiveTextInline } from "@t3tools/shared/sensitiveTextRedaction";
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

function buildMobileSearchableRows(feed: ReadonlyArray<ThreadFeedEntry>): ChatSearchableRow[] {
  const rows: ChatSearchableRow[] = [];
  for (let rowIndex = 0; rowIndex < feed.length; rowIndex += 1) {
    const entry = feed[rowIndex]!;
    if (entry.type === "message") {
      const rawText = entry.message.text.trim();
      if (rawText.length > 0) {
        rows.push({
          rowIndex,
          rowId: entry.id,
          kind: "message",
          rawText,
          renderedText: projectMarkdownToSearchText(rawText),
        });
      }
      continue;
    }
    if (entry.type === "thought") {
      const rawText = entry.text.trim();
      if (rawText.length > 0) {
        rows.push({
          rowIndex,
          rowId: entry.id,
          kind: "thought",
          rawText,
          renderedText: projectMarkdownToSearchText(rawText),
        });
      }
      continue;
    }
    if (entry.type === "activity-group") {
      const parts: string[] = [];
      for (const act of entry.activities) {
        if (act.summary) parts.push(act.summary);
        if (act.detail) parts.push(act.detail);
      }
      const rawText = parts.join("\n").trim();
      if (rawText.length > 0) {
        rows.push({
          rowIndex,
          rowId: entry.id,
          kind: "work",
          rawText,
          renderedText: rawText,
        });
      }
    }
  }
  return rows;
}

function redactSnippetParts(snippet: ChatLocalSearchMatch["snippet"]): {
  readonly before: string;
  readonly match: string;
  readonly after: string;
} {
  const combined = `${snippet.before}${snippet.match}${snippet.after}`;
  const redacted = redactSensitiveTextInline(combined);
  if (redacted.length === combined.length) {
    const matchEnd = snippet.before.length + snippet.match.length;
    return {
      before: redacted.slice(0, snippet.before.length),
      match: redacted.slice(snippet.before.length, matchEnd),
      after: redacted.slice(matchEnd),
    };
  }
  return {
    before: redactSensitiveTextInline(snippet.before),
    match: redactSensitiveTextInline(snippet.match),
    after: redactSensitiveTextInline(snippet.after),
  };
}

export function ThreadLocalSearchBar(props: {
  readonly feed: ReadonlyArray<ThreadFeedEntry>;
  readonly listRef: RefObject<LegendListRef | null>;
  readonly topInset?: number;
  readonly onClose: () => void;
}) {
  const { feed, listRef, topInset = 0, onClose } = props;
  const iconColor = useThemeColor("--color-icon");
  const iconSubtleColor = useThemeColor("--color-icon-subtle");
  const primaryFgColor = useThemeColor("--color-primary-foreground");

  const [query, setQuery] = useState("");
  const deferredQuery = useDeferredValue(query);
  const [mode, setMode] = useState<ChatLocalSearchMode>("fuzzy");
  const [markdownSource, setMarkdownSource] = useState(false);
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);

  const searchableRows = useMemo(() => buildMobileSearchableRows(feed), [feed]);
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
  const queryKey = `${deferredQuery}\u0000${mode}\u0000${caseSensitive}\u0000${markdownSource}`;
  const lastQueryKeyRef = useRef(queryKey);

  useEffect(() => {
    if (lastQueryKeyRef.current !== queryKey) {
      lastQueryKeyRef.current = queryKey;
      setActiveIndex(pickInitialChatSearchMatchIndex(matches));
    } else if (matchCount === 0) {
      setActiveIndex(-1);
    } else if (activeIndex < 0 || activeIndex >= matchCount) {
      setActiveIndex(pickInitialChatSearchMatchIndex(matches));
    }
  }, [activeIndex, matchCount, matches, queryKey]);

  const activeMatch =
    activeIndex >= 0 && activeIndex < matchCount ? (matches[activeIndex] ?? null) : null;

  useEffect(() => {
    if (!activeMatch) return;
    listRef.current?.scrollToIndex({
      index: activeMatch.rowIndex,
      animated: true,
      viewPosition: 0.35,
    });
  }, [activeMatch, listRef]);

  const step = useCallback(
    (delta: 1 | -1) => {
      if (matchCount === 0) return;
      setActiveIndex((current) => stepChatSearchMatchIndex(current, matchCount, delta));
    },
    [matchCount],
  );

  const hasQuery = query.trim().length > 0;
  const countLabel = !hasQuery
    ? ""
    : matchCount === 0
      ? "0"
      : `${Math.min(activeIndex + 1, matchCount)}/${matchCount}${result.truncated ? "+" : ""}`;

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
          placeholder={markdownSource ? "Find in Markdown…" : "Find in chat…"}
          returnKeyType="search"
          value={query}
          onChangeText={setQuery}
          onSubmitEditing={() => step(1)}
          className="min-h-9 flex-1 text-base text-foreground"
        />
        {countLabel ? (
          <Text
            accessibilityLiveRegion="polite"
            className={
              matchCount === 0
                ? "text-xs font-t3-medium text-danger-foreground"
                : "text-xs font-t3-medium text-foreground-muted"
            }
          >
            {countLabel}
          </Text>
        ) : null}
        <Pressable
          accessibilityLabel="Previous match"
          accessibilityRole="button"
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

        {!markdownSource && hasQuery && matchCount === 0 && result.rawMarkdownFallbackCount > 0 ? (
          <Pressable
            accessibilityLabel="Switch to Markdown source search"
            accessibilityRole="button"
            onPress={() => setMarkdownSource(true)}
            className="min-h-8 justify-center rounded-full bg-subtle-strong px-2.5 py-1"
          >
            <Text className="text-xs font-t3-medium text-primary">
              {result.rawMarkdownFallbackCount} in MD
            </Text>
          </Pressable>
        ) : null}
      </View>

      {markdownSource && activeMatch
        ? (() => {
            const safeSnippet = redactSnippetParts(activeMatch.snippet);
            return (
              <View className="mt-1.5 rounded-lg bg-subtle px-2 py-1">
                <Text className="text-xs text-foreground-muted" numberOfLines={1}>
                  L{activeMatch.snippet.lineNumber} · {safeSnippet.before}
                  <Text className="font-t3-bold text-foreground">{safeSnippet.match}</Text>
                  {safeSnippet.after}
                </Text>
              </View>
            );
          })()
        : null}
    </View>
  );
}
