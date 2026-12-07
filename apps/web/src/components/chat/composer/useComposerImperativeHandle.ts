import type {
  ModelSelection,
  PreviewAnnotationPayload,
  ProviderDriverKind,
  ProviderOptionSelection,
  ScopedThreadRef,
  ServerProvider,
} from "@t3tools/contracts";
import { type Dispatch, type RefObject, type SetStateAction, useImperativeHandle } from "react";
import { randomUUID } from "~/lib/utils";
import {
  clampCollapsedComposerCursor,
  type ComposerTrigger,
  collapseExpandedComposerCursor,
  detectComposerTrigger,
  expandCollapsedComposerCursor,
} from "../../../composer-logic";
import type { ComposerImageAttachment, DraftId } from "../../../composerDraftStore";
import type { ElementContextDraft } from "../../../lib/elementContext";
import {
  type TerminalContextDraft,
  type TerminalContextSelection,
  insertInlineTerminalContextPlaceholder,
} from "../../../lib/terminalContext";
import { resolveVoiceTranscriptInputUpdate } from "../../../pushToTalkTranscription";
import type { ReviewCommentContext } from "../../../reviewCommentContext";
import type { Thread } from "../../../types";
import type { ComposerPromptEditorHandle } from "../../ComposerPromptEditor";
import type { ChatComposerHandle, ChatComposerProps, ComposerSnapshot } from "./composerTypes";

export interface UseComposerImperativeHandleParams {
  readonly composerRef: RefObject<ChatComposerHandle | null>;
  readonly composerEditorRef: RefObject<ComposerPromptEditorHandle | null>;
  readonly composerDraftTarget: ScopedThreadRef | DraftId;
  readonly activeThread: Thread | undefined;
  readonly activePendingProgress: ChatComposerProps["activePendingProgress"];
  readonly composerCursor: number;
  readonly composerTerminalContexts: TerminalContextDraft[];
  readonly composerPreviewAnnotations: PreviewAnnotationPayload[];
  readonly composerReviewComments: ReviewCommentContext[];
  readonly promptRef: RefObject<string>;
  readonly composerImagesRef: RefObject<ComposerImageAttachment[]>;
  readonly composerTerminalContextsRef: RefObject<TerminalContextDraft[]>;
  readonly composerElementContextsRef: RefObject<ElementContextDraft[]>;
  readonly isComposerModelPickerOpen: boolean;
  readonly noProviderAvailable: boolean;
  readonly selectedPromptEffort: string | null;
  readonly selectedModelOptionsForDispatch: ReadonlyArray<ProviderOptionSelection> | undefined;
  readonly selectedModelSelection: ModelSelection;
  readonly selectedProvider: ProviderDriverKind;
  readonly selectedModel: string;
  readonly selectedProviderModels: ReadonlyArray<ServerProvider["models"][number]>;
  readonly insertComposerTextAtEnd: (
    text: string,
    options?: { ensureLeadingBoundary?: boolean },
  ) => boolean;
  readonly handleClipboardPaste: (event: ClipboardEvent) => boolean;
  readonly addComposerFiles: (files: readonly File[], droppedImageId?: string) => void;
  readonly scheduleComposerFocus: () => void;
  readonly onChangeActivePendingUserInputCustomAnswer: ChatComposerProps["onChangeActivePendingUserInputCustomAnswer"];
  readonly setPrompt: (nextPrompt: string) => void;
  readonly clearComposerHighlightedItem: () => void;
  readonly setComposerCursor: Dispatch<SetStateAction<number>>;
  readonly setComposerTrigger: Dispatch<SetStateAction<ComposerTrigger | null>>;
  readonly setIsComposerModelPickerOpen: Dispatch<SetStateAction<boolean>>;
  readonly setNoSlopDialogState: Dispatch<
    SetStateAction<{
      readonly open: boolean;
      readonly initialRole: string;
    }>
  >;
  readonly readComposerSnapshot: () => ComposerSnapshot;
  readonly syncEditorTextPresence: (nextPrompt: string) => void;
  readonly insertComposerDraftTerminalContext: (
    threadRef: ScopedThreadRef | DraftId,
    prompt: string,
    context: TerminalContextDraft,
    index: number,
  ) => boolean;
  readonly hasPendingImageDropsForDraft: () => boolean;
}

/** Exposes ChatComposer's imperative handle methods to ChatView and keyboard shortcuts. */
export function useComposerImperativeHandle(params: UseComposerImperativeHandleParams): void {
  const {
    composerRef,
    composerEditorRef,
    composerDraftTarget,
    activeThread,
    activePendingProgress,
    composerCursor,
    composerTerminalContexts,
    composerPreviewAnnotations,
    composerReviewComments,
    promptRef,
    composerImagesRef,
    composerTerminalContextsRef,
    composerElementContextsRef,
    isComposerModelPickerOpen,
    noProviderAvailable,
    selectedPromptEffort,
    selectedModelOptionsForDispatch,
    selectedModelSelection,
    selectedProvider,
    selectedModel,
    selectedProviderModels,
    insertComposerTextAtEnd,
    handleClipboardPaste,
    addComposerFiles,
    scheduleComposerFocus,
    onChangeActivePendingUserInputCustomAnswer,
    setPrompt,
    clearComposerHighlightedItem,
    setComposerCursor,
    setComposerTrigger,
    setIsComposerModelPickerOpen,
    setNoSlopDialogState,
    readComposerSnapshot,
    syncEditorTextPresence,
    insertComposerDraftTerminalContext,
    hasPendingImageDropsForDraft,
  } = params;

  useImperativeHandle(
    composerRef,
    () => ({
      focusAtEnd: () => {
        composerEditorRef.current?.focusAtEnd();
      },
      focusAt: (cursor: number) => {
        composerEditorRef.current?.focusAt(cursor);
      },
      insertTextAtEnd: insertComposerTextAtEnd,
      handleClipboardPaste,
      addFiles: (files: readonly File[]) => {
        addComposerFiles(files);
        scheduleComposerFocus();
      },
      applyVoiceTranscript: (transcript: string) => {
        const pendingQuestionId = activePendingProgress?.activeQuestion?.id ?? null;
        const update = resolveVoiceTranscriptInputUpdate({
          currentPrompt:
            activePendingProgress?.activeQuestion === null || activePendingProgress === null
              ? promptRef.current
              : activePendingProgress.customAnswer,
          transcript,
          pendingQuestionId,
        });
        const nextExpandedCursor = update.prompt.length;
        const nextCursor = collapseExpandedComposerCursor(update.prompt, nextExpandedCursor);

        promptRef.current = update.prompt;
        if (update.target.kind === "pending-user-input") {
          onChangeActivePendingUserInputCustomAnswer(
            update.target.questionId,
            update.prompt,
            nextCursor,
            nextExpandedCursor,
            false,
          );
        } else {
          setPrompt(update.prompt);
        }
        clearComposerHighlightedItem();
        setComposerCursor(nextCursor);
        setComposerTrigger(null);
        return update;
      },
      openModelPicker: () => {
        setIsComposerModelPickerOpen(true);
      },
      toggleModelPicker: () => {
        setIsComposerModelPickerOpen((open) => !open);
      },
      isModelPickerOpen: () => isComposerModelPickerOpen,
      openNoSlopDialog: (initialRole = "") => {
        setNoSlopDialogState({ open: true, initialRole });
      },
      readSnapshot: () => {
        return readComposerSnapshot();
      },
      resetCursorState: (options?: {
        cursor?: number;
        prompt?: string;
        detectTrigger?: boolean;
      }) => {
        const promptForState = options?.prompt ?? promptRef.current;
        const cursor = clampCollapsedComposerCursor(promptForState, options?.cursor ?? 0);
        syncEditorTextPresence(promptForState);
        clearComposerHighlightedItem();
        setComposerCursor(cursor);
        setComposerTrigger(
          options?.detectTrigger
            ? detectComposerTrigger(
                promptForState,
                expandCollapsedComposerCursor(promptForState, cursor),
              )
            : null,
        );
      },
      addTerminalContext: (selection: TerminalContextSelection) => {
        if (!activeThread) return;
        const snapshot = composerEditorRef.current?.readSnapshot() ?? {
          value: promptRef.current,
          cursor: composerCursor,
          expandedCursor: expandCollapsedComposerCursor(promptRef.current, composerCursor),
          terminalContextIds: composerTerminalContexts.map((context) => context.id),
        };
        const insertion = insertInlineTerminalContextPlaceholder(
          snapshot.value,
          snapshot.expandedCursor,
        );
        const nextCollapsedCursor = collapseExpandedComposerCursor(
          insertion.prompt,
          insertion.cursor,
        );
        const inserted = insertComposerDraftTerminalContext(
          composerDraftTarget,
          insertion.prompt,
          {
            id: randomUUID(),
            threadId: activeThread.id,
            createdAt: new Date().toISOString(),
            ...selection,
          },
          insertion.contextIndex,
        );
        if (!inserted) return;
        promptRef.current = insertion.prompt;
        setComposerCursor(nextCollapsedCursor);
        setComposerTrigger(detectComposerTrigger(insertion.prompt, insertion.cursor));
        window.requestAnimationFrame(() => {
          composerEditorRef.current?.focusAt(nextCollapsedCursor);
        });
      },
      getSendContext: () => ({
        prompt: promptRef.current,
        images: composerImagesRef.current,
        hasPendingImageDrops: hasPendingImageDropsForDraft(),
        terminalContexts: composerTerminalContextsRef.current,
        elementContexts: composerElementContextsRef.current,
        previewAnnotations: composerPreviewAnnotations,
        reviewComments: composerReviewComments,
        selectedPromptEffort,
        selectedModelOptionsForDispatch,
        selectedModelSelection,
        providerAvailable: !noProviderAvailable,
        selectedProvider,
        selectedModel,
        selectedProviderModels,
      }),
    }),
    [
      activePendingProgress,
      activeThread,
      addComposerFiles,
      clearComposerHighlightedItem,
      composerCursor,
      composerDraftTarget,
      composerEditorRef,
      composerElementContextsRef,
      composerImagesRef,
      composerPreviewAnnotations,
      composerReviewComments,
      composerTerminalContexts,
      composerTerminalContextsRef,
      hasPendingImageDropsForDraft,
      insertComposerDraftTerminalContext,
      insertComposerTextAtEnd,
      handleClipboardPaste,
      isComposerModelPickerOpen,
      noProviderAvailable,
      onChangeActivePendingUserInputCustomAnswer,
      promptRef,
      readComposerSnapshot,
      scheduleComposerFocus,
      selectedModel,
      selectedModelOptionsForDispatch,
      selectedModelSelection,
      selectedPromptEffort,
      selectedProvider,
      selectedProviderModels,
      setComposerCursor,
      setComposerTrigger,
      setIsComposerModelPickerOpen,
      setNoSlopDialogState,
      setPrompt,
      syncEditorTextPresence,
    ],
  );
}
