import type { ProviderInstanceId } from "@t3tools/contracts";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { cn } from "~/lib/utils";
import {
  type ComposerTrigger,
  collapseExpandedComposerCursor,
  detectComposerTrigger,
  expandCollapsedComposerCursor,
  replaceTextRange,
} from "../../composer-logic";
import { useComposerDraftStore, useComposerThreadDraft } from "../../composerDraftStore";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { removeInlineTerminalContextPlaceholder } from "../../lib/terminalContext";
import { useRightPanelOwnerRef } from "../../rightPanelOwner";
import { useRightPanelStore } from "../../rightPanelStore";
import { type ComposerPromptEditorHandle } from "../ComposerPromptEditor";
import { toastManager } from "../ui/toast";
import { ComposerValidationMessage } from "./ComposerValidationMessage";
import { NoSlopDialog } from "./NoSlopDialog";
import { ThreadModelPolicyDialog } from "./ThreadModelPolicyDialog";
import { resolveActiveComposerTextTarget } from "./composerInputTarget";
import { dataTransferHasComposerMention } from "./composerMentionDrag";
import {
  renderProviderTraitsMenuContent,
  renderProviderTraitsPicker,
} from "./composerProviderState";
import { useComposerTextPresence } from "./composerTextPresence";
import { installMobileComposerTouchBoundary } from "./mobileComposerInteraction";
import { shouldCollapseMobileComposer } from "./mobileComposerPresentation";
import {
  ComposerCollapsedMobileView,
  ComposerEditorSection,
  ComposerHeaderPanels,
} from "./composer/ComposerBody";
import { ComposerFooter } from "./composer/ComposerFooter";
import {
  type ChatComposerHandle,
  type ChatComposerProps,
  type ComposerSnapshot,
  TEXT_ONLY_REQUEST_NOTICE,
  isInsideComposerFloatingLayer,
  syncTerminalContextsByIds,
  terminalContextIdListsEqual,
} from "./composer/composerTypes";
import { useComposerAttachmentsAndTransfer } from "./composer/useComposerAttachmentsAndTransfer";
import { useComposerCommandMenu } from "./composer/useComposerCommandMenu";
import { useComposerModelAndContext } from "./composer/useComposerModelAndContext";
import { useComposerSubmitAndHandle } from "./composer/useComposerSubmitAndHandle";

export type { ChatComposerHandle, ChatComposerProps };

// --------------------------------------------------------------------------
// Component
// --------------------------------------------------------------------------

export const ChatComposer = memo(function ChatComposer(props: ChatComposerProps) {
  const {
    composerDraftTarget,
    environmentId,
    routeKind,
    routeThreadRef,
    draftId,
    activeThreadId,
    activeThreadEnvironmentId: _activeThreadEnvironmentId,
    activeThread,
    isServerThread,
    isLocalDraftThread: _isLocalDraftThread,
    forceExpandedOnMobile,
    acceptUntargetedQuotes = false,
    projectSelectionRequired,
    canReferenceLocalFiles,
    phase,
    isInterruptible,
    isConnecting,
    isSendBusy,
    sendDisabledReason,
    isPreparingWorktree,
    pushToTalkStatus,
    pushToTalkDisabled,
    pushToTalkDisabledReason,
    isApplyingSettings,
    isInterrupting,
    hasQueuedSendNow,
    isPromotingQueued,
    environmentUnavailable,
    activePendingApproval,
    pendingApprovals,
    pendingUserInputs,
    activePendingProgress,
    activePendingResolvedAnswers,
    activePendingIsResponding,
    activePendingDraftAnswers,
    activePendingQuestionIndex,
    respondingRequestIds,
    respondingUserInputRequestIds,
    onRespondToActivePendingUserInput,
    showPlanFollowUpPrompt,
    activeProposedPlan,
    activePlan,
    sidebarProposedPlan,
    planSidebarLabel,
    planSidebarOpen,
    runtimeMode,
    interactionMode,
    lockedProvider,
    providerStatuses,
    activeProjectDefaultModelSelection,
    activeThreadModelSelection,
    activeThreadActivities,
    resolvedTheme,
    settings,
    keybindings,
    terminalOpen,
    gitCwd,
    promptRef,
    composerRef,
    composerImagesRef,
    composerTerminalContextsRef,
    composerElementContextsRef,
    onSend,
    onPushToTalkToggle,
    activeProviderAccountSwitch,
    onSwitchProviderAccount,
    onApplySettings,
    onPromoteQueued,
    onInterrupt,
    onImplementPlanInNewThread,
    onRespondToApproval,
    onSelectActivePendingUserInputOption,
    onAdvanceActivePendingUserInput,
    askFewerQuestionsAvailable = false,
    onPreviousActivePendingUserInputQuestion,
    onChangeActivePendingUserInputCustomAnswer,
    onProviderModelSelect,
    getModelDisabledReason,
    toggleInteractionMode,
    setInteractionMode,
    handleRuntimeModeChange,
    handleInteractionModeChange,
    togglePlanSidebar,
    scheduleComposerFocus,
    setThreadError,
    onExpandImage,
    persistModelSelectionAsDefault,
  } = props;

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
  const [modelRestrictionsOpen, setModelRestrictionsOpen] = useState(false);

  // ------------------------------------------------------------------
  // Store subscriptions (prompt / images / terminal contexts)
  // ------------------------------------------------------------------
  const composerDraft = useComposerThreadDraft(composerDraftTarget);
  const prompt = composerDraft.prompt;
  const {
    currentEditorHasText,
    currentEditorPromptTooLong,
    setEditorHasText,
    syncEditorTextPresence,
  } = useComposerTextPresence(prompt);
  const composerImages = composerDraft.images;
  const draftKey =
    typeof composerDraftTarget === "string"
      ? `draft:${composerDraftTarget}`
      : `thread:${scopedThreadKey(composerDraftTarget)}`;
  const composerTerminalContexts = composerDraft.terminalContexts;
  const composerElementContexts = composerDraft.elementContexts;
  const composerPreviewAnnotations = composerDraft.previewAnnotations;
  const composerReviewComments = composerDraft.reviewComments;
  const nonPersistedComposerImageIds = composerDraft.nonPersistedImageIds;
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

  const validationMessageId = useId();
  const noProviderMessageId = useId();

  // ------------------------------------------------------------------
  // Composer-local state
  // ------------------------------------------------------------------
  const [composerCursor, setComposerCursor] = useState(() =>
    collapseExpandedComposerCursor(prompt, prompt.length),
  );
  const [composerTrigger, setComposerTrigger] = useState<ComposerTrigger | null>(() =>
    detectComposerTrigger(prompt, prompt.length),
  );
  const [isComposerModelPickerOpen, setIsComposerModelPickerOpen] = useState(false);
  const [noSlopDialogState, setNoSlopDialogState] = useState<{
    readonly open: boolean;
    readonly initialRole: string;
  }>({ open: false, initialRole: "" });
  const [isComposerFocused, setIsComposerFocused] = useState(false);
  const [composerMenuAnchor, setComposerMenuAnchor] = useState<HTMLDivElement | null>(null);
  const isMobileViewport = useMediaQuery("max-sm");
  const isPortraitMobileViewport = useMediaQuery("(max-width: 639px) and (orientation: portrait)");
  // Set by the swipe-down gesture, cleared the moment the composer is opened
  // again. Held here rather than derived, because "put away" is a thing the
  // reader did, not a thing the current focus state can be read back from.
  const [swipeDismissedMobileComposer, setSwipeDismissedMobileComposer] = useState(false);
  const isComposerCollapsedMobile = shouldCollapseMobileComposer({
    isMobileViewport,
    isPortraitViewport: isPortraitMobileViewport,
    routeKind,
    forceExpandedOnMobile,
    isComposerFocused,
    voiceStatus: pushToTalkStatus,
    swipeDismissed: swipeDismissedMobileComposer,
  });

  // ------------------------------------------------------------------
  // Refs
  // ------------------------------------------------------------------
  const composerEditorRef = useRef<ComposerPromptEditorHandle>(null);
  const composerFormRef = useRef<HTMLFormElement>(null);
  const composerSurfaceRef = useRef<HTMLDivElement>(null);
  const composerBlurFrameRef = useRef<number | null>(null);
  const mobileComposerExpandFrameRef = useRef<number | null>(null);
  const mobileComposerExpandReleaseFrameRef = useRef<number | null>(null);
  const mobileComposerExpandInFlightRef = useRef(false);
  const expandMobileComposerRef = useRef<() => void>(() => undefined);

  const isComposerApprovalState = activePendingApproval !== null;
  const hasPendingComposerCard = activePendingApproval !== null || pendingUserInputs.length > 0;

  // ------------------------------------------------------------------
  // Prompt helpers & text replacement
  // ------------------------------------------------------------------
  const setPrompt = useCallback(
    (nextPrompt: string) => {
      setComposerDraftPrompt(composerDraftTarget, nextPrompt);
    },
    [composerDraftTarget, setComposerDraftPrompt],
  );

  const setPromptFromTraits = useCallback(
    (nextPrompt: string) => {
      if (nextPrompt === promptRef.current) {
        scheduleComposerFocus();
        return;
      }
      promptRef.current = nextPrompt;
      setComposerDraftPrompt(composerDraftTarget, nextPrompt);
      const nextCursor = collapseExpandedComposerCursor(nextPrompt, nextPrompt.length);
      setComposerCursor(nextCursor);
      setComposerTrigger(detectComposerTrigger(nextPrompt, nextPrompt.length));
      scheduleComposerFocus();
    },
    [composerDraftTarget, promptRef, scheduleComposerFocus, setComposerDraftPrompt],
  );

  const removeComposerTerminalContextFromDraft = useCallback(
    (contextId: string) => {
      const contextIndex = composerTerminalContexts.findIndex(
        (context) => context.id === contextId,
      );
      if (contextIndex < 0) return;
      const removal = removeInlineTerminalContextPlaceholder(promptRef.current, contextIndex);
      promptRef.current = removal.prompt;
      setPrompt(removal.prompt);
      removeComposerDraftTerminalContext(composerDraftTarget, contextId);
      const nextCursor = collapseExpandedComposerCursor(removal.prompt, removal.cursor);
      setComposerCursor(nextCursor);
      setComposerTrigger(detectComposerTrigger(removal.prompt, removal.cursor));
    },
    [
      composerDraftTarget,
      composerTerminalContexts,
      promptRef,
      removeComposerDraftTerminalContext,
      setPrompt,
    ],
  );

  const onPromptChange = useCallback(
    (
      nextPrompt: string,
      nextCursor: number,
      expandedCursor: number,
      cursorAdjacentToMention: boolean,
      terminalContextIds: string[],
    ) => {
      if (activePendingProgress?.activeQuestion && pendingUserInputs.length > 0) {
        setComposerCursor(nextCursor);
        setComposerTrigger(
          cursorAdjacentToMention ? null : detectComposerTrigger(nextPrompt, expandedCursor),
        );
        onChangeActivePendingUserInputCustomAnswer(
          activePendingProgress.activeQuestion.id,
          nextPrompt,
          nextCursor,
          expandedCursor,
          cursorAdjacentToMention,
        );
        return;
      }
      promptRef.current = nextPrompt;
      setPrompt(nextPrompt);
      if (!terminalContextIdListsEqual(composerTerminalContexts, terminalContextIds)) {
        setComposerDraftTerminalContexts(
          composerDraftTarget,
          syncTerminalContextsByIds(composerTerminalContexts, terminalContextIds),
        );
      }
      setComposerCursor(nextCursor);
      setComposerTrigger(
        cursorAdjacentToMention ? null : detectComposerTrigger(nextPrompt, expandedCursor),
      );
    },
    [
      activePendingProgress?.activeQuestion,
      pendingUserInputs.length,
      onChangeActivePendingUserInputCustomAnswer,
      promptRef,
      setPrompt,
      composerDraftTarget,
      composerTerminalContexts,
      setComposerDraftTerminalContexts,
    ],
  );

  const resolveTextTarget = useCallback(
    () =>
      resolveActiveComposerTextTarget({
        isApprovalState: isComposerApprovalState,
        activePendingQuestionId: activePendingProgress?.activeQuestion?.id ?? null,
        pendingUserInputCount: pendingUserInputs.length,
        pendingCustomAnswer: activePendingProgress?.customAnswer ?? "",
        draftPrompt: promptRef.current,
        editorText: composerEditorRef.current?.readSnapshot().value ?? null,
      }),
    [
      activePendingProgress?.activeQuestion?.id,
      activePendingProgress?.customAnswer,
      isComposerApprovalState,
      pendingUserInputs.length,
      promptRef,
    ],
  );

  const applyPromptReplacement = useCallback(
    (
      rangeStart: number,
      rangeEnd: number,
      replacement: string,
      options?: { expectedText?: string; focusEditorAfterReplace?: boolean },
    ): boolean => {
      const target = resolveTextTarget();
      if (target.kind === "blocked") {
        return false;
      }
      const currentText = target.currentText;
      const safeStart = Math.max(0, Math.min(currentText.length, rangeStart));
      const safeEnd = Math.max(safeStart, Math.min(currentText.length, rangeEnd));
      if (
        options?.expectedText !== undefined &&
        currentText.slice(safeStart, safeEnd) !== options.expectedText
      ) {
        return false;
      }
      const next = replaceTextRange(currentText, rangeStart, rangeEnd, replacement);
      const nextCursor = collapseExpandedComposerCursor(next.text, next.cursor);
      const nextExpandedCursor = expandCollapsedComposerCursor(next.text, nextCursor);
      promptRef.current = next.text;
      if (target.kind === "pending-user-input") {
        onChangeActivePendingUserInputCustomAnswer(
          target.questionId,
          next.text,
          nextCursor,
          nextExpandedCursor,
          false,
        );
      } else {
        setPrompt(next.text);
      }
      setComposerCursor(nextCursor);
      setComposerTrigger(detectComposerTrigger(next.text, nextExpandedCursor));
      if (options?.focusEditorAfterReplace !== false) {
        if (isComposerCollapsedMobile) {
          expandMobileComposerRef.current();
        } else {
          window.requestAnimationFrame(() => {
            composerEditorRef.current?.focusAt(nextCursor);
          });
        }
      }
      return true;
    },
    [
      isComposerCollapsedMobile,
      onChangeActivePendingUserInputCustomAnswer,
      promptRef,
      resolveTextTarget,
      setPrompt,
    ],
  );

  const readComposerSnapshot = useCallback((): ComposerSnapshot => {
    const editorSnapshot = composerEditorRef.current?.readSnapshot();
    if (editorSnapshot) {
      return editorSnapshot;
    }
    const fallbackValue =
      !isComposerApprovalState && pendingUserInputs.length > 0 && activePendingProgress
        ? activePendingProgress.customAnswer
        : promptRef.current;
    return {
      value: fallbackValue,
      cursor: composerCursor,
      expandedCursor: expandCollapsedComposerCursor(fallbackValue, composerCursor),
      terminalContextIds: composerTerminalContexts.map((context) => context.id),
    };
  }, [
    activePendingProgress,
    composerCursor,
    composerTerminalContexts,
    isComposerApprovalState,
    pendingUserInputs.length,
    promptRef,
  ]);

  const insertComposerEmoji = useCallback(
    (emoji: string) => {
      const snapshot = readComposerSnapshot();
      applyPromptReplacement(snapshot.expandedCursor, snapshot.expandedCursor, emoji, {
        focusEditorAfterReplace: false,
      });
    },
    [applyPromptReplacement, readComposerSnapshot],
  );

  const insertComposerTextAtEnd = (
    text: string,
    options?: { ensureLeadingBoundary?: boolean },
  ): boolean => {
    if (text.length === 0 || isConnecting || projectSelectionRequired) {
      return false;
    }
    const target = resolveTextTarget();
    if (target.kind === "blocked") {
      return false;
    }
    const currentText = target.currentText;
    const needsLeadingSpace =
      (options?.ensureLeadingBoundary ?? false) &&
      currentText.length > 0 &&
      !/\s$/.test(currentText);
    return applyPromptReplacement(
      currentText.length,
      currentText.length,
      needsLeadingSpace ? ` ${text}` : text,
    );
  };

  // ------------------------------------------------------------------
  // Attachments, stash recovery, clipboard transfer, & drag/drop
  // ------------------------------------------------------------------
  const {
    currentImageDrops,
    hasPendingImageDrops,
    hasPendingImageDropsForDraft,
    isDragOverComposer,
    isCuttingComposerContents,
    stashQueue,
    restoreStashEntry,
    deleteStashEntry,
    addComposerFiles,
    removePendingImageDrop,
    removeComposerImage,
    cutComposerContents,
    onComposerPaste,
    onComposerDragEnter,
    onComposerDragOver,
    onComposerDragLeave,
    onComposerDrop,
    composerMentionDragHandlers,
    onComposerMentionDragLeaveCapture,
    resetDragState,
  } = useComposerAttachmentsAndTransfer({
    composerDraftTarget,
    draftKey,
    activeThreadId,
    composerImages,
    composerImagesRef,
    promptRef,
    composerEditorRef,
    expandMobileComposerRef,
    isComposerCollapsedMobile,
    hasPendingComposerCard,
    canReferenceLocalFiles,
    setComposerDraftPrompt,
    addComposerDraftImage,
    addComposerDraftImages,
    removeComposerDraftImage,
    clearComposerDraftPersistedAttachments,
    clearComposerDraftPromptAndImages,
    syncComposerDraftPersistedAttachments,
    getComposerDraft,
    setComposerCursor,
    setComposerTrigger,
    syncEditorTextPresence,
    resolveTextTarget,
    applyPromptReplacement,
    insertComposerTextAtEnd,
    scheduleComposerFocus,
    setThreadError,
  });

  // ------------------------------------------------------------------
  // Model state & context window
  // ------------------------------------------------------------------
  const {
    modelPolicy,
    providerInstanceEntries,
    lockedContinuationGroupKey,
    selectedInstanceId,
    selectedProviderEntry,
    noProviderAvailable,
    canOpenProviderModelPicker,
    selectedProvider,
    composerModelOptions,
    selectedModel,
    selectedProviderStatus,
    selectedProviderModels,
    composerProviderState,
    selectedPromptEffort,
    selectedModelOptionsForDispatch,
    composerProviderControls,
    selectedModelSelection,
    selectedModelBlockedReason,
    effectiveSendDisabledReason,
    isSendDisabled,
    settingsUpdateLabel,
    revertSettingsToThread,
    modelOptionsByInstance,
    selectedModelForPickerWithCustomFallback,
    activeContextWindow,
    activeThreadProviderDisplayName,
    idleCompactionTokens,
    idleCompactionKept,
    setIdleCompactionKept,
    activeThreadSupportsConfigurableAutoCompaction,
    onAutoCompactionThresholdChange,
  } = useComposerModelAndContext({
    composerDraftTarget,
    composerDraft,
    prompt,
    environmentId,
    activeThreadId,
    activeThread,
    isServerThread,
    lockedProvider,
    providerStatuses,
    activeProjectDefaultModelSelection,
    activeThreadModelSelection,
    activeThreadActivities,
    settings,
    runtimeMode,
    interactionMode,
    hasPendingImageDrops,
    pendingUserInputsCount: pendingUserInputs.length,
    currentEditorPromptTooLong,
    sendDisabledReason,
    setComposerDraftModelSelection,
    setComposerDraftRuntimeMode,
    setComposerDraftInteractionMode,
    scheduleComposerFocus,
  });

  const handleOpenModelPicker = useCallback(() => {
    setIsComposerModelPickerOpen(true);
  }, []);

  const handleOpenNoSlopDialog = useCallback((initialRole: string) => {
    setNoSlopDialogState({ open: true, initialRole });
  }, []);

  const handleOpenModelRestrictions = useCallback(() => {
    setModelRestrictionsOpen(true);
  }, []);

  // ------------------------------------------------------------------
  // Command / mention / slash / skill menu
  // ------------------------------------------------------------------
  const {
    composerTriggerKind,
    composerMenuItems,
    composerMenuOpen,
    activeComposerMenuItem,
    isComposerMenuLoading,
    composerMenuEmptyState,
    composerMenuOpenRef,
    composerMenuItemsRef,
    activeComposerMenuItemRef,
    clearComposerHighlightedItem,
    resolveActiveComposerTrigger,
    onSelectComposerItem,
    onComposerMenuItemHighlighted,
    nudgeComposerMenuHighlight,
  } = useComposerCommandMenu({
    composerTrigger,
    environmentId,
    gitCwd,
    isServerThread,
    activeThreadId: activeThread?.id ?? null,
    routeThreadRef,
    rightPanelThreadRef,
    selectedProvider,
    selectedProviderStatus,
    readComposerSnapshot,
    applyPromptReplacement,
    handleInteractionModeChange,
    onOpenModelPicker: handleOpenModelPicker,
    onOpenNoSlopDialog: handleOpenNoSlopDialog,
  });

  // ------------------------------------------------------------------
  // Submit, keyboard, sync effects, & imperative handle
  // ------------------------------------------------------------------
  const {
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
  } = useComposerSubmitAndHandle({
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
    followUpSuggestionsEnabled: settings.followUpSuggestionsEnabled,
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
  });

  const composerAriaDescribedBy =
    [
      isSendDisabled ? validationMessageId : null,
      showNoProviderInlineNotice ? noProviderMessageId : null,
    ]
      .filter((value): value is string => value !== null)
      .join(" ") || undefined;

  const providerTraitsMenuContent = renderProviderTraitsMenuContent({
    provider: selectedProvider,
    instanceId: selectedInstanceId,
    ...(routeKind === "server" ? { threadRef: routeThreadRef } : {}),
    ...(routeKind === "draft" && draftId ? { draftId } : {}),
    model: selectedModel,
    models: selectedProviderModels,
    modelOptions: composerModelOptions?.[selectedInstanceId],
    persistSticky: persistModelSelectionAsDefault,
    prompt,
    onPromptChange: setPromptFromTraits,
  });
  const providerTraitsPicker = renderProviderTraitsPicker({
    provider: selectedProvider,
    instanceId: selectedInstanceId,
    ...(routeKind === "server" ? { threadRef: routeThreadRef } : {}),
    ...(routeKind === "draft" && draftId ? { draftId } : {}),
    model: selectedModel,
    models: selectedProviderModels,
    modelOptions: composerModelOptions?.[selectedInstanceId],
    persistSticky: persistModelSelectionAsDefault,
    iconOnly: composerFooterLayoutMode === "icons",
    prompt,
    onPromptChange: setPromptFromTraits,
  });

  // ------------------------------------------------------------------
  // Mobile swipe-down & focus/expand lifecycle
  // ------------------------------------------------------------------

  /**
   * Swipe down on an unfocused composer to put it away.
   *
   * Read through a ref so the listeners are installed once per viewport rather
   * than re-bound every time the voice status or focus changes - re-installing
   * mid-gesture would drop the touch that is in progress.
   */
  const swipeDownDismissRef = useRef<() => void>(() => undefined);
  useLayoutEffect(() => {
    swipeDownDismissRef.current = () => {
      // Not while the microphone is live: blurring during capture unmounts the
      // recorder controls, which is the one thing the collapse rules already go
      // out of their way to avoid.
      const activeElement = document.activeElement;
      if (
        pushToTalkStatus !== null ||
        (activeElement instanceof Element &&
          (composerSurfaceRef.current?.contains(activeElement) ||
            isInsideComposerFloatingLayer(activeElement)))
      ) {
        return;
      }
      // The expand animation can defer the blur state update by two frames.
      // A gesture confirmed unfocused by the boundary and live DOM owns collapse.
      setIsComposerFocused(false);
      setSwipeDismissedMobileComposer(true);
    };
  }, [pushToTalkStatus]);

  useEffect(() => {
    if (!isMobileViewport) return;
    const composerForm = composerFormRef.current;
    if (!composerForm) return;
    return installMobileComposerTouchBoundary(composerForm, {
      onSwipeDownDismiss: () => {
        swipeDownDismissRef.current();
      },
    });
  }, [isMobileViewport]);

  const expandMobileComposer = useCallback(() => {
    if (composerBlurFrameRef.current !== null) {
      window.cancelAnimationFrame(composerBlurFrameRef.current);
      composerBlurFrameRef.current = null;
    }
    if (mobileComposerExpandFrameRef.current !== null) {
      window.cancelAnimationFrame(mobileComposerExpandFrameRef.current);
    }
    if (mobileComposerExpandReleaseFrameRef.current !== null) {
      window.cancelAnimationFrame(mobileComposerExpandReleaseFrameRef.current);
    }
    mobileComposerExpandInFlightRef.current = true;
    setSwipeDismissedMobileComposer(false);
    setIsComposerFocused(true);
    mobileComposerExpandFrameRef.current = window.requestAnimationFrame(() => {
      mobileComposerExpandFrameRef.current = null;
      composerEditorRef.current?.focusAtEnd();
      mobileComposerExpandReleaseFrameRef.current = window.requestAnimationFrame(() => {
        mobileComposerExpandReleaseFrameRef.current = null;
        mobileComposerExpandInFlightRef.current = false;
      });
    });
  }, []);
  useLayoutEffect(() => {
    expandMobileComposerRef.current = expandMobileComposer;
  }, [expandMobileComposer]);

  const scheduleComposerCollapseCheck = useCallback(() => {
    if (!isMobileViewport) {
      return;
    }
    if (composerBlurFrameRef.current !== null) {
      window.cancelAnimationFrame(composerBlurFrameRef.current);
    }
    const reconcileFocus = () => {
      composerBlurFrameRef.current = null;
      if (mobileComposerExpandInFlightRef.current) {
        // Expansion protects its own scheduled focus, but must not discard a
        // real blur that arrives before the release frame finishes.
        composerBlurFrameRef.current = window.requestAnimationFrame(reconcileFocus);
        return;
      }
      const composerSurface = composerSurfaceRef.current;
      const activeElement = document.activeElement;
      if (activeElement instanceof Element && isInsideComposerFloatingLayer(activeElement)) {
        return;
      }
      if (
        composerSurface &&
        activeElement instanceof Node &&
        composerSurface.contains(activeElement)
      ) {
        return;
      }
      setIsComposerFocused(false);
    };
    composerBlurFrameRef.current = window.requestAnimationFrame(reconcileFocus);
  }, [isMobileViewport]);

  useEffect(() => {
    return () => {
      if (composerBlurFrameRef.current !== null) {
        window.cancelAnimationFrame(composerBlurFrameRef.current);
      }
      if (mobileComposerExpandFrameRef.current !== null) {
        window.cancelAnimationFrame(mobileComposerExpandFrameRef.current);
      }
      if (mobileComposerExpandReleaseFrameRef.current !== null) {
        window.cancelAnimationFrame(mobileComposerExpandReleaseFrameRef.current);
      }
    };
  }, []);

  // ------------------------------------------------------------------
  // Action callbacks
  // ------------------------------------------------------------------
  const handleInterruptPrimaryAction = useCallback(() => {
    void onInterrupt();
  }, [onInterrupt]);
  const handleImplementPlanInNewThreadPrimaryAction = useCallback(() => {
    void onImplementPlanInNewThread();
  }, [onImplementPlanInNewThread]);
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
  const handleGetModelDisabledReason = useCallback(
    (instanceId: ProviderInstanceId, model: string) =>
      modelPolicy.disabledReason(instanceId, model) ??
      getModelDisabledReason?.(instanceId, model) ??
      null,
    [getModelDisabledReason, modelPolicy],
  );
  const handleApplySettingsAction = useCallback(() => {
    if (settingsUpdateLabel) onApplySettings(settingsUpdateLabel);
  }, [onApplySettings, settingsUpdateLabel]);

  // ------------------------------------------------------------------
  // Render
  // ------------------------------------------------------------------
  return (
    <form
      ref={composerFormRef}
      onSubmit={submitComposer}
      className="chat-composer-measure min-w-0 overscroll-none"
      data-chat-composer-form="true"
    >
      <ComposerValidationMessage
        id={validationMessageId}
        reason={
          selectedModelBlockedReason
            ? "This model is blocked. Choose an allowed model or change Model restrictions."
            : effectiveSendDisabledReason
        }
        promptTooLong={currentEditorPromptTooLong && !selectedModelBlockedReason}
      />
      {activeThreadId && (
        <ThreadModelPolicyDialog
          key={activeThreadId}
          environmentId={environmentId}
          threadId={activeThreadId}
          open={modelRestrictionsOpen}
          onOpenChange={setModelRestrictionsOpen}
        />
      )}
      <NoSlopDialog
        open={noSlopDialogState.open}
        initialRole={noSlopDialogState.initialRole}
        sendBlockedReason={
          selectedModelBlockedReason
            ? "This model is blocked. Choose an allowed model or change Model restrictions."
            : environmentUnavailable
              ? `${environmentUnavailable.label} is unavailable right now.`
              : noProviderAvailable
                ? "No model is available for this conversation right now."
                : projectSelectionRequired
                  ? "Select a project before starting an audit."
                  : effectiveSendDisabledReason
        }
        onOpenChange={(open) => setNoSlopDialogState((current) => ({ ...current, open }))}
        onSubmit={(promptText) => {
          onSend(undefined, undefined, { promptOverride: promptText });
        }}
      />
      <div
        className={cn(
          "group rounded-[22px] p-px transition-colors duration-200",
          composerProviderState.composerFrameClassName,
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
            hasPendingComposerCard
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
          className={cn(
            "rounded-[21px] transition-[background-color,box-shadow] duration-200 focus-within:ring-2 focus-within:ring-ring",
            isDragOverComposer ? "bg-accent/45 ring-1 ring-primary/70" : null,
            projectSelectionRequired ? "opacity-75" : null,
            composerProviderState.composerSurfaceClassName,
          )}
          onFocusCapture={(event) => {
            const activeElement = event.target;
            if (
              isComposerCollapsedMobile &&
              activeElement instanceof HTMLElement &&
              activeElement.closest('[data-chat-composer-collapsed-controls="true"]')
            ) {
              return;
            }
            if (composerBlurFrameRef.current !== null) {
              window.cancelAnimationFrame(composerBlurFrameRef.current);
              composerBlurFrameRef.current = null;
            }
            setSwipeDismissedMobileComposer(false);
            setIsComposerFocused(true);
          }}
          onBlurCapture={() => {
            scheduleComposerCollapseCheck();
          }}
        >
          <ComposerHeaderPanels
            hasPendingComposerCard={hasPendingComposerCard}
            isComposerCollapsedMobile={isComposerCollapsedMobile}
            activePendingApproval={activePendingApproval}
            pendingApprovals={pendingApprovals}
            pendingUserInputs={pendingUserInputs}
            respondingUserInputRequestIds={respondingUserInputRequestIds}
            activePendingDraftAnswers={activePendingDraftAnswers}
            activePendingQuestionIndex={activePendingQuestionIndex}
            onSelectActivePendingUserInputOption={onSelectActivePendingUserInputOption}
            onAdvanceActivePendingUserInput={onAdvanceActivePendingUserInput}
            askFewerQuestionsAvailable={askFewerQuestionsAvailable}
            environmentId={environmentId}
            onRespondToActivePendingUserInput={onRespondToActivePendingUserInput}
            showMobilePendingAnswerActions={showMobilePendingAnswerActions}
            routeKind={routeKind}
            routeThreadRef={routeThreadRef}
            showPlanFollowUpPrompt={showPlanFollowUpPrompt}
            activeProposedPlan={activeProposedPlan}
            planSidebarOpen={planSidebarOpen}
            togglePlanSidebar={togglePlanSidebar}
          />

          <ComposerCollapsedMobileView
            isComposerCollapsedMobile={isComposerCollapsedMobile}
            showCollapsedMobilePromptRow={showCollapsedMobilePromptRow}
            activePendingApproval={activePendingApproval}
            pendingApprovals={pendingApprovals}
            respondingRequestIds={respondingRequestIds}
            onRespondToApproval={onRespondToApproval}
            pendingUserInputs={pendingUserInputs}
            respondingUserInputRequestIds={respondingUserInputRequestIds}
            activePendingDraftAnswers={activePendingDraftAnswers}
            activePendingQuestionIndex={activePendingQuestionIndex}
            onSelectActivePendingUserInputOption={onSelectActivePendingUserInputOption}
            onAdvanceActivePendingUserInput={onAdvanceActivePendingUserInput}
            askFewerQuestionsAvailable={askFewerQuestionsAvailable}
            environmentId={environmentId}
            onRespondToActivePendingUserInput={onRespondToActivePendingUserInput}
            routeKind={routeKind}
            routeThreadRef={routeThreadRef}
            activePendingProgress={activePendingProgress}
            expandMobileComposer={expandMobileComposer}
            pendingPrimaryAction={pendingPrimaryAction}
            isSendBusy={isSendBusy}
            effectiveSendDisabledReason={effectiveSendDisabledReason}
            isConnecting={isConnecting}
            isEnvironmentUnavailable={isEnvironmentUnavailable}
            unavailableReason={unavailableReason}
            pushToTalkStatus={pushToTalkStatus}
            onPreviousActivePendingUserInputQuestion={onPreviousActivePendingUserInputQuestion}
            handleInterruptPrimaryAction={handleInterruptPrimaryAction}
            handleImplementPlanInNewThreadPrimaryAction={
              handleImplementPlanInNewThreadPrimaryAction
            }
            prompt={prompt}
            noProviderAvailable={noProviderAvailable}
            canOpenProviderModelPicker={canOpenProviderModelPicker}
            collapsedComposerShowsStop={collapsedComposerShowsStop}
            collapsedComposerPrimaryActionDisabled={collapsedComposerPrimaryActionDisabled}
            collapsedComposerPrimaryActionLabel={collapsedComposerPrimaryActionLabel}
            isInterrupting={isInterrupting}
            hasCurrentSendableContent={hasCurrentSendableContent}
            canSendEmptyResume={canSendEmptyResume}
            submitComposer={submitComposer}
          />

          <ComposerEditorSection
            onMenuAnchorRef={setComposerMenuAnchor}
            composerMenuAnchor={composerMenuAnchor}
            hasPendingComposerCard={hasPendingComposerCard}
            hasComposerHeader={hasComposerHeader}
            isComposerCollapsedMobile={isComposerCollapsedMobile}
            isComposerApprovalState={isComposerApprovalState}
            projectSelectionRequired={projectSelectionRequired}
            pendingUserInputsCount={pendingUserInputs.length}
            stashQueue={stashQueue}
            onRestoreStashEntry={restoreStashEntry}
            onDeleteStashEntry={deleteStashEntry}
            composerMenuOpen={composerMenuOpen}
            environmentId={environmentId}
            composerMenuItems={composerMenuItems}
            resolvedTheme={resolvedTheme}
            isComposerMenuLoading={isComposerMenuLoading}
            composerTriggerKind={composerTriggerKind}
            composerTrigger={composerTrigger}
            composerMenuEmptyState={composerMenuEmptyState}
            activeComposerMenuItem={activeComposerMenuItem}
            onComposerMenuItemHighlighted={onComposerMenuItemHighlighted}
            onSelectComposerItem={onSelectComposerItem}
            composerPreviewAnnotations={composerPreviewAnnotations}
            composerReviewComments={composerReviewComments}
            composerElementContexts={composerElementContexts}
            composerImages={composerImages}
            currentImageDrops={currentImageDrops}
            nonPersistedComposerImageIdSet={nonPersistedComposerImageIdSet}
            gitCwd={gitCwd}
            openElementSourceFile={openElementSourceFile}
            onRemovePreviewAnnotation={handleRemovePreviewAnnotation}
            onRemoveReviewComment={handleRemoveReviewComment}
            onRemoveElementContext={handleRemoveElementContext}
            onRemoveImage={removeComposerImage}
            onRemovePendingImageDrop={removePendingImageDrop}
            onExpandImage={onExpandImage}
            followUpPreview={followUpPreview}
            onAcceptFollowUpSuggestion={acceptFollowUpSuggestion}
            showNoProviderInlineNotice={showNoProviderInlineNotice}
            noProviderMessageId={noProviderMessageId}
            canOpenProviderModelPicker={canOpenProviderModelPicker}
            onOpenModelPicker={handleOpenModelPicker}
            onManageProviderAccounts={props.onManageProviderAccounts}
            composerEditorRef={composerEditorRef}
            composerAriaDescribedBy={composerAriaDescribedBy}
            currentEditorPromptTooLong={currentEditorPromptTooLong}
            activePendingApproval={activePendingApproval}
            activePendingProgress={activePendingProgress}
            prompt={prompt}
            composerCursor={composerCursor}
            composerTerminalContexts={composerTerminalContexts}
            selectedProviderStatus={selectedProviderStatus}
            showComposerCutButton={showComposerCutButton}
            onRemoveTerminalContext={removeComposerTerminalContextFromDraft}
            onPromptChange={onPromptChange}
            onTextPresenceChange={setEditorHasText}
            onComposerCommandKey={onComposerCommandKey}
            onComposerPaste={onComposerPaste}
            showPlanFollowUpPrompt={showPlanFollowUpPrompt}
            activeProposedPlan={activeProposedPlan}
            interactionMode={interactionMode}
            noProviderAvailable={noProviderAvailable}
            isConnecting={isConnecting}
            currentEditorHasText={currentEditorHasText}
            onInsertComposerEmoji={insertComposerEmoji}
            isCuttingComposerContents={isCuttingComposerContents}
            onCutComposerContents={() => void cutComposerContents()}
            showMobilePendingAnswerActions={showMobilePendingAnswerActions}
            pendingPrimaryAction={pendingPrimaryAction}
            isSendBusy={isSendBusy}
            effectiveSendDisabledReason={effectiveSendDisabledReason}
            isEnvironmentUnavailable={isEnvironmentUnavailable}
            unavailableReason={unavailableReason}
            pushToTalkStatus={pushToTalkStatus}
            onPreviousActivePendingUserInputQuestion={onPreviousActivePendingUserInputQuestion}
            handleInterruptPrimaryAction={handleInterruptPrimaryAction}
            handleImplementPlanInNewThreadPrimaryAction={
              handleImplementPlanInNewThreadPrimaryAction
            }
          />

          <ComposerFooter
            isComposerCollapsedMobile={isComposerCollapsedMobile}
            activePendingApproval={activePendingApproval}
            respondingRequestIds={respondingRequestIds}
            onRespondToApproval={onRespondToApproval}
            composerFooterLayoutMode={composerFooterLayoutMode}
            hasPendingComposerCard={hasPendingComposerCard}
            pendingUserInputsCount={pendingUserInputs.length}
            showMobilePendingAnswerActions={showMobilePendingAnswerActions}
            canOpenProviderModelPicker={canOpenProviderModelPicker}
            activeThreadProviderDisplayName={activeThreadProviderDisplayName}
            onManageProviderAccounts={props.onManageProviderAccounts}
            selectedInstanceId={selectedInstanceId}
            selectedModelForPickerWithCustomFallback={selectedModelForPickerWithCustomFallback}
            lockedProvider={lockedProvider}
            lockedContinuationGroupKey={lockedContinuationGroupKey}
            providerInstanceEntries={providerInstanceEntries}
            keybindings={keybindings}
            modelOptionsByInstance={modelOptionsByInstance}
            terminalOpen={terminalOpen}
            isComposerModelPickerOpen={isComposerModelPickerOpen}
            noProviderAvailable={noProviderAvailable}
            selectedProviderEntry={selectedProviderEntry}
            modelPickerIconClassName={composerProviderState.modelPickerIconClassName}
            onModelPickerOpenChange={setIsComposerModelPickerOpen}
            getModelDisabledReason={handleGetModelDisabledReason}
            isServerThread={isServerThread}
            activeThreadId={activeThreadId}
            onOpenModelRestrictions={handleOpenModelRestrictions}
            onProviderModelSelect={onProviderModelSelect}
            onSwitchProviderAccount={onSwitchProviderAccount}
            showPlanSidebarToggle={showPlanSidebarToggle}
            interactionMode={interactionMode}
            planSidebarLabel={planSidebarLabel}
            planSidebarOpen={planSidebarOpen}
            runtimeMode={runtimeMode}
            showInteractionModeToggle={composerProviderControls.showInteractionModeToggle}
            providerTraitsMenuContent={providerTraitsMenuContent}
            providerTraitsPicker={providerTraitsPicker}
            setInteractionMode={setInteractionMode}
            togglePlanSidebar={togglePlanSidebar}
            handleRuntimeModeChange={handleRuntimeModeChange}
            activeContextWindow={activeContextWindow}
            activeThreadSupportsConfigurableAutoCompaction={
              activeThreadSupportsConfigurableAutoCompaction
            }
            autoCompactionThresholdPercentage={settings.autoCompactionThresholdPercentage}
            onAutoCompactionThresholdChange={onAutoCompactionThresholdChange}
            isInterruptible={isInterruptible}
            isComposerPrimaryActionsCompact={isComposerPrimaryActionsCompact}
            idleCompactionTokens={idleCompactionTokens}
            idleCompactionKept={idleCompactionKept}
            isMobileViewport={isMobileViewport}
            isSendBusy={isSendBusy}
            isConnecting={isConnecting}
            setIdleCompactionKept={setIdleCompactionKept}
            providerStatuses={providerStatuses}
            activeProviderAccountSwitch={activeProviderAccountSwitch}
            pendingPrimaryAction={pendingPrimaryAction}
            sendWhileRunning={sendWhileRunning}
            showPlanFollowUpPrompt={showPlanFollowUpPrompt}
            currentEditorHasText={currentEditorHasText}
            effectiveSendDisabledReason={effectiveSendDisabledReason}
            isEnvironmentUnavailable={isEnvironmentUnavailable}
            unavailableReason={unavailableReason}
            isPreparingWorktree={isPreparingWorktree}
            hasCurrentSendableContent={hasCurrentSendableContent}
            canSendEmptyResume={canSendEmptyResume}
            pushToTalkStatus={pushToTalkStatus}
            pushToTalkDisabled={pushToTalkDisabled}
            pushToTalkDisabledReason={pushToTalkDisabledReason}
            pushToTalkAutoSend={settings.autoSendVoiceTranscription}
            settingsUpdateLabel={settingsUpdateLabel}
            isApplyingSettings={isApplyingSettings}
            isInterrupting={isInterrupting}
            hasQueuedSendNow={hasQueuedSendNow}
            isPromotingQueued={isPromotingQueued}
            onPushToTalkToggle={onPushToTalkToggle}
            onEmptyResumeClick={handleEmptyResumeClick}
            onApplySettings={handleApplySettingsAction}
            onRevertSettings={revertSettingsToThread}
            onPromoteQueued={onPromoteQueued}
            selectedModel={selectedModel}
            onSignInProviderAccount={props.onSignInProviderAccount}
            onAddProviderAccount={props.onAddProviderAccount}
            onRemoveProviderAccount={props.onRemoveProviderAccount}
            onShowProviderAccountSwitch={props.onShowProviderAccountSwitch}
            environmentId={environmentId}
            onPreviousActivePendingUserInputQuestion={onPreviousActivePendingUserInputQuestion}
            handleInterruptPrimaryAction={handleInterruptPrimaryAction}
            handleImplementPlanInNewThreadPrimaryAction={
              handleImplementPlanInNewThreadPrimaryAction
            }
          />
        </div>
      </div>
    </form>
  );
});
