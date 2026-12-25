import { AtSign, Copy, MessageCircle, MessageSquarePlus, Send, X } from "lucide-react";
import { useEffect, useRef, type MutableRefObject } from "react";

import { Button } from "~/components/ui/button";
import { toastManager } from "~/components/ui/toast";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";

import type { CodeSelectionReference, FloatingSelectionState } from "./codeEditorExtensions";

export interface CodeSelectionToolbarProps {
  readonly floatingSelection: FloatingSelectionState;
  readonly compactMobile: boolean;
  readonly relativePath: string;
  readonly referencePath?: string | undefined;
  readonly noteMode: boolean;
  readonly noteText: string;
  readonly interactingWithSelectionBarRef: MutableRefObject<boolean>;
  readonly onToggleNoteMode: () => void;
  readonly onCloseNoteMode: () => void;
  readonly onNoteTextChange: (value: string) => void;
  readonly onReferenceInChat: (selection: CodeSelectionReference) => void;
  readonly onInsertMentionInChat: (selection: {
    readonly startLine: number;
    readonly endLine: number;
  }) => void;
  readonly onClearSelection: () => void;
  readonly onClearSelectionAndNote: () => void;
  readonly onDismissMobileSelection: () => void;
}

export function CodeSelectionToolbar({
  floatingSelection,
  compactMobile,
  relativePath,
  referencePath,
  noteMode,
  noteText,
  interactingWithSelectionBarRef,
  onToggleNoteMode,
  onCloseNoteMode,
  onNoteTextChange,
  onReferenceInChat,
  onInsertMentionInChat,
  onClearSelection,
  onClearSelectionAndNote,
  onDismissMobileSelection,
}: CodeSelectionToolbarProps) {
  const selectionRangeLabel =
    floatingSelection.startLine === floatingSelection.endLine
      ? `L${floatingSelection.startLine}`
      : `L${floatingSelection.startLine}-${floatingSelection.endLine}`;

  const copyReference = () => {
    const ref = `${referencePath ?? relativePath}:${floatingSelection.startLine}${
      floatingSelection.endLine !== floatingSelection.startLine
        ? `-${floatingSelection.endLine}`
        : ""
    }`;
    void writeTextToClipboard(ref).then(() => {
      toastManager.add({
        type: "success",
        title: "Copied reference",
        description: ref,
      });
    });
  };

  const resetInteractionTimerRef = useRef<number | null>(null);
  useEffect(() => {
    return () => {
      if (resetInteractionTimerRef.current !== null) {
        window.clearTimeout(resetInteractionTimerRef.current);
        resetInteractionTimerRef.current = null;
      }
      interactingWithSelectionBarRef.current = false;
    };
  }, [interactingWithSelectionBarRef]);

  const markInteractingWithSelectionBar = () => {
    interactingWithSelectionBarRef.current = true;
    if (resetInteractionTimerRef.current !== null) {
      window.clearTimeout(resetInteractionTimerRef.current);
    }
    resetInteractionTimerRef.current = window.setTimeout(() => {
      resetInteractionTimerRef.current = null;
      interactingWithSelectionBarRef.current = false;
    }, 350);
  };

  if (compactMobile) {
    return (
      <div
        data-code-selection-toolbar="mobile-docked"
        className="z-20 flex shrink-0 flex-col gap-1.5 border-t border-border bg-popover/95 px-2 py-2 shadow-sm backdrop-blur-sm"
        onTouchStart={() => {
          // React attaches onTouchStart passively; flag interaction without preventDefault.
          markInteractingWithSelectionBar();
        }}
        onPointerDown={(event) => {
          markInteractingWithSelectionBar();
          if (
            !(
              event.target instanceof HTMLInputElement ||
              event.target instanceof HTMLTextAreaElement
            )
          ) {
            event.preventDefault();
          }
        }}
        onMouseDown={(event) => {
          if (
            !(
              event.target instanceof HTMLInputElement ||
              event.target instanceof HTMLTextAreaElement
            )
          ) {
            event.preventDefault();
          }
        }}
      >
        <div className="flex flex-nowrap items-center gap-1 overflow-x-auto overflow-y-hidden overscroll-x-contain overscroll-y-none touch-pan-x [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-caption font-medium text-muted-foreground">
            {selectionRangeLabel}
          </span>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="h-8 gap-1 px-2 font-medium touch-manipulation"
            onClick={() => {
              interactingWithSelectionBarRef.current = false;
              onReferenceInChat({
                startLine: floatingSelection.startLine,
                endLine: floatingSelection.endLine,
                selectedText: floatingSelection.selectedText,
              });
              onClearSelection();
            }}
          >
            <MessageSquarePlus className="size-3.5 text-gold-600 dark:text-gold-400" />
            Quote
          </Button>
          <Button
            type="button"
            size="sm"
            variant={noteMode ? "default" : "ghost"}
            className="h-8 gap-1 px-2 touch-manipulation"
            onClick={onToggleNoteMode}
          >
            <MessageCircle className="size-3.5" />
            Note
          </Button>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="size-8 touch-manipulation"
            aria-label="Insert @file:line mention into chat"
            onClick={() => {
              interactingWithSelectionBarRef.current = false;
              onInsertMentionInChat({
                startLine: floatingSelection.startLine,
                endLine: floatingSelection.endLine,
              });
              onClearSelection();
            }}
          >
            <AtSign className="size-4" />
          </Button>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="size-8 touch-manipulation"
            aria-label="Copy file:line reference"
            onClick={copyReference}
          >
            <Copy className="size-3.5" />
          </Button>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="ml-auto size-8 touch-manipulation"
            aria-label="Dismiss selection actions"
            onClick={onDismissMobileSelection}
          >
            <X className="size-4" />
          </Button>
        </div>
        {noteMode ? (
          <div className="flex items-center gap-1.5 border-t border-border/70 pt-1.5">
            <input
              type="text"
              autoFocus
              value={noteText}
              onChange={(event) => onNoteTextChange(event.target.value)}
              aria-label="Note about selected code"
              placeholder={`Ask or request change on ${selectionRangeLabel}…`}
              className="h-9 min-w-0 flex-1 rounded-md border border-border bg-background px-2.5 text-base text-foreground outline-none focus:border-primary focus:ring-2 focus:ring-ring/60"
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  onCloseNoteMode();
                  return;
                }
                if (event.key === "Enter" && noteText.trim().length > 0) {
                  event.preventDefault();
                  interactingWithSelectionBarRef.current = false;
                  onReferenceInChat({
                    startLine: floatingSelection.startLine,
                    endLine: floatingSelection.endLine,
                    selectedText: floatingSelection.selectedText,
                    note: noteText.trim(),
                  });
                  onClearSelectionAndNote();
                }
              }}
            />
            <Button
              type="button"
              size="icon"
              variant="default"
              className="size-9 shrink-0 touch-manipulation"
              disabled={noteText.trim().length === 0}
              aria-label="Send note to chat"
              onClick={() => {
                if (!noteText.trim()) return;
                interactingWithSelectionBarRef.current = false;
                onReferenceInChat({
                  startLine: floatingSelection.startLine,
                  endLine: floatingSelection.endLine,
                  selectedText: floatingSelection.selectedText,
                  note: noteText.trim(),
                });
                onClearSelectionAndNote();
              }}
            >
              <Send className="size-4" />
            </Button>
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div
      data-code-selection-toolbar
      className="absolute z-30 flex flex-col gap-1.5 rounded-lg border border-border bg-popover/95 p-1 shadow-lg backdrop-blur-sm"
      style={{ top: floatingSelection.top, left: floatingSelection.left }}
      onMouseDown={(event) => {
        // Keep CodeMirror selection intact when clicking toolbar buttons
        if (
          !(event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement)
        ) {
          event.preventDefault();
        }
      }}
    >
      <div className="flex items-center gap-0.5">
        <span className="px-1.5 font-mono text-micro text-muted-foreground">
          {selectionRangeLabel}
        </span>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          className="h-6 gap-1 px-2 font-medium"
          onClick={() => {
            onReferenceInChat({
              startLine: floatingSelection.startLine,
              endLine: floatingSelection.endLine,
              selectedText: floatingSelection.selectedText,
            });
            onClearSelection();
          }}
        >
          <MessageSquarePlus className="size-3.5 text-gold-600 dark:text-gold-400" />
          Reference in Chat
        </Button>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          className="h-6 gap-1 px-1.5"
          title="Add a note about this code for the chat"
          onClick={onToggleNoteMode}
        >
          <MessageCircle className="size-3.5" />
          Note
        </Button>
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          className="size-6"
          title="Insert @file:line mention into chat"
          aria-label="Insert @file:line mention into chat"
          onClick={() => {
            onInsertMentionInChat({
              startLine: floatingSelection.startLine,
              endLine: floatingSelection.endLine,
            });
            onClearSelection();
          }}
        >
          <AtSign className="size-3.5" />
        </Button>
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          className="size-6"
          title="Copy file:line reference"
          aria-label="Copy file:line reference"
          onClick={copyReference}
        >
          <Copy className="size-3" />
        </Button>
      </div>
      {noteMode ? (
        <div className="flex items-center gap-1 border-t border-border/70 px-1 pt-1">
          <input
            type="text"
            autoFocus
            value={noteText}
            onChange={(event) => onNoteTextChange(event.target.value)}
            aria-label="Note about selected code"
            placeholder={`Ask or request change on ${selectionRangeLabel}…`}
            className="h-11 w-60 rounded border border-border bg-background px-2 text-base text-foreground outline-none focus:border-primary focus:ring-2 focus:ring-ring/60 sm:h-6 sm:text-xs"
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                onCloseNoteMode();
                return;
              }
              if (event.key === "Enter" && noteText.trim().length > 0) {
                event.preventDefault();
                onReferenceInChat({
                  startLine: floatingSelection.startLine,
                  endLine: floatingSelection.endLine,
                  selectedText: floatingSelection.selectedText,
                  note: noteText.trim(),
                });
                onClearSelectionAndNote();
              }
            }}
          />
          <Button
            type="button"
            size="icon-xs"
            variant="default"
            className="size-6"
            disabled={noteText.trim().length === 0}
            aria-label="Send note to chat"
            onClick={() => {
              if (!noteText.trim()) return;
              onReferenceInChat({
                startLine: floatingSelection.startLine,
                endLine: floatingSelection.endLine,
                selectedText: floatingSelection.selectedText,
                note: noteText.trim(),
              });
              onClearSelectionAndNote();
            }}
          >
            <Send className="size-3" />
          </Button>
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            className="size-6"
            aria-label="Cancel note"
            onClick={onCloseNoteMode}
          >
            <X className="size-3" />
          </Button>
        </div>
      ) : null}
    </div>
  );
}
