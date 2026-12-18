import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useCallback, useMemo } from "react";

import {
  type DraftId,
  useComposerDraftStore,
  useComposerThreadDraft,
} from "../../../composerDraftStore";
import { useRightPanelOwnerRef } from "../../../rightPanelOwner";
import { useRightPanelStore } from "../../../rightPanelStore";
import { useComposerTextPresence } from "../composerTextPresence";

export interface UseComposerDraftStateParams {
  readonly composerDraftTarget: ScopedThreadRef | DraftId;
  readonly routeKind: "server" | "draft";
  readonly routeThreadRef: ScopedThreadRef;
}

/**
 * Subscribes to the active composer draft slice, text presence flags, right
 * panel file opener, and bound draft-item removal handlers.
 */
export function useComposerDraftState(params: UseComposerDraftStateParams) {
  const { composerDraftTarget, routeKind, routeThreadRef } = params;

  const rightPanelThreadRef = useRightPanelOwnerRef(routeKind === "server" ? routeThreadRef : null);
  const openElementSourceFile = useMemo(
    () =>
      rightPanelThreadRef
        ? (relativePath: string, line?: number) => {
            useRightPanelStore.getState().openFile(rightPanelThreadRef, relativePath, line);
          }
        : undefined,
    [rightPanelThreadRef],
  );

  const composerDraft = useComposerThreadDraft(composerDraftTarget);
  const prompt = composerDraft.prompt;
  const {
    currentEditorHasText,
    currentEditorPromptTooLong,
    setEditorHasText,
    syncEditorTextPresence,
  } = useComposerTextPresence(prompt);

  const draftKey =
    typeof composerDraftTarget === "string"
      ? `draft:${composerDraftTarget}`
      : `thread:${scopedThreadKey(composerDraftTarget)}`;

  const setComposerDraftPrompt = useComposerDraftStore((store) => store.setPrompt);
  const setComposerDraftModelSelection = useComposerDraftStore((store) => store.setModelSelection);
  const setComposerDraftRuntimeMode = useComposerDraftStore((store) => store.setRuntimeMode);
  const setComposerDraftInteractionMode = useComposerDraftStore(
    (store) => store.setInteractionMode,
  );
  const addComposerDraftImage = useComposerDraftStore((store) => store.addImage);
  const addComposerDraftImages = useComposerDraftStore((store) => store.addImages);
  const removeComposerDraftImage = useComposerDraftStore((store) => store.removeImage);
  const insertComposerDraftTerminalContext = useComposerDraftStore(
    (store) => store.insertTerminalContext,
  );
  const removeComposerDraftTerminalContext = useComposerDraftStore(
    (store) => store.removeTerminalContext,
  );
  const setComposerDraftTerminalContexts = useComposerDraftStore(
    (store) => store.setTerminalContexts,
  );
  const removeComposerDraftElementContext = useComposerDraftStore(
    (store) => store.removeElementContext,
  );
  const removeComposerDraftPreviewAnnotation = useComposerDraftStore(
    (store) => store.removePreviewAnnotation,
  );
  const removeComposerDraftReviewComment = useComposerDraftStore(
    (store) => store.removeReviewComment,
  );
  const clearComposerDraftPersistedAttachments = useComposerDraftStore(
    (store) => store.clearPersistedAttachments,
  );
  const clearComposerDraftPromptAndImages = useComposerDraftStore(
    (store) => store.clearComposerPromptAndImages,
  );
  const syncComposerDraftPersistedAttachments = useComposerDraftStore(
    (store) => store.syncPersistedAttachments,
  );
  const getComposerDraft = useComposerDraftStore((store) => store.getComposerDraft);

  const handleRemovePreviewAnnotation = useCallback(
    (annotationId: string) => {
      removeComposerDraftPreviewAnnotation(composerDraftTarget, annotationId);
    },
    [composerDraftTarget, removeComposerDraftPreviewAnnotation],
  );
  const handleRemoveReviewComment = useCallback(
    (commentId: string) => {
      removeComposerDraftReviewComment(composerDraftTarget, commentId);
    },
    [composerDraftTarget, removeComposerDraftReviewComment],
  );
  const handleRemoveElementContext = useCallback(
    (contextId: string) => {
      removeComposerDraftElementContext(composerDraftTarget, contextId);
    },
    [composerDraftTarget, removeComposerDraftElementContext],
  );

  return {
    rightPanelThreadRef,
    openElementSourceFile,
    composerDraft,
    prompt,
    draftKey,
    composerImages: composerDraft.images,
    composerTerminalContexts: composerDraft.terminalContexts,
    composerElementContexts: composerDraft.elementContexts,
    composerPreviewAnnotations: composerDraft.previewAnnotations,
    composerReviewComments: composerDraft.reviewComments,
    nonPersistedComposerImageIds: composerDraft.nonPersistedImageIds,
    currentEditorHasText,
    currentEditorPromptTooLong,
    setEditorHasText,
    syncEditorTextPresence,
    setComposerDraftPrompt,
    setComposerDraftModelSelection,
    setComposerDraftRuntimeMode,
    setComposerDraftInteractionMode,
    addComposerDraftImage,
    addComposerDraftImages,
    removeComposerDraftImage,
    insertComposerDraftTerminalContext,
    removeComposerDraftTerminalContext,
    setComposerDraftTerminalContexts,
    clearComposerDraftPersistedAttachments,
    clearComposerDraftPromptAndImages,
    syncComposerDraftPersistedAttachments,
    getComposerDraft,
    handleRemovePreviewAnnotation,
    handleRemoveReviewComment,
    handleRemoveElementContext,
  };
}
