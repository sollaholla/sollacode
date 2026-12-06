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
import { isActionApprovalQuestion } from "@t3tools/shared/actionApproval";
import { isCredentialRequestQuestion } from "@t3tools/shared/credentialRequest";
import {
  isResponseApprovalQuestion,
  RESPONSE_APPROVAL_DISMISS_CHOICE,
} from "@t3tools/shared/responseApprovalPrompt";
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { randomUUID } from "~/lib/utils";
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
import {
  buildQuotedPrompt,
  composerQuoteTargetKey,
  useComposerQuoteStore,
} from "../../../composerQuote";
import { hasTransferableComposerContent } from "../../../composerTransferClipboard";
import type { ElementContextDraft } from "../../../lib/elementContext";
import {
  type TerminalContextDraft,
  type TerminalContextSelection,
  insertInlineTerminalContextPlaceholder,
} from "../../../lib/terminalContext";
import type { PendingUserInputDraftAnswer } from "../../../pendingUserInput";
import { resolveVoiceTranscriptInputUpdate } from "../../../pushToTalkTranscription";
import type { ReviewCommentContext } from "../../../reviewCommentContext";
import type { PendingApproval, PendingUserInput } from "../../../session-logic";
import type { SessionPhase, Thread } from "../../../types";
import { deriveComposerSendState } from "../../ChatView.logic";
import type { ComposerPromptEditorHandle } from "../../ComposerPromptEditor";
import {
  type ComposerFooterLayoutMode,
  resolveComposerFooterLayoutMode,
  shouldUseCompactComposerPrimaryActions,
} from "../../composerFooterLayout";
import type { ComposerCommandItem } from "../ComposerCommandMenu";
import type { ComposerSendUnavailableReason } from "../ComposerPrimaryActions";
import type { ActiveComposerTextTarget } from "../composerInputTarget";
import {
  acceptsFollowUpWithKey,
  resolveFollowUpSuggestionPreview,
  useFollowUpSuggestion,
} from "../followUpSuggestion";
import {
  resolveProcessingComposerEnterAction,
  shouldSendComposerWhileProcessing,
} from "../mobileComposerPresentation";
import { shouldDismissMobileKeyboardOnSubmit } from "../mobileComposerViewport";
import type {
  ChatComposerHandle,
  ChatComposerProps,
  ComposerSnapshot,
  PendingPrimaryActionState,
} from "./composerTypes";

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
    applyPromptReplacement,
    readComposerSnapshot,
    insertComposerTextAtEnd,
    onSend,
    onPromoteQueued,
    onChangeActivePendingUserInputCustomAnswer,
    toggleInteractionMode,
    scheduleComposerFocus,
  } = params;

  const [composerFooterLayoutMode, setComposerFooterLayoutMode] =
    useState<ComposerFooterLayoutMode>("full");
  const [isComposerPrimaryActionsCompact, setIsComposerPrimaryActionsCompact] = useState(false);
  const mobileKeyboardDismissFrameRef = useRef<number | null>(null);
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

  const showNoProviderInlineNotice =
    noProviderAvailable &&
    !isComposerApprovalState &&
    !activePendingProgress &&
    !projectSelectionRequired &&
    !isConnecting &&
    environmentUnavailable === null;
  const hasComposerHeader =
    isComposerApprovalState ||
    pendingUserInputs.length > 0 ||
    (showPlanFollowUpPrompt && activeProposedPlan !== null);
  const showCollapsedMobilePromptRow =
    isComposerCollapsedMobile && !isComposerApprovalState && pendingUserInputs.length === 0;

  const composerFooterHasWideActions =
    showPlanFollowUpPrompt || activePendingProgress !== null || settingsUpdateLabel !== null;
  const showPlanSidebarToggle = Boolean(activePlan || sidebarProposedPlan || planSidebarOpen);
  const composerFooterActionLayoutKey = useMemo(() => {
    if (activePendingProgress) {
      return `pending:${activePendingProgress.questionIndex}:${activePendingProgress.isLastQuestion}:${activePendingIsResponding}`;
    }
    if (isInterruptible) {
      return `running:${hasQueuedSendNow}:${composerSendState.hasSendableContent}`;
    }
    if (showPlanFollowUpPrompt) {
      return composerSendState.hasSendableContent ? "plan:send" : "plan:implement";
    }
    return `idle:${composerSendState.hasSendableContent}:${isSendBusy}:${isConnecting}:${isPreparingWorktree}`;
  }, [
    activePendingIsResponding,
    activePendingProgress,
    composerSendState.hasSendableContent,
    isConnecting,
    isPreparingWorktree,
    isSendBusy,
    isInterruptible,
    hasQueuedSendNow,
    showPlanFollowUpPrompt,
  ]);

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
      activePendingProgress
        ? {
            questionIndex: activePendingProgress.questionIndex,
            isLastQuestion: activePendingProgress.isLastQuestion,
            canAdvance: activePendingProgress.canAdvance,
            isResponding: activePendingIsResponding,
            isComplete: Boolean(activePendingResolvedAnswers),
            ...(isActionApprovalQuestion(activePendingProgress.activeQuestion)
              ? {
                  submitLabel:
                    activePendingProgress.customAnswer.trim().length > 0
                      ? "Request changes"
                      : "Approve",
                }
              : isResponseApprovalQuestion(activePendingProgress.activeQuestion)
                ? {
                    submitLabel:
                      activePendingProgress.customAnswer.trim().length > 0
                        ? "Send reply"
                        : activePendingDraftAnswers[
                              activePendingProgress.activeQuestion?.id ?? ""
                            ]?.selectedOptionLabels?.includes(RESPONSE_APPROVAL_DISMISS_CHOICE)
                          ? "Dismiss"
                          : "Approve",
                  }
                : isCredentialRequestQuestion(activePendingProgress.activeQuestion)
                  ? { submitLabel: "Send reply" }
                  : {}),
          }
        : null,
    [
      activePendingDraftAnswers,
      activePendingIsResponding,
      activePendingProgress,
      activePendingResolvedAnswers,
    ],
  );
  const sendWhileRunning = shouldSendComposerWhileProcessing({
    isProcessing: isInterruptible || phase === "running" || phase === "connecting",
    hasCurrentEditorText: currentEditorHasText,
    hasPendingComposerContent: composerSendState.hasSendableContent,
  });
  const hasCurrentSendableContent = composerSendState.hasSendableContent || currentEditorHasText;
  const canSendEmptyResume =
    isServerThread &&
    ((activeThread?.messages.length ?? 0) > 0 || (activeThread?.latestTurn ?? null) !== null) &&
    !isInterruptible &&
    !showPlanFollowUpPrompt &&
    !hasQueuedSendNow &&
    pendingUserInputs.length === 0;
  const queuedPromotionDisabled =
    isPromotingQueued ||
    isSendBusy ||
    isSendDisabled ||
    isConnecting ||
    noProviderAvailable ||
    projectSelectionRequired ||
    environmentUnavailable !== null;
  const collapsedComposerShowsStop = isInterruptible && !sendWhileRunning;
  const collapsedComposerPrimaryActionDisabled = collapsedComposerShowsStop
    ? isInterrupting
    : isSendBusy ||
      isSendDisabled ||
      isConnecting ||
      noProviderAvailable ||
      projectSelectionRequired ||
      environmentUnavailable !== null ||
      (!hasCurrentSendableContent && !canSendEmptyResume);
  const collapsedComposerPrimaryActionLabel = collapsedComposerShowsStop
    ? isInterrupting
      ? "Stopping generation"
      : "Stop generation"
    : !hasCurrentSendableContent && canSendEmptyResume
      ? "Resume conversation"
      : "Send message";
  const showMobilePendingAnswerActions =
    isMobileViewport &&
    !isComposerCollapsedMobile &&
    !activePendingApproval &&
    pendingPrimaryAction !== null;
  const showComposerCutButton =
    !isComposerApprovalState &&
    pendingUserInputs.length === 0 &&
    hasTransferableComposerContent(prompt, composerImages.length);
  const isEnvironmentUnavailable =
    environmentUnavailable !== null || noProviderAvailable || projectSelectionRequired;
  const unavailableReason: ComposerSendUnavailableReason | null =
    environmentUnavailable !== null
      ? "environment-disconnected"
      : noProviderAvailable
        ? "no-provider"
        : projectSelectionRequired
          ? "project-required"
          : null;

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
  // Footer responsive layout observation
  // ------------------------------------------------------------------
  useLayoutEffect(() => {
    const composerForm = composerFormRef.current;
    if (!composerForm) return;
    const measureComposerFormWidth = () => composerForm.clientWidth;
    const measureFooterLayout = () => {
      const composerFormWidth = measureComposerFormWidth();
      const footerLayoutMode = resolveComposerFooterLayoutMode(composerFormWidth, {
        hasWideActions: composerFooterHasWideActions,
      });
      const primaryActionsCompact = shouldUseCompactComposerPrimaryActions(composerFormWidth, {
        hasWideActions: composerFooterHasWideActions,
      });
      return {
        primaryActionsCompact,
        footerLayoutMode,
      };
    };

    const initialLayout = measureFooterLayout();
    setIsComposerPrimaryActionsCompact(initialLayout.primaryActionsCompact);
    setComposerFooterLayoutMode(initialLayout.footerLayoutMode);
    if (typeof ResizeObserver === "undefined") return;

    const observer = new ResizeObserver(() => {
      const nextLayout = measureFooterLayout();
      setIsComposerPrimaryActionsCompact((previous) =>
        previous === nextLayout.primaryActionsCompact ? previous : nextLayout.primaryActionsCompact,
      );
      setComposerFooterLayoutMode((previous) =>
        previous === nextLayout.footerLayoutMode ? previous : nextLayout.footerLayoutMode,
      );
    });

    observer.observe(composerForm);
    return () => {
      observer.disconnect();
    };
  }, [
    activeThreadId,
    composerFooterActionLayoutKey,
    composerFooterHasWideActions,
    composerFormRef,
  ]);

  // ------------------------------------------------------------------
  // Mobile keyboard dismissal & submit
  // ------------------------------------------------------------------
  const blurFocusedComposerElement = useCallback(() => {
    if (!isMobileViewport) return;
    composerEditorRef.current?.blur();
    const composerForm = composerFormRef.current;
    const activeElement = document.activeElement;
    if (
      composerForm &&
      activeElement instanceof HTMLElement &&
      composerForm.contains(activeElement)
    ) {
      activeElement.blur();
    }
    setIsComposerFocused(false);
  }, [composerEditorRef, composerFormRef, isMobileViewport, setIsComposerFocused]);

  const dismissMobileKeyboardOnSubmit = shouldDismissMobileKeyboardOnSubmit({
    isMobileViewport,
    submitBlocked:
      isSendBusy ||
      isSendDisabled ||
      isConnecting ||
      noProviderAvailable ||
      environmentUnavailable !== null,
    hasSubmitAction: activePendingProgress
      ? activePendingProgress.isLastQuestion && Boolean(activePendingResolvedAnswers)
      : showPlanFollowUpPrompt || hasCurrentSendableContent,
  });

  const dismissMobileKeyboardAfterSend = useCallback(() => {
    if (!dismissMobileKeyboardOnSubmit) return;
    if (composerBlurFrameRef.current !== null) {
      window.cancelAnimationFrame(composerBlurFrameRef.current);
      composerBlurFrameRef.current = null;
    }
    if (mobileKeyboardDismissFrameRef.current !== null) {
      window.cancelAnimationFrame(mobileKeyboardDismissFrameRef.current);
    }

    const virtualKeyboard = (
      navigator as Navigator & {
        virtualKeyboard?: { hide: () => void };
      }
    ).virtualKeyboard;
    try {
      virtualKeyboard?.hide();
    } catch {
      // WebKit has no VirtualKeyboard API; the explicit editor blur remains
      // the portable path and is guarded through the post-submit rerenders.
    }
    blurFocusedComposerElement();
    let remainingFrames = 2;
    const guardAgainstFocusRestoration = () => {
      mobileKeyboardDismissFrameRef.current = null;
      blurFocusedComposerElement();
      remainingFrames -= 1;
      if (remainingFrames > 0) {
        mobileKeyboardDismissFrameRef.current = window.requestAnimationFrame(
          guardAgainstFocusRestoration,
        );
      }
    };
    mobileKeyboardDismissFrameRef.current = window.requestAnimationFrame(
      guardAgainstFocusRestoration,
    );
  }, [blurFocusedComposerElement, composerBlurFrameRef, dismissMobileKeyboardOnSubmit]);

  useEffect(() => {
    return () => {
      if (mobileKeyboardDismissFrameRef.current !== null) {
        window.cancelAnimationFrame(mobileKeyboardDismissFrameRef.current);
      }
    };
  }, []);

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

  // Applies a "Quote" from the transcript context menu. The store names the
  // chat pane that owned the selection so a side-chat quote cannot land in the
  // main composer, and the store clears on read so a remount cannot duplicate it.
  const pendingQuote = useComposerQuoteStore((state) => state.pending);
  const quoteTargetKey = composerQuoteTargetKey(composerDraftTarget);
  useEffect(() => {
    if (pendingQuote === null) return;
    const selection = useComposerQuoteStore.getState().takeQuote({
      targetKey: quoteTargetKey,
      acceptUntargeted: acceptUntargetedQuotes,
    });
    if (selection === null) return;
    const target = resolveTextTarget();
    const current = target.kind === "blocked" ? promptRef.current : target.currentText;
    const { prompt: nextPrompt } = buildQuotedPrompt({ prompt: current, selection });
    if (nextPrompt === current) return;
    const nextExpandedCursor = nextPrompt.length;
    const nextCursor = collapseExpandedComposerCursor(nextPrompt, nextExpandedCursor);
    promptRef.current = nextPrompt;
    if (target.kind === "pending-user-input") {
      onChangeActivePendingUserInputCustomAnswer(
        target.questionId,
        nextPrompt,
        nextCursor,
        nextExpandedCursor,
        false,
      );
      setComposerCursor(nextCursor);
      setComposerTrigger(detectComposerTrigger(nextPrompt, nextExpandedCursor));
      clearComposerHighlightedItem();
    } else {
      setComposerDraftPrompt(composerDraftTarget, nextPrompt);
    }
    // Let the draft render reach the editor before moving the caret, otherwise
    // focus lands on the stale value. The quote always ends with a blank line,
    // so the end of the prompt is exactly where the reply should start.
    if (isComposerCollapsedMobile && target.kind !== "blocked") {
      expandMobileComposerRef.current();
    } else if (target.kind !== "blocked") {
      window.requestAnimationFrame(() => {
        composerEditorRef.current?.focusAtEnd();
      });
    }
  }, [
    acceptUntargetedQuotes,
    clearComposerHighlightedItem,
    composerDraftTarget,
    composerEditorRef,
    expandMobileComposerRef,
    isComposerCollapsedMobile,
    onChangeActivePendingUserInputCustomAnswer,
    pendingQuote,
    promptRef,
    quoteTargetKey,
    resolveTextTarget,
    setComposerCursor,
    setComposerDraftPrompt,
    setComposerTrigger,
  ]);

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
      composerDraftTarget,
      composerCursor,
      composerEditorRef,
      composerTerminalContexts,
      hasPendingImageDropsForDraft,
      insertComposerDraftTerminalContext,
      promptRef,
      composerImagesRef,
      composerTerminalContextsRef,
      composerElementContextsRef,
      composerPreviewAnnotations,
      composerReviewComments,
      isConnecting,
      isComposerApprovalState,
      pendingUserInputs.length,
      projectSelectionRequired,
      applyPromptReplacement,
      isComposerModelPickerOpen,
      readComposerSnapshot,
      selectedModel,
      selectedModelOptionsForDispatch,
      selectedModelSelection,
      noProviderAvailable,
      onChangeActivePendingUserInputCustomAnswer,
      setComposerCursor,
      setComposerTrigger,
      setIsComposerModelPickerOpen,
      setNoSlopDialogState,
      setPrompt,
      syncEditorTextPresence,
      selectedPromptEffort,
      selectedProvider,
      selectedProviderModels,
      scheduleComposerFocus,
    ],
  );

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
