import {
  MAX_CHAT_LOCAL_SEARCH_QUERY_LENGTH,
  type ChatLocalSearchMatch,
  type ChatLocalSearchMode,
} from "@t3tools/client-runtime/state/chat-local-search";
import {
  CaseSensitiveIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  FileCode2Icon,
  LoaderCircleIcon,
  RegexIcon,
  SearchIcon,
  SparklesIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { cn } from "~/lib/utils";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../ui/tooltip";

export interface ChatLocalSearchBarProps {
  readonly query: string;
  readonly deferredQuery?: string;
  readonly mode: ChatLocalSearchMode;
  readonly caseSensitive: boolean;
  readonly markdownSource: boolean;
  readonly activeIndex: number;
  readonly matchCount: number;
  readonly truncated: boolean;
  readonly invalidRegexMessage: string | null;
  readonly rawMarkdownFallbackCount: number;
  readonly activeMatch: ChatLocalSearchMatch | null;
  readonly focusRequestId: number;
  readonly hasOlderHistory: boolean;
  readonly olderHistoryLoading: boolean;
  readonly collapsedFoldCount?: number;
  readonly onQueryChange: (value: string) => void;
  readonly onToggleFuzzy: () => void;
  readonly onToggleMarkdownSource: () => void;
  readonly onToggleCaseSensitive: () => void;
  readonly onToggleRegex: () => void;
  readonly onNext: () => void;
  readonly onPrevious: () => void;
  readonly onClose: () => void;
  readonly onExpandFoldedTurns?: () => void;
  readonly onLoadOlderHistory?: () => void;
}

const OPTION_TOGGLE_BASE =
  "inline-flex size-9 sm:size-7 shrink-0 cursor-pointer items-center justify-center rounded-md border text-xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring";
const OPTION_TOGGLE_ACTIVE =
  "border-[var(--gold-line)] bg-[var(--gold-tint-strong)] text-amber-800 dark:text-[var(--gold-500)]";
const OPTION_TOGGLE_INACTIVE =
  "border-transparent text-muted-foreground hover:bg-muted/60 hover:text-foreground";

const NAV_BUTTON_CLASS =
  "inline-flex size-9 sm:size-7 shrink-0 cursor-pointer items-center justify-center rounded-md border border-transparent text-muted-foreground outline-none transition-colors hover:bg-muted/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-45";

export function ChatLocalSearchBar({
  query,
  deferredQuery,
  mode,
  caseSensitive,
  markdownSource,
  activeIndex,
  matchCount,
  truncated,
  invalidRegexMessage,
  rawMarkdownFallbackCount,
  activeMatch,
  focusRequestId,
  hasOlderHistory,
  olderHistoryLoading,
  collapsedFoldCount = 0,
  onQueryChange,
  onToggleFuzzy,
  onToggleMarkdownSource,
  onToggleCaseSensitive,
  onToggleRegex,
  onNext,
  onPrevious,
  onClose,
  onExpandFoldedTurns,
  onLoadOlderHistory,
}: ChatLocalSearchBarProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const beforeWrapRef = useRef<HTMLSpanElement>(null);
  const beforeInnerRef = useRef<HTMLSpanElement>(null);
  const [beforeClipped, setBeforeClipped] = useState(false);

  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    input.select();
  }, [focusRequestId]);

  const effectiveQuery = (deferredQuery ?? query).trim();
  const isDeferredPending = query.trim() !== effectiveQuery;
  const hasQuery = effectiveQuery.length > 0;
  const showTimedOutNotice =
    !isDeferredPending && hasQuery && invalidRegexMessage === null && truncated && matchCount === 0;
  const countLabel =
    !hasQuery || isDeferredPending
      ? ""
      : invalidRegexMessage !== null
        ? "Invalid"
        : matchCount === 0
          ? truncated
            ? "Timed out"
            : "No matches"
          : `${Math.min(activeIndex + 1, matchCount)} / ${matchCount}${truncated ? "+" : ""}`;

  const placeholder =
    mode === "regex"
      ? markdownSource
        ? "Regex in Markdown…"
        : "Regex in chat…"
      : mode === "exact"
        ? markdownSource
          ? "Exact Markdown…"
          : "Exact find in chat…"
        : markdownSource
          ? "Fuzzy Markdown…"
          : "Find in chat…";

  const showMarkdownSnippet =
    !isDeferredPending &&
    markdownSource &&
    activeMatch !== null &&
    activeMatch.source === "markdown";
  const beforeSnippetText = showMarkdownSnippet ? activeMatch.snippet.before : "";

  useLayoutEffect(() => {
    const wrap = beforeWrapRef.current;
    const inner = beforeInnerRef.current;
    if (!wrap || !inner || beforeSnippetText.length === 0) {
      setBeforeClipped(false);
      return;
    }
    const measure = () => {
      const wrapWidth = wrap.getBoundingClientRect().width;
      const innerWidth = inner.getBoundingClientRect().width;
      setBeforeClipped(
        wrapWidth > 0 ? innerWidth > wrapWidth + 1 : inner.scrollWidth > wrap.clientWidth + 1,
      );
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(wrap);
    return () => observer.disconnect();
  }, [beforeSnippetText, showMarkdownSnippet]);

  const showMarkdownFallbackHint =
    !isDeferredPending &&
    !markdownSource &&
    hasQuery &&
    invalidRegexMessage === null &&
    matchCount === 0 &&
    rawMarkdownFallbackCount > 0;
  const showFooter =
    (!isDeferredPending && invalidRegexMessage !== null) ||
    showTimedOutNotice ||
    showMarkdownSnippet ||
    showMarkdownFallbackHint ||
    (hasQuery &&
      !isDeferredPending &&
      collapsedFoldCount > 0 &&
      onExpandFoldedTurns !== undefined) ||
    (hasQuery && !isDeferredPending && hasOlderHistory && onLoadOlderHistory !== undefined);

  return (
    <div
      role="search"
      aria-label="Find in chat"
      data-chat-local-search-bar="true"
      className="pointer-events-auto relative z-30 mx-2 mt-2 mb-1 flex shrink-0 flex-col overflow-hidden rounded-xl border border-border bg-popover text-popover-foreground shadow-lg sm:absolute sm:top-2.5 sm:right-3 sm:m-0 sm:w-[min(calc(100%-1.5rem),31rem)]"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <div className="flex flex-wrap items-center gap-1 px-2 py-1.5">
        <div className="flex min-w-[9.5rem] flex-1 items-center gap-1">
          <SearchIcon className="ml-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          <input
            ref={inputRef}
            type="search"
            value={query}
            maxLength={MAX_CHAT_LOCAL_SEARCH_QUERY_LENGTH}
            onChange={(event) => onQueryChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                event.stopPropagation();
                if (event.shiftKey) onPrevious();
                else onNext();
              }
            }}
            placeholder={placeholder}
            aria-label="Find in chat"
            autoComplete="off"
            spellCheck={false}
            className="h-7 min-w-0 flex-1 bg-transparent px-1 text-base text-foreground outline-none placeholder:text-muted-foreground sm:text-[13px] [&::-webkit-search-cancel-button]:appearance-none [&::-webkit-search-decoration]:appearance-none"
          />

          <span
            role="status"
            aria-live="polite"
            data-chat-find-count={countLabel ? "" : undefined}
            className={
              countLabel
                ? cn(
                    "shrink-0 px-1 text-[11px] font-medium tabular-nums",
                    invalidRegexMessage !== null || (hasQuery && matchCount === 0)
                      ? "text-destructive"
                      : "text-muted-foreground",
                  )
                : "sr-only"
            }
          >
            {countLabel}
          </span>
        </div>

        <div className="ml-auto flex shrink-0 items-center gap-1">
          <div
            className="flex shrink-0 items-center gap-0.5 sm:border-l sm:border-border/70 sm:pl-1"
            role="group"
            aria-label="Search options"
          >
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    aria-label="Fuzzy search (typo-tolerant)"
                    aria-pressed={mode === "fuzzy"}
                    data-chat-find-fuzzy={mode === "fuzzy" ? "true" : "false"}
                    onClick={onToggleFuzzy}
                    className={cn(
                      OPTION_TOGGLE_BASE,
                      mode === "fuzzy" ? OPTION_TOGGLE_ACTIVE : OPTION_TOGGLE_INACTIVE,
                    )}
                  >
                    <SparklesIcon className="size-3.5" aria-hidden />
                  </button>
                }
              />
              <TooltipPopup side="bottom">
                {mode === "fuzzy"
                  ? "Fuzzy search on (typo-tolerant) · click for exact"
                  : "Enable fuzzy search (typo-tolerant)"}
              </TooltipPopup>
            </Tooltip>

            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    aria-label="Search raw Markdown source"
                    aria-pressed={markdownSource}
                    data-chat-find-markdown={markdownSource ? "true" : "false"}
                    onClick={onToggleMarkdownSource}
                    className={cn(
                      OPTION_TOGGLE_BASE,
                      markdownSource ? OPTION_TOGGLE_ACTIVE : OPTION_TOGGLE_INACTIVE,
                    )}
                  >
                    <FileCode2Icon className="size-3.5" aria-hidden />
                  </button>
                }
              />
              <TooltipPopup side="bottom">
                {markdownSource
                  ? "Searching Markdown source (VS Code mode)"
                  : "Search raw Markdown syntax & URLs"}
              </TooltipPopup>
            </Tooltip>

            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    aria-label="Match case"
                    aria-pressed={caseSensitive}
                    data-chat-find-case={caseSensitive ? "true" : "false"}
                    onClick={onToggleCaseSensitive}
                    className={cn(
                      OPTION_TOGGLE_BASE,
                      caseSensitive ? OPTION_TOGGLE_ACTIVE : OPTION_TOGGLE_INACTIVE,
                    )}
                  >
                    <CaseSensitiveIcon className="size-3.5" aria-hidden />
                  </button>
                }
              />
              <TooltipPopup side="bottom">Match case</TooltipPopup>
            </Tooltip>

            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    aria-label="Use regular expression"
                    aria-pressed={mode === "regex"}
                    data-chat-find-regex={mode === "regex" ? "true" : "false"}
                    onClick={onToggleRegex}
                    className={cn(
                      OPTION_TOGGLE_BASE,
                      mode === "regex" ? OPTION_TOGGLE_ACTIVE : OPTION_TOGGLE_INACTIVE,
                    )}
                  >
                    <RegexIcon className="size-3.5" aria-hidden />
                  </button>
                }
              />
              <TooltipPopup side="bottom">Use regular expression</TooltipPopup>
            </Tooltip>
          </div>

          <div className="flex shrink-0 items-center gap-0.5 border-l border-border/70 pl-1">
            <button
              type="button"
              className={NAV_BUTTON_CLASS}
              aria-label="Previous match"
              title="Previous match (Shift+Enter)"
              disabled={matchCount === 0}
              onClick={onPrevious}
            >
              <ChevronUpIcon className="size-3.5" aria-hidden />
            </button>
            <button
              type="button"
              className={NAV_BUTTON_CLASS}
              aria-label="Next match"
              title="Next match (Enter)"
              disabled={matchCount === 0}
              onClick={onNext}
            >
              <ChevronDownIcon className="size-3.5" aria-hidden />
            </button>
            <button
              type="button"
              className={NAV_BUTTON_CLASS}
              aria-label="Close find bar"
              title="Close (Escape)"
              onClick={onClose}
            >
              <XIcon className="size-3.5" aria-hidden />
            </button>
          </div>
        </div>
      </div>

      {showFooter ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 bg-muted/35 px-2.5 py-1.5 text-[11px]">
          {invalidRegexMessage !== null ? (
            <span role="alert" className="min-w-0 flex-1 truncate text-destructive">
              {invalidRegexMessage}
            </span>
          ) : showTimedOutNotice ? (
            <span role="status" className="min-w-0 flex-1 truncate text-destructive">
              Search timed out — try a simpler pattern
            </span>
          ) : showMarkdownSnippet ? (
            <div
              className="flex min-w-0 flex-1 items-center gap-1.5 font-mono text-[11px]"
              data-chat-find-markdown-snippet
            >
              <span className="shrink-0 rounded bg-muted px-1 py-0.5 text-[10px] font-semibold text-muted-foreground tabular-nums">
                L{activeMatch.snippet.lineNumber}
              </span>
              <span className="flex min-w-0 flex-1 items-baseline overflow-hidden whitespace-pre text-muted-foreground">
                {activeMatch.snippet.before.length > 0 ? (
                  <span
                    ref={beforeWrapRef}
                    className={cn(
                      "inline-flex min-w-0 max-w-[42%] shrink justify-end overflow-hidden whitespace-pre",
                      beforeClipped &&
                        "[mask-image:linear-gradient(to_right,transparent_0%,black_12px)]",
                    )}
                  >
                    <span ref={beforeInnerRef} className="shrink-0 whitespace-pre">
                      {activeMatch.snippet.before}
                    </span>
                  </span>
                ) : null}
                <mark className="shrink-0 whitespace-pre rounded-[2px] bg-[#d9a93a] px-0.5 text-[#111111]">
                  {activeMatch.snippet.match}
                </mark>
                {activeMatch.snippet.after.length > 0 ? (
                  <span className="min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-pre">
                    {activeMatch.snippet.after}
                  </span>
                ) : null}
              </span>
            </div>
          ) : showMarkdownFallbackHint ? (
            <button
              type="button"
              onClick={onToggleMarkdownSource}
              className="inline-flex min-h-8 sm:min-h-6 cursor-pointer items-center gap-1 rounded px-1 text-left font-medium text-amber-800 underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:text-[var(--gold-500)]"
            >
              Found {rawMarkdownFallbackCount} in Markdown source — Switch to MD
            </button>
          ) : (
            <span className="text-muted-foreground">Searching loaded messages</span>
          )}

          {hasQuery &&
          ((collapsedFoldCount > 0 && onExpandFoldedTurns) ||
            (hasOlderHistory && onLoadOlderHistory)) ? (
            <div className="flex shrink-0 items-center gap-1.5">
              {collapsedFoldCount > 0 && onExpandFoldedTurns ? (
                <button
                  type="button"
                  onClick={onExpandFoldedTurns}
                  className="inline-flex min-h-8 sm:min-h-6 shrink-0 cursor-pointer items-center gap-1 rounded px-1 font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  Expand folded
                </button>
              ) : null}
              {hasOlderHistory && onLoadOlderHistory ? (
                <button
                  type="button"
                  disabled={olderHistoryLoading}
                  onClick={onLoadOlderHistory}
                  className="inline-flex min-h-8 sm:min-h-6 shrink-0 cursor-pointer items-center gap-1 rounded px-1 font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
                >
                  {olderHistoryLoading ? (
                    <LoaderCircleIcon className="size-3 animate-spin" aria-hidden />
                  ) : null}
                  {olderHistoryLoading ? "Loading…" : "Load earlier"}
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
