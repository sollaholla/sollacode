import type {
  EnvironmentId,
  ModelSelection,
  PreviewAnnotationPayload,
  ProviderDriverKind,
  ProviderOptionSelection,
  ScopedThreadRef,
  ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import { useCallback, useEffect, useMemo, useRef } from "react";
import {
  clampCollapsedComposerCursor,
  type ComposerTrigger,
  collapseExpandedComposerCursor,
  detectComposerTrigger,
  expandCollapsedComposerCursor,
  isComposerSubmitBlocked,
  isEnabledComposerSubmitButton,
  shouldSubmitComposerOnEnter,
} from "../../../composer-logic";
import type { ComposerImageAttachment, DraftId } from "../../../composerDraftStore";
import type { ElementContextDraft } from "../../../lib/elementContext";
import type { TerminalContextDraft } from "../../../lib/terminalContext";
import type { PendingUserInputDraftAnswer } from "../../../pendingUserInput";
import type { ReviewCommentContext } from "../../../reviewCommentContext";
import type { PendingApproval, PendingUserInput } from "../../../session-logic";
import type { SessionPhase, Thread } from "../../../types";
import { deriveComposerSendState } from "../../ChatView.logic";
import type { ComposerPromptEditorHandle } from "../../ComposerPromptEditor";
import type { ComposerFooterLayoutMode } from "../../composerFooterLayout";
import type { ComposerCommandItem } from "../ComposerCommandMenu";
import type { ComposerSendUnavailableReason } from "../ComposerPrimaryActions";
import type { ActiveComposerTextTarget } from "../composerInputTarget";
import {
  acceptsFollowUpWithKey,
  resolveFollowUpSuggestionPreview,
  useFollowUpSuggestion,
} from "../followUpSuggestion";
import { resolveProcessingComposerEnterAction } from "../mobileComposerPresentation";
import {
  deriveComposerFooterActionLayoutKey,
  deriveComposerPendingPrimaryAction,
  deriveComposerSubmitPresentationState,
} from "./composerSubmitPresentation";
import type {
  ChatComposerHandle,
  ChatComposerProps,
  ComposerSnapshot,
  PendingPrimaryActionState,
} from "./composerTypes";
import { useComposerImperativeHandle } from "./useComposerImperativeHandle";
import {
  useComposerFooterLayout,
  useComposerMobileKeyboardDismiss,
  useComposerPendingQuote,
} from "./useComposerViewportAndQuoteEffects";

export interface UseComposerSubmitAndHandleParams {
  composerDraftTarget: ScopedThreadRef | DraftId;
  environmentId: EnvironmentId;
  draftId: DraftId | null;
  activeThreadId: ThreadId | null;
  activeThread: Thread | undefined;
  isServerThread: boolean;
  acceptUntargetedQuotes: boolean;
  projectSelectionRequired: boolean;
  phase: SessionPhase;
  isInterruptible: boolean;
  isConnecting: boolean;
  isSendBusy: boolean;
  isPreparingWorktree: boolean;
  pushToTalkStatus: ChatComposerProps["pushToTalkStatus"];
  isInterrupting: boolean;
  hasQueuedSendNow: boolean;
  isPromotingQueued: boolean;
  environmentUnavailable: ChatComposerProps["environmentUnavailable"];
  prompt: string;
  composerImages: ComposerImageAttachment[];
  composerTerminalContexts: TerminalContextDraft[];
  composerElementContexts: ElementContextDraft[];
  composerPreviewAnnotations: PreviewAnnotationPayload[];
  composerReviewComments: ReviewCommentContext[];
  nonPersistedComposerImageIds: string[];
  activePendingApproval: PendingApproval | null;
  pendingUserInputs: PendingUserInput[];
  activePendingProgress: ChatComposerProps["activePendingProgress"];
  activePendingResolvedAnswers: Record<string, unknown> | null;
  activePendingIsResponding: boolean;
  activePendingDraftAnswers: Record<string, PendingUserInputDraftAnswer>;
  showPlanFollowUpPrompt: boolean;
  activeProposedPlan: Thread["proposedPlans"][number] | null;
  activePlan: object | null;
  sidebarProposedPlan: object | null;
  planSidebarOpen: boolean;
  followUpSuggestionsEnabled: boolean;
  isMobileViewport: boolean;
  isComposerCollapsedMobile: boolean;
  isComposerApprovalState: boolean;
  composerCursor: number;
  setComposerCursor: React.Dispatch<React.SetStateAction<number>>;
  setComposerTrigger: React.Dispatch<React.SetStateAction<ComposerTrigger | null>>;
  setIsComposerFocused: React.Dispatch<React.SetStateAction<boolean>>;
  isComposerModelPickerOpen: boolean;
  setIsComposerModelPickerOpen: React.Dispatch<React.SetStateAction<boolean>>;
  setNoSlopDialogState: React.Dispatch<
    React.SetStateAction<{
      readonly open: boolean;
      readonly initialRole: string;
    }>
  >;
  composerEditorRef: React.RefObject<ComposerPromptEditorHandle | null>;
  composerFormRef: React.RefObject<HTMLFormElement | null>;
  composerBlurFrameRef: React.RefObject<number | null>;
  expandMobileComposerRef: React.RefObject<() => void>;
  promptRef: React.RefObject<string>;
  composerImagesRef: React.RefObject<ComposerImageAttachment[]>;
  composerTerminalContextsRef: React.RefObject<TerminalContextDraft[]>;
  composerElementContextsRef: React.RefObject<ElementContextDraft[]>;
  composerRef: React.RefObject<ChatComposerHandle | null>;
  currentEditorHasText: boolean;
  currentEditorPromptTooLong: boolean;
  syncEditorTextPresence: (nextPrompt: string) => void;
  hasPendingImageDropsForDraft: () => boolean;
  addComposerFiles: (files: readonly File[], droppedImageId?: string) => void;
  handleClipboardPaste: (event: ClipboardEvent) => boolean;
  resetDragState: () => void;
  noProviderAvailable: boolean;
  isSendDisabled: boolean;
  settingsUpdateLabel: string | null;
  selectedPromptEffort: string | null;
  selectedModelOptionsForDispatch: ReadonlyArray<ProviderOptionSelection> | undefined;
  selectedModelSelection: ModelSelection;
  selectedProvider: ProviderDriverKind;
  selectedModel: string;
  selectedProviderModels: ReadonlyArray<ServerProvider["models"][number]>;
  composerMenuOpenRef: React.RefObject<boolean>;
  composerMenuItemsRef: React.RefObject<ComposerCommandItem[]>;
  activeComposerMenuItemRef: React.RefObject<ComposerCommandItem | null>;
  clearComposerHighlightedItem: () => void;
  resolveActiveComposerTrigger: () => {
    snapshot: { value: string; cursor: number; expandedCursor: number };
    trigger: ComposerTrigger | null;
  };
  onSelectComposerItem: (item: ComposerCommandItem) => void;
  nudgeComposerMenuHighlight: (key: "ArrowDown" | "ArrowUp") => void;
  setPrompt: (nextPrompt: string) => void;
  setPromptFromTraits: (nextPrompt: string) => void;
  setComposerDraftPrompt: (threadRef: ScopedThreadRef | DraftId, prompt: string) => void;
  insertComposerDraftTerminalContext: (
    threadRef: ScopedThreadRef | DraftId,
    prompt: string,
    context: TerminalContextDraft,
    index: number,
  ) => boolean;
  resolveTextTarget: () => ActiveComposerTextTarget;
  applyPromptReplacement: (
    rangeStart: number,
    rangeEnd: number,
    replacement: string,
    options?: { expectedText?: string; focusEditorAfterReplace?: boolean },
  ) => boolean;
  readComposerSnapshot: () => ComposerSnapshot;
  insertComposerTextAtEnd: (text: string, options?: { ensureLeadingBoundary?: boolean }) => boolean;
  onSend: ChatComposerProps["onSend"];
  onPromoteQueued: () => void;
  onChangeActivePendingUserInputCustomAnswer: ChatComposerProps["onChangeActivePendingUserInputCustomAnswer"];
  toggleInteractionMode: () => void;
  scheduleComposerFocus: () => void;
}

export interface UseComposerSubmitAndHandleResult {
  composerFooterLayoutMode: ComposerFooterLayoutMode;
  isComposerPrimaryActionsCompact: boolean;
  nonPersistedComposerImageIdSet: ReadonlySet<string>;
  showNoProviderInlineNotice: boolean;
  hasComposerHeader: boolean;
  showCollapsedMobilePromptRow: boolean;
  showPlanSidebarToggle: boolean;
  followUpPreview: string | null;
  acceptFollowUpSuggestion: () => void;
  pendingPrimaryAction: PendingPrimaryActionState | null;
  sendWhileRunning: boolean;
  hasCurrentSendableContent: boolean;
  canSendEmptyResume: boolean;
  collapsedComposerShowsStop: boolean;
  collapsedComposerPrimaryActionDisabled: boolean;
  collapsedComposerPrimaryActionLabel: string;
  showMobilePendingAnswerActions: boolean;
  showComposerCutButton: boolean;
  isEnvironmentUnavailable: boolean;
  unavailableReason: ComposerSendUnavailableReason | null;
  submitComposer: (
    event?: { preventDefault: () => void },
    sendOptions?: { readonly allowEmptyResume?: boolean },
  ) => void;
  handleEmptyResumeClick: () => void;
  onComposerCommandKey: (
    key: "ArrowDown" | "ArrowUp" | "Enter" | "Tab",
    event: KeyboardEvent,
  ) => boolean;
}

export function useComposerSubmitAndHandle(
  params: UseComposerSubmitAndHandleParams,
): UseComposerSubmitAndHandleResult {
  const {
    composerDraftTarget,
    environmentId,
    draftId,
    activeThreadId,
    activeThread,
    isServerThread,
    acceptUntargetedQuotes,
    projectSelectionRequired,
    phase,
    isInterruptible,
    isConnecting,
    isSendBusy,
    isPreparingWorktree,
    pushToTalkStatus,
    isInterrupting,
    hasQueuedSendNow,
    isPromotingQueued,
    environmentUnavailable,
    prompt,
    composerImages,
    composerTerminalContexts,
    composerElementContexts,
    composerPreviewAnnotations,
    composerReviewComments,
    nonPersistedComposerImageIds,
    activePendingApproval,
    pendingUserInputs,
    activePendingProgress,
    activePendingResolvedAnswers,
    activePendingIsResponding,
    activePendingDraftAnswers,
    showPlanFollowUpPrompt,
    activeProposedPlan,
    activePlan,
    sidebarProposedPlan,
    planSidebarOpen,
    followUpSuggestionsEnabled,
    isMobileViewport,
    isComposerCollapsedMobile,
    isComposerApprovalState,
    composerCursor,
    setComposerCursor,
    setComposerTrigger,
    setIsComposerFocused,
    isComposerModelPickerOpen,
    setIsComposerModelPickerOpen,
    setNoSlopDialogState,
    composerEditorRef,
    composerFormRef,
    composerBlurFrameRef,
    expandMobileComposerRef,
    promptRef,
    composerImagesRef,
    composerTerminalContextsRef,
    composerElementContextsRef,
    composerRef,
    currentEditorHasText,
    currentEditorPromptTooLong,
    syncEditorTextPresence,
    hasPendingImageDropsForDraft,
    addComposerFiles,
    handleClipboardPaste,
    resetDragState,
    noProviderAvailable,
    isSendDisabled,
    settingsUpdateLabel,
    selectedPromptEffort,
    selectedModelOptionsForDispatch,
    selectedModelSelection,
    selectedProvider,
    selectedModel,
    selectedProviderModels,
    composerMenuOpenRef,
    composerMenuItemsRef,
    activeComposerMenuItemRef,
    clearComposerHighlightedItem,
    resolveActiveComposerTrigger,
    onSelectComposerItem,
    nudgeComposerMenuHighlight,
    setPrompt,
    setPromptFromTraits,
    setComposerDraftPrompt,
    insertComposerDraftTerminalContext,
    resolveTextTarget,
    readComposerSnapshot,
    insertComposerTextAtEnd,
    onSend,
    onPromoteQueued,
    onChangeActivePendingUserInputCustomAnswer,
    toggleInteractionMode,
    scheduleComposerFocus,
  } = params;

  const activePendingUserInput = pendingUserInputs[0] ?? null;

  // ------------------------------------------------------------------
  // Derived: composer send state & presentation flags
  // ------------------------------------------------------------------
  const composerSendState = useMemo(
    () =>
      deriveComposerSendState({
        prompt,
        imageCount: composerImages.length,
        terminalContexts: composerTerminalContexts,
        elementContextCount:
          composerElementContexts.length +
          composerPreviewAnnotations.length +
          composerReviewComments.length,
      }),
    [
      composerElementContexts.length,
      composerImages.length,
      composerPreviewAnnotations.length,
      composerReviewComments.length,
      composerTerminalContexts,
      prompt,
    ],
  );

  const nonPersistedComposerImageIdSet = useMemo(
    () => new Set(nonPersistedComposerImageIds),
    [nonPersistedComposerImageIds],
  );

  const composerFooterActionLayoutKey = useMemo(
    () =>
      deriveComposerFooterActionLayoutKey({
        activePendingProgress,
        activePendingIsResponding,
        isInterruptible,
        hasQueuedSendNow,
        hasSendableContent: composerSendState.hasSendableContent,
        showPlanFollowUpPrompt,
        isSendBusy,
        isConnecting,
        isPreparingWorktree,
      }),
    [
      activePendingIsResponding,
      activePendingProgress,
      composerSendState.hasSendableContent,
      isConnecting,
      isPreparingWorktree,
      isSendBusy,
      isInterruptible,
      hasQueuedSendNow,
      showPlanFollowUpPrompt,
    ],
  );

  // ------------------------------------------------------------------
  // Follow-up suggestion
  // ------------------------------------------------------------------
  const latestThreadMessage = activeThread?.messages.at(-1);
  const followUpReplyId =
    isServerThread &&
    latestThreadMessage !== undefined &&
    latestThreadMessage.role === "assistant" &&
    !latestThreadMessage.streaming &&
    phase !== "running" &&
    !isConnecting &&
    !isSendBusy &&
    pushToTalkStatus === null &&
    activePendingApproval === null &&
    pendingUserInputs.length === 0 &&
    !showPlanFollowUpPrompt &&
    !projectSelectionRequired &&
    !noProviderAvailable
      ? latestThreadMessage.id
      : null;
  const followUpSuggestion = useFollowUpSuggestion({
    environmentId,
    threadId: activeThreadId,
    replyId: followUpReplyId,
    enabled: followUpSuggestionsEnabled,
    composerEmpty: prompt.trim().length === 0,
  });
  const followUpPreview =
    followUpReplyId === null
      ? null
      : resolveFollowUpSuggestionPreview({
          value: prompt,
          suggestion: followUpSuggestion,
        });
  const acceptFollowUpSuggestion = useCallback(() => {
    if (followUpSuggestion !== null) setPromptFromTraits(followUpSuggestion);
  }, [followUpSuggestion, setPromptFromTraits]);

  const pendingPrimaryAction = useMemo<PendingPrimaryActionState | null>(
    () =>
      deriveComposerPendingPrimaryAction({
        activePendingProgress,
        activePendingIsResponding,
        activePendingResolvedAnswers,
        activePendingDraftAnswers,
      }),
    [
      activePendingDraftAnswers,
      activePendingIsResponding,
      activePendingProgress,
      activePendingResolvedAnswers,
    ],
  );

  const {
    showNoProviderInlineNotice,
    hasComposerHeader,
    showCollapsedMobilePromptRow,
    composerFooterHasWideActions,
    showPlanSidebarToggle,
    sendWhileRunning,
    hasCurrentSendableContent,
    canSendEmptyResume,
    queuedPromotionDisabled,
    collapsedComposerShowsStop,
    collapsedComposerPrimaryActionDisabled,
    collapsedComposerPrimaryActionLabel,
    showMobilePendingAnswerActions,
    showComposerCutButton,
    isEnvironmentUnavailable,
    unavailableReason,
  } = deriveComposerSubmitPresentationState({
    noProviderAvailable,
    isComposerApprovalState,
    activePendingProgress,
    projectSelectionRequired,
    isConnecting,
    environmentUnavailable,
    pendingUserInputs,
    showPlanFollowUpPrompt,
    activeProposedPlan,
    isComposerCollapsedMobile,
    settingsUpdateLabel,
    activePlan,
    sidebarProposedPlan,
    planSidebarOpen,
    isInterruptible,
    phase,
    currentEditorHasText,
    hasSendableContent: composerSendState.hasSendableContent,
    isServerThread,
    activeThread,
    hasQueuedSendNow,
    isPromotingQueued,
    isSendBusy,
    isSendDisabled,
    isInterrupting,
    isMobileViewport,
    activePendingApproval,
    pendingPrimaryAction,
    prompt,
    composerImageCount: composerImages.filter((image) => image.type === "image").length,
  });

  // ------------------------------------------------------------------
  // Sync refs back to parent
  // ------------------------------------------------------------------
  useEffect(() => {
    promptRef.current = prompt;
    setComposerCursor((existing) => clampCollapsedComposerCursor(prompt, existing));
  }, [prompt, promptRef, setComposerCursor]);

  useEffect(() => {
    composerImagesRef.current = composerImages;
  }, [composerImages, composerImagesRef]);

  useEffect(() => {
    composerTerminalContextsRef.current = composerTerminalContexts;
  }, [composerTerminalContexts, composerTerminalContextsRef]);

  useEffect(() => {
    composerElementContextsRef.current = composerElementContexts;
  }, [composerElementContexts, composerElementContextsRef]);

  const lastSyncedPendingInputRef = useRef<{
    requestId: string | null;
    questionId: string | null;
  } | null>(null);

  useEffect(() => {
    const nextCustomAnswer = activePendingProgress?.customAnswer;
    if (typeof nextCustomAnswer !== "string") {
      lastSyncedPendingInputRef.current = null;
      return;
    }

    const nextRequestId = activePendingUserInput?.requestId ?? null;
    const nextQuestionId = activePendingProgress?.activeQuestion?.id ?? null;
    const questionChanged =
      lastSyncedPendingInputRef.current?.requestId !== nextRequestId ||
      lastSyncedPendingInputRef.current?.questionId !== nextQuestionId;
    const textChangedExternally = promptRef.current !== nextCustomAnswer;

    lastSyncedPendingInputRef.current = {
      requestId: nextRequestId,
      questionId: nextQuestionId,
    };

    if (!questionChanged && !textChangedExternally) {
      return;
    }

    promptRef.current = nextCustomAnswer;
    const nextCursor = collapseExpandedComposerCursor(nextCustomAnswer, nextCustomAnswer.length);
    setComposerCursor(nextCursor);
    setComposerTrigger(
      detectComposerTrigger(
        nextCustomAnswer,
        expandCollapsedComposerCursor(nextCustomAnswer, nextCursor),
      ),
    );
    clearComposerHighlightedItem();
  }, [
    activePendingProgress?.customAnswer,
    activePendingProgress?.activeQuestion?.id,
    activePendingUserInput?.requestId,
    clearComposerHighlightedItem,
    promptRef,
    setComposerCursor,
    setComposerTrigger,
  ]);

  // ------------------------------------------------------------------
  // Reset compositor state on thread/draft change
  // ------------------------------------------------------------------
  useEffect(() => {
    clearComposerHighlightedItem();
    setComposerCursor(collapseExpandedComposerCursor(promptRef.current, promptRef.current.length));
    setComposerTrigger(detectComposerTrigger(promptRef.current, promptRef.current.length));
    resetDragState();
  }, [
    draftId,
    activeThreadId,
    clearComposerHighlightedItem,
    promptRef,
    resetDragState,
    setComposerCursor,
    setComposerTrigger,
  ]);

  // ------------------------------------------------------------------
  // Footer responsive layout & mobile keyboard dismissal
  // ------------------------------------------------------------------
  const { composerFooterLayoutMode, isComposerPrimaryActionsCompact } = useComposerFooterLayout({
    composerFormRef,
    activeThreadId,
    composerFooterActionLayoutKey,
    composerFooterHasWideActions,
  });

  const { dismissMobileKeyboardOnSubmit, dismissMobileKeyboardAfterSend } =
    useComposerMobileKeyboardDismiss({
      isMobileViewport,
      isSendBusy,
      isSendDisabled,
      isConnecting,
      noProviderAvailable,
      environmentUnavailable,
      activePendingProgress,
      activePendingResolvedAnswers,
      showPlanFollowUpPrompt,
      hasCurrentSendableContent,
      composerEditorRef,
      composerFormRef,
      composerBlurFrameRef,
      setIsComposerFocused,
    });

  // The keyboard used to also be dismissed here, from a pointerdown/touchstart
  // capture handler, to keep the blur inside the originating gesture — mobile
  // WebKit can ignore a blur that waits on form submit. But blurring on
  // pointerdown resizes the visual viewport mid-tap: the composer reflows
  // downward and the finger is no longer over the send button when the click
  // resolves, so the first tap only closed the keyboard and the message needed
  // tapping send twice. `submitComposer` already dismisses after committing,
  // from inside the click — itself a user gesture — so this was redundant as
  // well as harmful.

  const submitComposer = useCallback(
    (
      event?: { preventDefault: () => void },
      sendOptions?: { readonly allowEmptyResume?: boolean },
    ) => {
      if (
        isComposerSubmitBlocked({
          noProviderAvailable,
          isSendDisabled,
          pushToTalkStatus,
          promptTooLong: currentEditorPromptTooLong,
        })
      ) {
        event?.preventDefault();
        return;
      }
      if (!activePendingProgress) {
        const currentEditorPrompt = composerEditorRef.current?.readSnapshot().value;
        if (currentEditorPrompt !== undefined && currentEditorPrompt !== promptRef.current) {
          promptRef.current = currentEditorPrompt;
          setComposerDraftPrompt(composerDraftTarget, currentEditorPrompt);
        }
      }
      if (dismissMobileKeyboardOnSubmit) {
        dismissMobileKeyboardAfterSend();
      }
      onSend(event, undefined, sendOptions);
    },
    [
      activePendingProgress,
      composerDraftTarget,
      composerEditorRef,
      dismissMobileKeyboardAfterSend,
      dismissMobileKeyboardOnSubmit,
      currentEditorPromptTooLong,
      isSendDisabled,
      noProviderAvailable,
      onSend,
      promptRef,
      pushToTalkStatus,
      setComposerDraftPrompt,
    ],
  );
  const handleEmptyResumeClick = useCallback(() => {
    submitComposer(undefined, { allowEmptyResume: true });
  }, [submitComposer]);

  useComposerPendingQuote({
    composerDraftTarget,
    acceptUntargetedQuotes,
    isComposerCollapsedMobile,
    promptRef,
    composerEditorRef,
    expandMobileComposerRef,
    resolveTextTarget,
    onChangeActivePendingUserInputCustomAnswer,
    setComposerDraftPrompt,
    setComposerCursor,
    setComposerTrigger,
    clearComposerHighlightedItem,
  });

  // ------------------------------------------------------------------
  // Command key handling
  // ------------------------------------------------------------------
  const onComposerCommandKey = (
    key: "ArrowDown" | "ArrowUp" | "Enter" | "Tab",
    event: KeyboardEvent,
  ) => {
    if (key === "Tab" && event.shiftKey) {
      toggleInteractionMode();
      return true;
    }
    const { trigger } = resolveActiveComposerTrigger();
    const menuIsActive = composerMenuOpenRef.current || trigger !== null;
    if (menuIsActive) {
      const currentItems = composerMenuItemsRef.current;
      const selectedItem = activeComposerMenuItemRef.current ?? currentItems[0];
      if (key === "ArrowDown" && currentItems.length > 0) {
        nudgeComposerMenuHighlight("ArrowDown");
        return true;
      }
      if (key === "ArrowUp" && currentItems.length > 0) {
        nudgeComposerMenuHighlight("ArrowUp");
        return true;
      }
      if ((key === "Enter" || key === "Tab") && selectedItem) {
        onSelectComposerItem(selectedItem);
        return true;
      }
    }
    if (
      key === "Tab" &&
      followUpPreview !== null &&
      composerCursor === prompt.length &&
      acceptsFollowUpWithKey(event)
    ) {
      acceptFollowUpSuggestion();
      return true;
    }
    if (
      key === "Enter" &&
      shouldSubmitComposerOnEnter({ isMobileViewport, shiftKey: event.shiftKey })
    ) {
      // Enter must honour the same guard as the send button rather than infer
      // permission from the rendered submit button. While a turn is running the
      // primary action is Stop, so no submit button exists to read a disabled
      // state from — and a transcription still writing into the draft would
      // otherwise be submitted half-finished into the middle of the turn.
      if (
        isComposerSubmitBlocked({
          noProviderAvailable,
          isSendDisabled,
          pushToTalkStatus,
          promptTooLong: currentEditorPromptTooLong,
        })
      ) {
        return true;
      }
      const enterAction = resolveProcessingComposerEnterAction({
        hasQueuedMessages: hasQueuedSendNow,
        hasCurrentSendableContent,
        queuedPromotionDisabled,
      });
      if (enterAction === "promote-queued") {
        onPromoteQueued();
        return true;
      }
      if (enterAction === null) {
        return true;
      }
      const composerForm = composerFormRef.current;
      const submitButton =
        composerForm?.querySelector<HTMLButtonElement>('button[type="submit"]') ?? null;
      if (composerForm && isEnabledComposerSubmitButton(submitButton)) {
        composerForm.requestSubmit(submitButton);
      }
      return true;
    }
    return false;
  };

  // ------------------------------------------------------------------
  // Imperative handle
  // ------------------------------------------------------------------
  useComposerImperativeHandle({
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
  });

  return {
    composerFooterLayoutMode,
    isComposerPrimaryActionsCompact,
    nonPersistedComposerImageIdSet,
    showNoProviderInlineNotice,
    hasComposerHeader,
    showCollapsedMobilePromptRow,
    showPlanSidebarToggle,
    followUpPreview,
    acceptFollowUpSuggestion,
    pendingPrimaryAction,
    sendWhileRunning,
    hasCurrentSendableContent,
    canSendEmptyResume,
    collapsedComposerShowsStop,
    collapsedComposerPrimaryActionDisabled,
    collapsedComposerPrimaryActionLabel,
    showMobilePendingAnswerActions,
    showComposerCutButton,
    isEnvironmentUnavailable,
    unavailableReason,
    submitComposer,
    handleEmptyResumeClick,
    onComposerCommandKey,
  };
}
