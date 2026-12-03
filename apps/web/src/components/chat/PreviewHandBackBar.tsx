"use client";

import {
  formatPreviewHandBackActionLabel,
  formatPreviewTabLabel,
} from "@t3tools/client-runtime/preview/tab-control";
import type { PreviewSessionSnapshot } from "@t3tools/contracts";
import { HandIcon, Undo2Icon } from "lucide-react";

interface PreviewHandBackBarProps {
  readonly tabs: ReadonlyArray<PreviewSessionSnapshot>;
  readonly disabled?: boolean;
  readonly onHandBackAll: () => void;
  readonly onFocusTab?: (tab: PreviewSessionSnapshot) => void;
}

/**
 * Floating above-composer capsule shown whenever the user has taken over one
 * or more preview tabs for the current chat. Lets them jump to the tab or hand
 * control back to the agent directly from the chat pane without leaving the
 * conversation.
 */
export function PreviewHandBackBar({
  tabs,
  disabled = false,
  onHandBackAll,
  onFocusTab,
}: PreviewHandBackBarProps) {
  if (tabs.length === 0) return null;

  const firstTab = tabs[0]!;
  const labels = tabs.map((tab) => formatPreviewTabLabel(tab));
  const singleLabel = labels[0]!;
  const actionLabel = formatPreviewHandBackActionLabel(tabs.length);
  const summaryTitle = labels.join(", ");

  return (
    <div data-preview-hand-back-bar="true" className="mb-2 flex items-center justify-center px-2">
      <div className="inline-flex max-w-full items-center gap-2 rounded-full border border-border/80 bg-card/90 py-1 pl-3 pr-1 text-xs shadow-sm backdrop-blur-md">
        <HandIcon className="size-3.5 shrink-0 text-amber-500 dark:text-amber-400" aria-hidden />
        {onFocusTab ? (
          <button
            type="button"
            onClick={() => onFocusTab(firstTab)}
            title={summaryTitle}
            aria-label={
              tabs.length === 1
                ? `Open controlled tab ${singleLabel}`
                : `Open one of ${tabs.length} controlled tabs: ${summaryTitle}`
            }
            className="inline-flex min-w-0 cursor-pointer items-center gap-1 rounded-full py-0.5 text-left transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
          >
            {tabs.length === 1 ? (
              <>
                <span className="shrink-0 text-muted-foreground">Controlling</span>
                <span className="max-w-44 truncate font-medium text-foreground underline-offset-2 hover:underline">
                  {singleLabel}
                </span>
              </>
            ) : (
              <span className="shrink-0 font-medium text-foreground underline-offset-2 hover:underline">
                Controlling {tabs.length} tabs
              </span>
            )}
          </button>
        ) : (
          <span className="inline-flex min-w-0 items-center gap-1" title={summaryTitle}>
            {tabs.length === 1 ? (
              <>
                <span className="shrink-0 text-muted-foreground">Controlling</span>
                <span className="max-w-44 truncate font-medium text-foreground">{singleLabel}</span>
              </>
            ) : (
              <span className="shrink-0 font-medium text-foreground">
                Controlling {tabs.length} tabs
              </span>
            )}
          </span>
        )}
        <button
          type="button"
          disabled={disabled}
          data-preview-hand-back-button="true"
          onClick={onHandBackAll}
          className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-full border border-amber-500/30 bg-amber-500/12 px-3 text-xs font-medium text-amber-700 transition-colors hover:bg-amber-500/20 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50 dark:border-amber-400/25 dark:bg-amber-400/12 dark:text-amber-200 dark:hover:bg-amber-400/20"
        >
          <Undo2Icon className="size-3 shrink-0" aria-hidden />
          <span>{actionLabel}</span>
        </button>
      </div>
    </div>
  );
}
