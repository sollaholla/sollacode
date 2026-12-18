import type { ScopedThreadRef } from "@t3tools/contracts";
import { serializeComposerFileLink } from "@t3tools/shared/composerTrigger";
import { useCallback } from "react";

import { nextFileCommentId } from "~/components/files/fileCommentAnnotations";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { type DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { type ComposerHandleRef, useComposerHandleContext } from "~/composerHandleContext";
import { buildFileReviewComment } from "~/reviewCommentContext";
import { resolvePathLinkTarget } from "~/terminal-links";

import type { CodeSelectionReference } from "../CodeEditorViewport";
import { type CodeDiagnosticItem, basename } from "./codeSurfaceUtils";

export interface UseCodeSurfaceChatActionsOptions {
  readonly activeTabPath: string | null;
  readonly activeContents: string;
  readonly effectiveCwd: string;
  readonly isExternalRoot: boolean;
  readonly composerDraftTarget: ScopedThreadRef | DraftId;
  readonly onReturnToChat?: (() => void) | undefined;
}

export interface UseCodeSurfaceChatActionsResult {
  readonly composerRef: ComposerHandleRef | null;
  readonly returnToChatAndFocusComposer: () => void;
  readonly formatChatReferencePath: (relativePath: string) => string;
  readonly handleAskChatToFixDiagnostic: (diag: CodeDiagnosticItem) => void;
  readonly handleReferenceRevisionInChat: (info: {
    readonly shortHash: string;
    readonly authorName: string;
    readonly subject: string;
    readonly diff: string;
  }) => void;
  readonly handleReferenceInChat: (selection: CodeSelectionReference) => void;
  readonly handleInsertMentionInChat: (selection: {
    readonly startLine: number;
    readonly endLine: number;
  }) => void;
  readonly handleReferenceWholeFile: () => void;
}

export function useCodeSurfaceChatActions({
  activeTabPath,
  activeContents,
  effectiveCwd,
  isExternalRoot,
  composerDraftTarget,
  onReturnToChat,
}: UseCodeSurfaceChatActionsOptions): UseCodeSurfaceChatActionsResult {
  const composerRef = useComposerHandleContext();
  const addReviewComment = useComposerDraftStore((store) => store.addReviewComment);

  const returnToChatAndFocusComposer = useCallback(() => {
    if (onReturnToChat) {
      onReturnToChat();
      // Wait for Base UI Sheet close lifecycle to release focus before focusing composer.
      window.requestAnimationFrame(() => {
        window.requestAnimationFrame(() => {
          composerRef?.current?.focusAtEnd();
        });
      });
      return;
    }
    composerRef?.current?.focusAtEnd();
  }, [composerRef, onReturnToChat]);

  const formatChatReferencePath = useCallback(
    (relativePath: string) =>
      isExternalRoot ? resolvePathLinkTarget(relativePath, effectiveCwd) : relativePath,
    [effectiveCwd, isExternalRoot],
  );

  const handleAskChatToFixDiagnostic = useCallback(
    (diag: CodeDiagnosticItem) => {
      const composer = composerRef?.current;
      if (!composer) return;
      const mention = serializeComposerFileLink(
        `${formatChatReferencePath(diag.filePath)}:L${diag.line}`,
      );
      composer.insertTextAtEnd(
        `Please fix this ${diag.severity} at ${mention} (${diag.source ?? "LSP"}): ${diag.message}\n`,
        { ensureLeadingBoundary: true },
      );
      returnToChatAndFocusComposer();
    },
    [composerRef, formatChatReferencePath, returnToChatAndFocusComposer],
  );

  const handleReferenceRevisionInChat = useCallback(
    (info: {
      readonly shortHash: string;
      readonly authorName: string;
      readonly subject: string;
      readonly diff: string;
    }) => {
      const composer = composerRef?.current;
      if (!composer || !activeTabPath) return;
      const snippet =
        info.diff.length > 2_000 ? `${info.diff.slice(0, 2_000)}\n...(truncated)` : info.diff;
      const text = [
        `Regarding commit \`${info.shortHash}\` on \`${formatChatReferencePath(activeTabPath)}\` by ${info.authorName}: "${info.subject}"`,
        snippet ? `\`\`\`diff\n${snippet}\n\`\`\`` : "",
      ]
        .filter(Boolean)
        .join("\n");
      composer.insertTextAtEnd(`${text}\n`, { ensureLeadingBoundary: true });
      returnToChatAndFocusComposer();
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: "Revision referenced in chat",
          description: `${info.shortHash} · ${info.subject}`,
        }),
      );
    },
    [activeTabPath, composerRef, formatChatReferencePath, returnToChatAndFocusComposer],
  );

  const handleReferenceInChat = useCallback(
    (selection: CodeSelectionReference) => {
      if (!activeTabPath) return;
      const comment = buildFileReviewComment({
        id: nextFileCommentId(),
        filePath: formatChatReferencePath(activeTabPath),
        startLine: selection.startLine,
        endLine: selection.endLine,
        text: selection.note ?? "",
        contents: activeContents,
      });
      addReviewComment(composerDraftTarget, comment);
      returnToChatAndFocusComposer();
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: "Referenced in chat",
          description: `${basename(activeTabPath)} (${comment.rangeLabel})`,
        }),
      );
    },
    [
      activeContents,
      activeTabPath,
      addReviewComment,
      composerDraftTarget,
      formatChatReferencePath,
      returnToChatAndFocusComposer,
    ],
  );

  const handleInsertMentionInChat = useCallback(
    (selection: { readonly startLine: number; readonly endLine: number }) => {
      if (!activeTabPath) return;
      const composer = composerRef?.current;
      if (!composer) {
        toastManager.add({
          type: "error",
          title: "Unable to insert mention",
          description: "Open a chat composer and try again.",
        });
        return;
      }
      const lineSuffix =
        selection.startLine === selection.endLine
          ? `:L${selection.startLine}`
          : `:L${selection.startLine}-L${selection.endLine}`;
      const mention = serializeComposerFileLink(
        `${formatChatReferencePath(activeTabPath)}${lineSuffix}`,
      );
      composer.insertTextAtEnd(`${mention} `, { ensureLeadingBoundary: true });
      returnToChatAndFocusComposer();
    },
    [activeTabPath, composerRef, formatChatReferencePath, returnToChatAndFocusComposer],
  );

  const handleReferenceWholeFile = useCallback(() => {
    if (!activeTabPath) return;
    const composer = composerRef?.current;
    if (!composer) return;
    const mention = serializeComposerFileLink(formatChatReferencePath(activeTabPath));
    composer.insertTextAtEnd(`${mention} `, { ensureLeadingBoundary: true });
    returnToChatAndFocusComposer();
  }, [activeTabPath, composerRef, formatChatReferencePath, returnToChatAndFocusComposer]);

  return {
    composerRef,
    returnToChatAndFocusComposer,
    formatChatReferencePath,
    handleAskChatToFixDiagnostic,
    handleReferenceRevisionInChat,
    handleReferenceInChat,
    handleInsertMentionInChat,
    handleReferenceWholeFile,
  };
}
