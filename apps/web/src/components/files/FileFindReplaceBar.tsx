import {
  CaseSensitive,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Replace,
  ReplaceAll,
  X,
} from "lucide-react";
import { useEffect, useRef } from "react";

import { Button } from "~/components/ui/button";
import { Toggle } from "~/components/ui/toggle";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";

interface FileFindReplaceBarProps {
  readonly query: string;
  readonly replacement: string;
  readonly caseSensitive: boolean;
  readonly replaceOpen: boolean;
  readonly canReplace: boolean;
  readonly activeIndex: number;
  readonly matchCount: number;
  readonly truncated: boolean;
  readonly focusRequestId: number;
  readonly focusReplace: boolean;
  readonly onQueryChange: (value: string) => void;
  readonly onReplacementChange: (value: string) => void;
  readonly onToggleCaseSensitive: () => void;
  readonly onToggleReplaceOpen: () => void;
  readonly onNext: () => void;
  readonly onPrevious: () => void;
  readonly onReplaceOne: () => void;
  readonly onReplaceAll: () => void;
  readonly onClose: () => void;
}

export function FileFindReplaceBar({
  query,
  replacement,
  caseSensitive,
  replaceOpen,
  canReplace,
  activeIndex,
  matchCount,
  truncated,
  focusRequestId,
  focusReplace,
  onQueryChange,
  onReplacementChange,
  onToggleCaseSensitive,
  onToggleReplaceOpen,
  onNext,
  onPrevious,
  onReplaceOne,
  onReplaceAll,
  onClose,
}: FileFindReplaceBarProps) {
  const findInputRef = useRef<HTMLInputElement>(null);
  const replaceInputRef = useRef<HTMLInputElement>(null);
  const focusTargetRef = useRef({ focusReplace, replaceOpen, canReplace });
  useEffect(() => {
    focusTargetRef.current = { focusReplace, replaceOpen, canReplace };
  });

  useEffect(() => {
    const {
      focusReplace: wantsReplace,
      replaceOpen: isReplaceOpen,
      canReplace: editable,
    } = focusTargetRef.current;
    const target =
      wantsReplace && isReplaceOpen && editable ? replaceInputRef.current : findInputRef.current;
    target?.focus();
    target?.select();
  }, [focusRequestId]);

  const countLabel =
    query.length === 0
      ? ""
      : matchCount === 0
        ? "No matches"
        : `${Math.min(activeIndex + 1, matchCount)} of ${matchCount}${truncated ? "+" : ""}`;

  return (
    <div
      className="flex shrink-0 flex-col gap-1.5 border-b border-border/70 bg-muted/30 px-2.5 py-1.5"
      data-file-find-replace-bar
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <div className="flex items-center gap-1.5">
        {canReplace ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  className="max-md:size-11 pointer-coarse:size-11"
                  aria-label={replaceOpen ? "Hide replace" : "Show replace"}
                  aria-expanded={replaceOpen}
                  onClick={onToggleReplaceOpen}
                />
              }
            >
              {replaceOpen ? (
                <ChevronDown className="size-3.5" />
              ) : (
                <ChevronRight className="size-3.5" />
              )}
            </TooltipTrigger>
            <TooltipPopup>{replaceOpen ? "Hide replace" : "Toggle replace"}</TooltipPopup>
          </Tooltip>
        ) : null}
        <input
          ref={findInputRef}
          type="search"
          value={query}
          onChange={(event) => onQueryChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              event.stopPropagation();
              if (event.shiftKey) {
                onPrevious();
              } else {
                onNext();
              }
            }
          }}
          placeholder="Find in file…"
          aria-label="Find in file"
          spellCheck={false}
          className="h-11 min-w-0 flex-1 rounded-md border border-border/80 bg-background px-2 text-base text-foreground outline-none placeholder:text-muted-foreground/70 focus:border-ring sm:h-7 sm:text-xs"
        />
        <Tooltip>
          <TooltipTrigger
            render={
              <Toggle
                pressed={caseSensitive}
                onPressedChange={onToggleCaseSensitive}
                aria-label="Match case"
                variant="ghost"
                size="sm"
                className="size-11 shrink-0 px-0 md:size-7 pointer-coarse:size-11"
              >
                <CaseSensitive className="size-3.5" />
              </Toggle>
            }
          />
          <TooltipPopup>Match case</TooltipPopup>
        </Tooltip>
        {countLabel ? (
          <span
            className="shrink-0 px-1 text-caption tabular-nums text-muted-foreground"
            data-file-find-count
          >
            {countLabel}
          </span>
        ) : null}
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          className="max-md:size-11 pointer-coarse:size-11"
          aria-label="Previous match"
          disabled={matchCount === 0}
          onClick={onPrevious}
        >
          <ChevronUp className="size-3.5" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          className="max-md:size-11 pointer-coarse:size-11"
          aria-label="Next match"
          disabled={matchCount === 0}
          onClick={onNext}
        >
          <ChevronDown className="size-3.5" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          className="max-md:size-11 pointer-coarse:size-11"
          aria-label="Close find bar"
          onClick={onClose}
        >
          <X className="size-3.5" />
        </Button>
      </div>
      {replaceOpen && canReplace ? (
        <div className="flex items-center gap-1.5 pl-6">
          <input
            ref={replaceInputRef}
            type="text"
            value={replacement}
            onChange={(event) => onReplacementChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                event.stopPropagation();
                if (event.metaKey || event.ctrlKey) {
                  onReplaceAll();
                } else {
                  onReplaceOne();
                }
              }
            }}
            placeholder="Replace with…"
            aria-label="Replace with"
            spellCheck={false}
            className="h-11 min-w-0 flex-1 rounded-md border border-border/80 bg-background px-2 text-base text-foreground outline-none placeholder:text-muted-foreground/70 focus:border-ring sm:h-7 sm:text-xs"
          />
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  className="max-md:size-11 pointer-coarse:size-11"
                  aria-label="Replace match"
                  disabled={matchCount === 0}
                  onClick={onReplaceOne}
                />
              }
            >
              <Replace className="size-3.5" />
            </TooltipTrigger>
            <TooltipPopup>Replace (Enter)</TooltipPopup>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  className="max-md:size-11 pointer-coarse:size-11"
                  aria-label="Replace all matches"
                  disabled={matchCount === 0}
                  onClick={onReplaceAll}
                />
              }
            >
              <ReplaceAll className="size-3.5" />
            </TooltipTrigger>
            <TooltipPopup>Replace all</TooltipPopup>
          </Tooltip>
        </div>
      ) : null}
    </div>
  );
}
