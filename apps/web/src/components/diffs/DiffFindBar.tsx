import { ChevronDownIcon, ChevronUpIcon, XIcon } from "lucide-react";
import { useEffect, useRef } from "react";

import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { Toggle } from "../ui/toggle";
import type { DiffFindMatch } from "./diffFind";

interface DiffFindBarProps {
  readonly query: string;
  readonly caseSensitive: boolean;
  readonly matches: ReadonlyArray<DiffFindMatch>;
  readonly truncated?: boolean;
  readonly activeIndex: number;
  readonly focusNonce: number;
  readonly onQueryChange: (query: string) => void;
  readonly onToggleCaseSensitive: () => void;
  readonly onPrev: () => void;
  readonly onNext: () => void;
  readonly onClose: () => void;
}

export function DiffFindBar({
  query,
  caseSensitive,
  matches,
  truncated = false,
  activeIndex,
  focusNonce,
  onQueryChange,
  onToggleCaseSensitive,
  onPrev,
  onNext,
  onClose,
}: DiffFindBarProps) {
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [focusNonce]);

  const activeMatch = matches.length > 0 ? (matches[activeIndex] ?? matches[0] ?? null) : null;
  const countLabel =
    query.trim().length === 0
      ? ""
      : matches.length === 0
        ? "0 matches"
        : `${activeIndex + 1} / ${matches.length}${truncated ? "+" : ""}`;

  return (
    <div
      data-diff-find-bar
      role="search"
      aria-label="Find in diff"
      className="flex shrink-0 items-center gap-1.5 border-b border-[var(--line)] bg-background/95 px-2.5 py-1"
    >
      <input
        ref={inputRef}
        type="text"
        value={query}
        onChange={(event) => onQueryChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            if (event.shiftKey) onPrev();
            else onNext();
          } else if (event.key === "Escape") {
            event.preventDefault();
            onClose();
          }
        }}
        placeholder="Find in diff…"
        aria-label="Find in diff"
        className="h-11 min-w-0 flex-1 rounded-md border border-input bg-background px-2 font-mono text-base text-foreground outline-none focus:border-ring sm:h-6 sm:text-xs"
      />
      <Toggle
        aria-label="Match case"
        pressed={caseSensitive}
        onPressedChange={() => onToggleCaseSensitive()}
        variant="outline"
        size="xs"
        className={cn(
          "h-6 min-w-6 shrink-0 rounded-md px-1.5 font-mono text-caption font-medium max-md:size-11 pointer-coarse:size-11",
          caseSensitive
            ? "border-primary/50 bg-[var(--gold-tint)] text-foreground data-pressed:bg-[var(--gold-tint)]"
            : "border-border text-muted-foreground hover:bg-accent hover:text-foreground",
        )}
      >
        Aa
      </Toggle>
      {countLabel ? (
        <span
          className="shrink-0 font-mono text-caption tabular-nums text-muted-foreground"
          aria-live="polite"
        >
          {countLabel}
        </span>
      ) : null}
      {activeMatch ? (
        <span
          className="hidden max-w-44 truncate text-caption text-muted-foreground sm:inline"
          title={`${activeMatch.filePath}:${activeMatch.lineNumber}`}
        >
          {activeMatch.filePath}:{activeMatch.lineNumber}
        </span>
      ) : null}
      <div className="flex shrink-0 items-center gap-0.5">
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label="Previous diff match"
          disabled={matches.length === 0}
          onClick={onPrev}
          className="max-md:size-11 pointer-coarse:size-11 text-muted-foreground hover:text-foreground"
        >
          <ChevronUpIcon className="size-3.5" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label="Next diff match"
          disabled={matches.length === 0}
          onClick={onNext}
          className="max-md:size-11 pointer-coarse:size-11 text-muted-foreground hover:text-foreground"
        >
          <ChevronDownIcon className="size-3.5" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label="Close find in diff"
          onClick={onClose}
          className="max-md:size-11 pointer-coarse:size-11 text-muted-foreground hover:text-foreground"
        >
          <XIcon className="size-3.5" />
        </Button>
      </div>
    </div>
  );
}
