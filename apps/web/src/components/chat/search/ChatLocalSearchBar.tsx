import {
  MAX_CHAT_LOCAL_SEARCH_QUERY_LENGTH,
  type ChatLocalSearchMatch,
  type ChatLocalSearchMode,
} from "@t3tools/client-runtime/state/chat-local-search";
import { redactSensitiveTextInline } from "@t3tools/shared/sensitiveTextRedaction";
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
import { useEffect, useRef } from "react";

import { cn } from "~/lib/utils";
import { Button } from "../../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../ui/tooltip";

export interface ChatLocalSearchBarProps {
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
  readonly focusRequestId: number;
  readonly hasOlderHistory: boolean;
  readonly olderHistoryLoading: boolean;
  readonly onQueryChange: (value: string) => void;
  readonly onToggleFuzzy: () => void;
  readonly onToggleMarkdownSource: () => void;
  readonly onToggleCaseSensitive: () => void;
  readonly onToggleRegex: () => void;
  readonly onNext: () => void;
  readonly onPrevious: () => void;
  readonly onClose: () => void;
  readonly onLoadOlderHistory?: () => void;
}

const OPTION_TOGGLE_BASE =
  "inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md border text-xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring";
const OPTION_TOGGLE_ACTIVE =
  "border-[var(--gold-line)] bg-[var(--gold-tint-strong)] text-amber-800 dark:text-[var(--gold-500)]";
const OPTION_TOGGLE_INACTIVE =
  "border-transparent text-muted-foreground hover:bg-muted/60 hover:text-foreground";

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

export function ChatLocalSearchBar({
  query,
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
  onQueryChange,
  onToggleFuzzy,
  onToggleMarkdownSource,
  onToggleCaseSensitive,
  onToggleRegex,
  onNext,
  onPrevious,
  onClose,
  onLoadOlderHistory,
}: ChatLocalSearchBarProps) {
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    input.select();
  }, [focusRequestId]);

  const hasQuery = query.trim().length > 0;
  const countLabel = !hasQuery
    ? ""
    : invalidRegexMessage !== null
      ? "Invalid"
      : matchCount === 0
        ? "No matches"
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
    markdownSource && activeMatch !== null && activeMatch.source === "markdown";
  const safeSnippet = showMarkdownSnippet ? redactSnippetParts(activeMatch.snippet) : null;
  const showMarkdownFallbackHint =
    !markdownSource &&
    hasQuery &&
    invalidRegexMessage === null &&
    matchCount === 0 &&
    rawMarkdownFallbackCount > 0;
  const showFooter =
    invalidRegexMessage !== null ||
    showMarkdownSnippet ||
    showMarkdownFallbackHint ||
    (hasQuery && hasOlderHistory && onLoadOlderHistory !== undefined);

  return (
    <div
      role="search"
      aria-label="Find in chat"
      data-chat-local-search-bar="true"
      className="pointer-events-auto absolute top-2.5 right-3 z-30 flex w-[min(calc(100%-1.5rem),31rem)] flex-col overflow-hidden rounded-xl border border-border bg-popover text-popover-foreground shadow-lg"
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
            className="h-7 min-w-0 flex-1 bg-transparent px-1 text-base text-foreground outline-none placeholder:text-muted-foreground sm:text-[13px]"
          />

          {countLabel ? (
            <span
              role="status"
              aria-live="polite"
              data-chat-find-count
              className={cn(
                "shrink-0 px-1 text-[11px] font-medium tabular-nums",
                invalidRegexMessage !== null || (hasQuery && matchCount === 0)
                  ? "text-destructive"
                  : "text-muted-foreground",
              )}
            >
              {countLabel}
            </span>
          ) : null}
        </div>

        <div className="ml-auto flex shrink-0 items-center gap-1">
          <div
            className="flex shrink-0 items-center gap-0.5 border-l border-border/70 pl-1"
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
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className="size-7"
              aria-label="Previous match"
              title="Previous match (Shift+Enter)"
              disabled={matchCount === 0}
              onClick={onPrevious}
            >
              <ChevronUpIcon className="size-3.5" aria-hidden />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className="size-7"
              aria-label="Next match"
              title="Next match (Enter)"
              disabled={matchCount === 0}
              onClick={onNext}
            >
              <ChevronDownIcon className="size-3.5" aria-hidden />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className="size-7"
              aria-label="Close find bar"
              title="Close (Escape)"
              onClick={onClose}
            >
              <XIcon className="size-3.5" aria-hidden />
            </Button>
          </div>
        </div>
      </div>

      {showFooter ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 bg-muted/35 px-2.5 py-1.5 text-[11px]">
          {invalidRegexMessage !== null ? (
            <span role="alert" className="min-w-0 flex-1 truncate text-destructive">
              {invalidRegexMessage}
            </span>
          ) : safeSnippet !== null && activeMatch !== null ? (
            <div
              className="flex min-w-0 flex-1 items-center gap-1.5 font-mono text-[11px]"
              data-chat-find-markdown-snippet
            >
              <span className="shrink-0 rounded bg-muted px-1 py-0.5 text-[10px] font-semibold text-muted-foreground tabular-nums">
                L{activeMatch.snippet.lineNumber}
              </span>
              <span className="min-w-0 truncate text-muted-foreground">
                {safeSnippet.before}
                <mark className="rounded-[2px] bg-[#d9a93a] px-0.5 text-[#111111]">
                  {safeSnippet.match}
                </mark>
                {safeSnippet.after}
              </span>
            </div>
          ) : showMarkdownFallbackHint ? (
            <button
              type="button"
              onClick={onToggleMarkdownSource}
              className="inline-flex min-h-6 cursor-pointer items-center gap-1 rounded px-1 text-left font-medium text-amber-800 underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:text-[var(--gold-500)]"
            >
              Found {rawMarkdownFallbackCount} in Markdown source — Switch to MD
            </button>
          ) : (
            <span className="text-muted-foreground">Searching loaded messages</span>
          )}

          {hasQuery && hasOlderHistory && onLoadOlderHistory ? (
            <button
              type="button"
              disabled={olderHistoryLoading}
              onClick={onLoadOlderHistory}
              className="inline-flex min-h-6 shrink-0 cursor-pointer items-center gap-1 rounded px-1 font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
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
  );
}
