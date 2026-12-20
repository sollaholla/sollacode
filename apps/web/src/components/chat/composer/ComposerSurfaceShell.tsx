import type { DragEvent, FocusEvent, ReactNode, RefObject } from "react";

import { cn } from "~/lib/utils";
import { toastManager } from "../../ui/toast";
import {
  type ComposerMentionDragHandlers,
  dataTransferHasComposerMention,
} from "../composerMentionDrag";
import { TEXT_ONLY_REQUEST_NOTICE } from "./composerTypes";

export interface ComposerSurfaceShellProps {
  readonly composerSurfaceRef: RefObject<HTMLDivElement | null>;
  readonly composerFrameClassName: string | undefined;
  readonly composerSurfaceClassName: string | undefined;
  readonly isDragOverComposer: boolean;
  readonly isManualComposerLocked?: boolean;
  readonly projectSelectionRequired: boolean;
  readonly hasPendingComposerCard: boolean;
  readonly showMobilePendingAnswerActions: boolean;
  readonly isComposerCollapsedMobile: boolean;
  readonly onComposerDragEnter: (event: DragEvent<HTMLDivElement>) => void;
  readonly onComposerDragLeave: (event: DragEvent<HTMLDivElement>) => void;
  readonly onComposerDragOver: (event: DragEvent<HTMLDivElement>) => void;
  readonly onComposerDrop: (event: DragEvent<HTMLDivElement>) => void;
  readonly composerMentionDragHandlers: ComposerMentionDragHandlers;
  readonly onComposerMentionDragLeaveCapture: (event: DragEvent<HTMLDivElement>) => void;
  readonly onSurfaceFocusCapture: (event: FocusEvent<HTMLDivElement>) => void;
  readonly onSurfaceBlurCapture: () => void;
  readonly children: ReactNode;
}

/**
 * Renders the outer drag/mention drop container and inner focus/paste-guarded
 * composer surface wrapper.
 */
export function ComposerSurfaceShell(props: ComposerSurfaceShellProps) {
  const {
    composerSurfaceRef,
    composerFrameClassName,
    composerSurfaceClassName,
    isDragOverComposer,
    isManualComposerLocked = false,
    projectSelectionRequired,
    hasPendingComposerCard,
    showMobilePendingAnswerActions,
    isComposerCollapsedMobile,
    onComposerDragEnter,
    onComposerDragLeave,
    onComposerDragOver,
    onComposerDrop,
    composerMentionDragHandlers,
    onComposerMentionDragLeaveCapture,
    onSurfaceFocusCapture,
    onSurfaceBlurCapture,
    children,
  } = props;

  return (
    <div
      className={cn(
        "group rounded-[22px] p-px transition-colors duration-200",
        composerFrameClassName,
      )}
      onDragEnter={onComposerDragEnter}
      onDragLeave={onComposerDragLeave}
      onDragEnterCapture={composerMentionDragHandlers.onDragEnter}
      onDragOverCapture={(event) => {
        if (dataTransferHasComposerMention(event.dataTransfer.types)) {
          composerMentionDragHandlers.onDragOver(event);
        } else {
          onComposerDragOver(event);
        }
      }}
      onDragLeaveCapture={onComposerMentionDragLeaveCapture}
      onDropCapture={(event) => {
        if (dataTransferHasComposerMention(event.dataTransfer.types)) {
          composerMentionDragHandlers.onDrop(event);
        } else {
          onComposerDrop(event);
        }
      }}
    >
      <div
        ref={composerSurfaceRef}
        onPasteCapture={
          isManualComposerLocked
            ? (event) => {
                event.preventDefault();
                event.stopPropagation();
              }
            : hasPendingComposerCard
              ? (event) => {
                  const data = event.clipboardData;
                  if (
                    !data.files.length &&
                    !Array.from(data.items).some((item) => item.kind === "file")
                  )
                    return;
                  toastManager.add({ type: "warning", title: TEXT_ONLY_REQUEST_NOTICE });
                  if (!data.getData("text/plain")) event.preventDefault();
                }
              : undefined
        }
        data-chat-composer-surface="true"
        data-chat-composer-pending-surface={hasPendingComposerCard ? "true" : undefined}
        data-chat-composer-mobile-pending-answer={showMobilePendingAnswerActions || undefined}
        data-chat-composer-mobile-collapsed={isComposerCollapsedMobile ? "true" : "false"}
        data-vibe-composer-locked={isManualComposerLocked ? "true" : undefined}
        className={cn(
          "rounded-[21px] transition-[background-color,box-shadow] duration-200",
          isManualComposerLocked
            ? "bg-muted/35 [&_[data-composer-prompt-editor]]:opacity-65"
            : "focus-within:ring-2 focus-within:ring-ring",
          isDragOverComposer && !isManualComposerLocked
            ? "bg-accent/45 ring-1 ring-primary/70"
            : null,
          projectSelectionRequired ? "opacity-75" : null,
          composerSurfaceClassName,
        )}
        onFocusCapture={onSurfaceFocusCapture}
        onBlurCapture={onSurfaceBlurCapture}
      >
        {children}
      </div>
    </div>
  );
}
