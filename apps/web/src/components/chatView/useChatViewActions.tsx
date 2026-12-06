import { IMAGE_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/userMessagePresentation";
import { composerDraftMatchesSend } from "../chat/pendingSends";
import { flattenComposerReferenceLinks } from "@t3tools/shared/composerReferences";
import { appendImageFeedback } from "@t3tools/client-runtime/state/image-markup";
import type { ImageMarkupAction } from "../chat/ChatImageMarkup";
import { canResumeFailedThreadSession } from "@t3tools/client-runtime/state/thread-activity";
import { backgroundHeldMessageId } from "@t3tools/shared/heldMessages";
import { formatEditedMessagePrompt, makeEditedMessageId } from "@t3tools/shared/messageEdit";
import { truncateReplyQuote, useComposerQuoteStore } from "../../composerQuote";
import {
  CommandId,
  DEFAULT_MODEL,
  type EnvironmentId,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  MessageId,
  type ModelSelection,
  ProviderInstanceId,
  type ServerProvider,
  type ScopedThreadRef,
  ThreadId,
  type TurnId,
  type OrchestrationMessageInputOrigin,
} from "@t3tools/contracts";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { createModelSelection } from "@t3tools/shared/model";
import { projectScriptCwd } from "@t3tools/shared/projectScripts";
import { truncate } from "@t3tools/shared/String";
import { RESUME_PROMPT } from "@t3tools/shared/resumePrompt";
import { buildSettingsUpdatePrompt } from "@t3tools/shared/settingsPrompt";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { readLocalApi } from "../../localApi";
import { useDiffPanelStore } from "../../diffPanelStore";
import { parseStandaloneComposerSlashCommand } from "../../composer-logic";
import { projectActionRequestMessage, parseActionSlashCommand } from "../../projectActionRequest";
import {
  parseSideChatSlashCommand,
  sideChatRequestMessage,
} from "@t3tools/shared/sollaFeatureMentions";
import { noSlopRequestMessage, parseNoSlopSlashCommand } from "@t3tools/shared/noSlop";
import { takePendingTranscriptionToast } from "../../voiceTranscriptionHandoff";
import { dismissVoiceTranscriptionResult } from "../../backgroundTasks";
import { isGitInitRequestReady, useGitInitRequestStore } from "../../gitInitRequest";
import { describeSendOverRunningTasks } from "../../providerTasks";
import { isCommandPaletteOpen } from "../../commandPaletteBus";
import { buildTemporaryWorktreeBranchName } from "@t3tools/shared/git";
import { useRightPanelStore } from "../../rightPanelStore";
import { shouldHoldComposerSend } from "../chat/composerSendQueue";
import { confirmInApp } from "../ui/appConfirm";
import { ClaudeAccountsPanel } from "../chat/ProviderAccountSwitcher";
import { resolveShortcutCommand } from "../../keybindings";
import { randomHex, randomUUID } from "~/lib/utils";

import { stackedThreadToast, toastManager } from "../ui/toast";
import { prependWaitingOnYouReply } from "@t3tools/shared/agentAttentionFollowUp";
import { resolveBlockedSend } from "../ChatView.logic";
import { useChatParkedAndBranchBanners } from "../chat/useChatParkedAndBranchBanners";
import {
  useChatPausedThreadCard,
  useChatUsageLockedBulkResume,
} from "../chat/useChatPausedThreadRecovery";
import { useChatPlanActions } from "../chat/useChatPlanActions";
import { useChatShipIt } from "../chat/useChatShipIt";
import { detachWaitingOnYou, getWaitingOnYouAttachment } from "../agents/waitingOnYouAttachment";
import { projectScriptIdFromCommand } from "~/projectScripts";
import { newCommandId, newMessageId } from "~/lib/utils";
import { nextClaudeAccountInstance } from "../../providerInstances";
import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import {
  resolveAppModelSelectionForInstance,
  selectAppModelWithHighEffort,
} from "../../modelSelection";
import { getTerminalFocusOwner } from "../../lib/terminalFocus";
import { resolveNewDraftStartFromOrigin } from "../../lib/chatThreadActions";
import {
  type ComposerImageAttachment,
  type DraftThreadEnvMode,
  useComposerDraftStore,
  type DraftId,
} from "../../composerDraftStore";
import {
  appendTerminalContextsToPrompt,
  formatTerminalContextLabel,
  stripInlineTerminalContextPlaceholders,
} from "../../lib/terminalContext";
import { appendElementContextsToPrompt, formatElementContextLabel } from "../../lib/elementContext";
import { appendPreviewAnnotationPrompt } from "../../lib/previewAnnotation";
import {
  appendReviewCommentsToPrompt,
  type ReviewCommentContext,
} from "../../reviewCommentContext";
import { appendInterruptedTasksNotice } from "../../lib/interruptedTasksNotice";
import { formatOutgoingPrompt } from "../chat/chatViewHelpers";
import { type ExpandedImagePreview } from "../chat/ExpandedImagePreview";
import { runMobileComposerTransition } from "../chat/draftHeroTransition";
import {
  buildExpiredTerminalContextToastCopy,
  buildThreadTurnInterruptInput,
  deriveComposerSendState,
  nextQueuedMessageToPromote,
  queuedMessageAutoPromoteDelayMs,
  runQueuedMessagePromotion,
  runResumeIncompleteTurn,
  cloneComposerImageForRetry,
  revokeBlobPreviewUrl,
} from "../ChatView.logic";
import { prepareComposerAttachmentsForSend } from "../../voiceNote";
import { runCompactAndContinue } from "../../lib/lowContextWarning";
import { pasteTextToFocusComposer, shouldTypeToFocusComposer } from "../chat/typeToFocus";
import { type ChatViewContentProps } from "./chatViewTypes";
import type { ChatViewThreadState } from "./useChatViewThreadState";
import type { ChatViewTimelineState } from "./useChatViewTimelineState";
import type { ChatViewRightPanel } from "./useChatViewRightPanel";

export function useChatViewActions(
  props: ChatViewContentProps,
  threadState: ChatViewThreadState,
  timelineState: ChatViewTimelineState,
  rightPanel: ChatViewRightPanel,
) {
  const {
    environmentId,
    routeKind,
    onDiffPanelOpen,
    embeddedSideChat,
    agentSurfaces,
    chatTransitionPhase,
    onChatTransitionSettle,
    chatViewRootRef,
    routeServerThreadDetail,
    routeServerThreadStatus,
    threadSyncPhase,
    threadCatchingUp,
    routeThreadKey,
    newClaudeAccountLoginRef,
    refreshThreadPlanCommand,
    createThread,
    deleteThread,
    updateThreadMetadata,
    startThreadTurn,
    interruptThreadTurn,
    promoteQueuedThreadTurns,
    queuedMessagePromotionPhasesRef,
    setQueuedMessagePromotionPhases,
    revertThreadCheckpoint,
    composerDraftTarget,
    transcriptionOwnerKey,
    draftThread,
    serverThread,
    activeServerThread,
    settings,
    primaryServerSettings,
    setStickyComposerModelSelection,
    autoOpenPlanSidebar,
    navigate,
    setComposerDraftModelSelection,
    setComposerDraftInteractionMode,
    clearComposerDraftContent,
    setDraftThreadContext,
    promptRef,
    composerRef,
    chatAuxDialogsRef,
    expandedImageDraftTarget,
    currentImageDraftTarget,
    setOptimisticUserMessages,
    dismissedServerErrorsByThreadKey,
    isConnecting,
    isRevertingCheckpoint,
    setIsRevertingCheckpoint,
    shouldUsePlanSidebarSheet,
    planSidebarDismissedForTurnRef,
    planSidebarOpenOnNextThreadRef,
    setTerminalFocusRequestId,
    setTerminalUiLaunchContext,
    setPendingServerThreadEnvMode,
    setPendingServerThreadBranch,
    sendInFlightRef,
    composerSendScopeRef,
    deferredSendOriginRef,
    terminalUiOpenByThreadRef,
    terminalUiState,
    terminalMainSurfaceActive,
    isServerThread,
    activeThread,
    activeThreadKey,
    activeThreadKeyRef,
    chatViewMountedRef,
    queuedMessagePromotionInFlight,
    activeEnvironment,
    activeProviderAuthenticationPaused,
    runtimeMode,
    interactionMode,
    appliedInteractionMode,
    isLocalDraftThread,
    activeThreadId,
    activeThreadRef,
    persistComposerModelDefaults,
    rightPanelState,
    activeRightPanelSurface,
    visibleSecondaryRightPanelSurface,
    visibleRightPanelTerminalSurface,
    rightPanelOpen,
    visibleRightPanelOpen,
    rightPanelMaximized,
    activeLatestTurn,
    latestTurnSettled,
    activeProject,
    visibleProjectScripts,
    handleMainSurfaceChange,
    recoveredSendMessages,
    activeEnvironmentConnectionPhase,
    activeEnvironmentUnavailable,
    canQueueLocalMessage,
    activeEnvironmentUnavailableLabel,
    lockedProvider,
    serverConfig,
    systemComposerBannerItems,
    providerStatuses,
    setPendingServerThreadStartFromOriginByThreadId,
  } = threadState;
  const {
    providerUsageModelSelection,
    phase,
    threadActivities,
    contextCompactionActivityCount,
    setIsCompactAndContinueBusy,
    setCompactionOperationStage,
    compactAndContinueInFlightRef,
    resumeIncompleteTurnInFlightRef,
    setIsResumeIncompleteTurnBusy,
    isApplyingComposerSettings,
    setIsApplyingComposerSettings,
    setInterruptRequestedThreadKey,
    isInterrupting,
    resumableAssistantMessageId,
    compactionCompletionWaiterRef,
    activePendingProgress,
    onAdvanceActivePendingUserInput,
    providerTasks,
    dismissProviderTasks,
    onStopProviderTask,
    activeProposedPlan,
    showPlanFollowUpPrompt,
    activePendingApproval,
    beginLocalDispatch,
    resetLocalDispatch,
    isSendBusy,
    isWorking,
    readyVoiceTranscriptionTask,
    runningBackgroundTasks,
    backgroundInterruptionFor,
    resumableRuntimeErrorActivityId,
    deliveredMessageIds,
    queuedGrokMessageIds,
    hasQueuedGrokMessages,
    queuedGrokMessageIdsRef,
    deliveredMessageIdsRef,
    awaitingQueuedDeliveryIdsRef,
    queuedGrokDrainActive,
    setQueuedGrokDrainActive,
    unsentMessage,
    sendUnsentMessageAgain,
    setDockedDraftHeroThreadKey,
    isDraftHeroState,
    revertTurnCountByUserMessageId,
    gitStatusQuery,
    keybindings,
    providerAccountSwitch,
    beginProviderAccountSwitch,
    requestProviderAccountSwitch,
    clearProviderAccountSwitchState,
    showProviderAccountSwitch,
    activeProjectCwd,
    activeThreadWorktreePath,
    onToggleDiff,
    setThreadError,
    captureDraftHeroComposerRect,
  } = timelineState;
  const {
    focusComposer,
    scheduleComposerFocus,
    showTerminalSurface,
    splitTerminal,
    createNewTerminal,
    closeTerminal,
    runProjectScript,
    handleInteractionModeChange,
    closePreviewPanel,
    addTerminalSurface,
    closePanelTerminal,
    toggleRightPanelSplit,
    closeRightPanelSplit,
    activateRightPanelSurface,
    toggleRightPanel,
    prepareTimelineForSend,
    canOverrideServerThreadEnvMode,
    activeThreadBranch,
    startFromOrigin,
    sendEnvMode,
    localCheckoutBranchMismatch,
    openBranchRestoreConfirm,
  } = rightPanel;

  const { composerBannerItems, handleSwitchCheckoutToThread } = useChatParkedAndBranchBanners({
    environmentId,
    activeThread,
    serverThread,
    activeThreadRef,
    activeThreadKey,
    activeProjectCwd,
    isServerThread,
    composerDraftTarget,
    supportsSettlement: serverConfig?.environment.capabilities.threadSettlement === true,
    supportsSnooze: serverConfig?.environment.capabilities.threadSnooze === true,
    gitStatusData: gitStatusQuery.data,
    refreshGitStatus: gitStatusQuery.refresh,
    localCheckoutBranchMismatch,
    systemComposerBannerItems,
    openBranchRestoreConfirm,
    scheduleComposerFocus,
    updateThreadMetadata,
  });

  useEffect(() => {
    setPendingServerThreadEnvMode(null);
    setPendingServerThreadBranch(undefined);
  }, [activeThread?.id]);

  useEffect(() => {
    if (canOverrideServerThreadEnvMode) {
      return;
    }
    setPendingServerThreadEnvMode(null);
    setPendingServerThreadBranch(undefined);
  }, [canOverrideServerThreadEnvMode]);

  useEffect(() => {
    if (!activeThreadId) {
      setTerminalUiLaunchContext(null);
      return;
    }
    setTerminalUiLaunchContext((current) => {
      if (!current) return current;
      if (current.threadId === activeThreadId) return current;
      return null;
    });
  }, [activeThreadId]);

  useEffect(() => {
    if (!activeThreadId || !activeProjectCwd) {
      return;
    }
    setTerminalUiLaunchContext((current) => {
      if (!current || current.threadId !== activeThreadId) {
        return current;
      }
      const settledCwd = projectScriptCwd({
        project: { cwd: activeProjectCwd },
        worktreePath: activeThreadWorktreePath,
      });
      if (
        settledCwd === current.cwd &&
        (activeThreadWorktreePath ?? null) === current.worktreePath
      ) {
        return null;
      }
      return current;
    });
  }, [activeProjectCwd, activeThreadId, activeThreadWorktreePath]);

  const rightPanelTerminalOpen = visibleRightPanelOpen && visibleRightPanelTerminalSurface !== null;
  useEffect(() => {
    if (terminalMainSurfaceActive || rightPanelTerminalOpen) {
      return;
    }
    setTerminalUiLaunchContext((current) =>
      current?.threadId === activeThreadId ? null : current,
    );
  }, [activeThreadId, rightPanelTerminalOpen, terminalMainSurfaceActive]);

  useEffect(() => {
    if (!activeThreadKey) return;
    const previous = terminalUiOpenByThreadRef.current[activeThreadKey] ?? false;
    const current = terminalMainSurfaceActive;

    if (!previous && current) {
      terminalUiOpenByThreadRef.current[activeThreadKey] = current;
      setTerminalFocusRequestId((value) => value + 1);
      return;
    } else if (previous && !current) {
      terminalUiOpenByThreadRef.current[activeThreadKey] = current;
      const frame = window.requestAnimationFrame(() => {
        focusComposer();
      });
      return () => {
        window.cancelAnimationFrame(frame);
      };
    }

    terminalUiOpenByThreadRef.current[activeThreadKey] = current;
  }, [activeThreadKey, focusComposer, terminalMainSurfaceActive]);

  useEffect(() => {
    const handler = (event: globalThis.KeyboardEvent) => {
      if (
        embeddedSideChat &&
        (!document.activeElement || !chatViewRootRef.current?.contains(document.activeElement))
      ) {
        return;
      }
      if (!activeThreadId || isCommandPaletteOpen()) {
        return;
      }
      const terminalFocusOwner = getTerminalFocusOwner();
      if (event.defaultPrevented && terminalFocusOwner === null) {
        return;
      }
      const shortcutContext = {
        terminalFocus: terminalFocusOwner !== null,
        terminalOpen: terminalMainSurfaceActive,
        modelPickerOpen: composerRef.current?.isModelPickerOpen() ?? false,
      };

      if (
        !shortcutContext.terminalFocus &&
        !shortcutContext.modelPickerOpen &&
        shouldTypeToFocusComposer(event)
      ) {
        if (composerRef.current?.insertTextAtEnd(event.key)) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
      }

      const command = resolveShortcutCommand(event, keybindings, {
        context: shortcutContext,
      });
      if (!command) return;

      if (command === "terminal.toggle") {
        event.preventDefault();
        event.stopPropagation();
        if (agentSurfaces) {
          if (rightPanelOpen && visibleSecondaryRightPanelSurface?.kind === "terminal") {
            closeRightPanelSplit();
          } else if (rightPanelOpen && activeRightPanelSurface?.kind === "terminal") {
            closePreviewPanel();
          } else {
            const terminal = rightPanelState.surfaces.find(
              (surface) => surface.kind === "terminal",
            );
            if (terminal) activateRightPanelSurface(terminal);
            else addTerminalSurface();
          }
          return;
        }
        handleMainSurfaceChange(terminalMainSurfaceActive ? "chat" : "terminal");
        return;
      }

      if (command === "rightPanel.toggle") {
        event.preventDefault();
        event.stopPropagation();
        if (!terminalMainSurfaceActive) {
          toggleRightPanel();
        }
        return;
      }

      if (command === "rightPanel.toggleSplit") {
        event.preventDefault();
        event.stopPropagation();
        if (visibleRightPanelOpen && !shouldUsePlanSidebarSheet) {
          toggleRightPanelSplit();
        }
        return;
      }

      if (command === "terminal.split") {
        event.preventDefault();
        event.stopPropagation();
        if (terminalFocusOwner === "right-panel" || agentSurfaces) {
          // The panel is one terminal per tab, so there is nothing to split
          // into: the shortcut opens another terminal instead of dying quietly.
          // The terminals view below still splits.
          addTerminalSurface();
          return;
        }
        showTerminalSurface();
        splitTerminal();
        return;
      }

      if (command === "terminal.splitVertical") {
        event.preventDefault();
        event.stopPropagation();
        if (terminalFocusOwner === "right-panel" || agentSurfaces) {
          addTerminalSurface();
          return;
        }
        showTerminalSurface();
        splitTerminal("vertical");
        return;
      }

      if (command === "terminal.close") {
        event.preventDefault();
        event.stopPropagation();
        if (terminalFocusOwner === "right-panel" && visibleRightPanelTerminalSurface) {
          closePanelTerminal(visibleRightPanelTerminalSurface.activeTerminalId);
          return;
        }
        if (!terminalMainSurfaceActive) return;
        closeTerminal(terminalUiState.activeTerminalId);
        return;
      }

      if (command === "terminal.new") {
        event.preventDefault();
        event.stopPropagation();
        if (terminalFocusOwner === "right-panel" || agentSurfaces) {
          addTerminalSurface();
          return;
        }
        showTerminalSurface();
        createNewTerminal();
        return;
      }

      if (command === "diff.toggle") {
        event.preventDefault();
        event.stopPropagation();
        onToggleDiff();
        return;
      }

      if (command === "modelPicker.toggle") {
        event.preventDefault();
        event.stopPropagation();
        composerRef.current?.toggleModelPicker();
        return;
      }

      const scriptId = projectScriptIdFromCommand(command);
      if (!scriptId || !activeProject) return;
      const script = visibleProjectScripts.find((entry) => entry.id === scriptId);
      if (!script) return;
      event.preventDefault();
      event.stopPropagation();
      void runProjectScript(script);
    };
    window.addEventListener("keydown", handler, true);
    return () => window.removeEventListener("keydown", handler, true);
  }, [
    activeProject,
    visibleProjectScripts,
    activeRightPanelSurface,
    activateRightPanelSurface,
    agentSurfaces,
    rightPanelOpen,
    rightPanelState.surfaces,
    closePreviewPanel,
    addTerminalSurface,
    terminalUiState.activeTerminalId,
    activeThreadId,
    closeTerminal,
    closePanelTerminal,
    createNewTerminal,
    handleMainSurfaceChange,
    showTerminalSurface,
    runProjectScript,
    splitTerminal,
    keybindings,
    onToggleDiff,
    toggleRightPanel,
    toggleRightPanelSplit,
    closeRightPanelSplit,
    visibleRightPanelOpen,
    shouldUsePlanSidebarSheet,
    visibleSecondaryRightPanelSurface,
    visibleRightPanelTerminalSurface,
    terminalMainSurfaceActive,
    composerRef,
    embeddedSideChat,
  ]);

  // Paste-to-focus: the resting composer blurs on a click into the timeline,
  // so a paste that follows has no editable target and would be dropped.
  // Route it to the composer like a typed key, which also expands it.
  useEffect(() => {
    const handler = (event: ClipboardEvent) => {
      if (!activeThreadId || isCommandPaletteOpen()) return;
      if (getTerminalFocusOwner() !== null) return;
      if (composerRef.current?.isModelPickerOpen()) return;
      const text = pasteTextToFocusComposer(event);
      if (text === null) return;
      if (composerRef.current?.insertTextAtEnd(text)) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    window.addEventListener("paste", handler, true);
    return () => window.removeEventListener("paste", handler, true);
  }, [activeThreadId, composerRef]);

  const onRevertToTurnCount = useCallback(
    async (turnCount: number) => {
      const localApi = readLocalApi();
      if (!localApi || !activeThread || isRevertingCheckpoint) return;

      if (activeEnvironmentUnavailable && activeEnvironmentUnavailableLabel) {
        setThreadError(
          activeThread.id,
          `Reconnect ${activeEnvironmentUnavailableLabel} before reverting checkpoints.`,
        );
        return;
      }
      if (phase === "running" || isSendBusy || isConnecting) {
        setThreadError(activeThread.id, "Interrupt the current turn before reverting checkpoints.");
        return;
      }
      const confirmed = await localApi.dialogs.confirm(
        [
          `Revert this thread to checkpoint ${turnCount}?`,
          "This will discard newer messages and turn diffs in this thread.",
          "This action cannot be undone.",
        ].join("\n"),
      );
      if (!confirmed) {
        return;
      }

      setIsRevertingCheckpoint(true);
      setThreadError(activeThread.id, null);
      const result = await revertThreadCheckpoint({
        environmentId,
        input: {
          threadId: activeThread.id,
          turnCount,
        },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        setThreadError(
          activeThread.id,
          error instanceof Error ? error.message : "Failed to revert thread state.",
        );
      }
      setIsRevertingCheckpoint(false);
    },
    [
      activeThread,
      activeEnvironmentUnavailable,
      activeEnvironmentUnavailableLabel,
      environmentId,
      isConnecting,
      isRevertingCheckpoint,
      isSendBusy,
      phase,
      revertThreadCheckpoint,
      setThreadError,
    ],
  );

  const promoteNextQueuedGrokMessage = useCallback(async () => {
    if (!activeThread || !activeThreadKey) return false;
    const nextMessageId = nextQueuedMessageToPromote({
      queuedMessageIds: queuedGrokMessageIdsRef.current,
      deliveredMessageIds: deliveredMessageIdsRef.current,
      promotionInFlight: queuedMessagePromotionPhasesRef.current[activeThreadKey] !== undefined,
      awaitingDeliveryMessageIds: awaitingQueuedDeliveryIdsRef.current,
    });
    if (nextMessageId === null) return false;

    awaitingQueuedDeliveryIdsRef.current = [nextMessageId];
    setQueuedGrokDrainActive(true);
    const threadIdForPromotion = activeThread.id;
    const requestId = newCommandId();

    return runQueuedMessagePromotion({
      phasesRef: queuedMessagePromotionPhasesRef,
      setPhases: setQueuedMessagePromotionPhases,
      threadKey: activeThreadKey,
      messageIds: [nextMessageId],
      requestId,
      promote: async () => {
        const result = await promoteQueuedThreadTurns({
          environmentId,
          input: {
            commandId: requestId,
            threadId: threadIdForPromotion,
            messageIds: [MessageId.make(nextMessageId)],
          },
        });
        if (result._tag === "Failure") {
          if (isAtomCommandInterrupted(result)) return false;
          throw squashAtomCommandFailure(result);
        }
        return true;
      },
      onStart: () => setThreadError(threadIdForPromotion, null),
      onSuccess: () => setThreadError(threadIdForPromotion, null),
      onError: (error) => {
        setQueuedGrokDrainActive(false);
        awaitingQueuedDeliveryIdsRef.current = [];
        setThreadError(
          threadIdForPromotion,
          error instanceof Error ? error.message : "Failed to send the queued Grok messages now.",
        );
      },
    });
  }, [activeThread, activeThreadKey, environmentId, promoteQueuedThreadTurns, setThreadError]);

  const promoteQueuedMessagesNow = useCallback(async () => {
    if (!activeThread || !activeThreadKey || !hasQueuedGrokMessages) return false;
    setQueuedGrokDrainActive(true);
    return promoteNextQueuedGrokMessage();
  }, [activeThread, activeThreadKey, hasQueuedGrokMessages, promoteNextQueuedGrokMessage]);

  useEffect(() => {
    awaitingQueuedDeliveryIdsRef.current = awaitingQueuedDeliveryIdsRef.current.filter(
      (messageId) => !deliveredMessageIds.has(messageId),
    );
    if (!hasQueuedGrokMessages && awaitingQueuedDeliveryIdsRef.current.length === 0) {
      if (queuedGrokDrainActive) setQueuedGrokDrainActive(false);
      return;
    }
    if (!activeThreadKey) return;

    const nextMessageId = nextQueuedMessageToPromote({
      queuedMessageIds: queuedGrokMessageIds,
      deliveredMessageIds,
      promotionInFlight: queuedMessagePromotionInFlight,
      awaitingDeliveryMessageIds: awaitingQueuedDeliveryIdsRef.current,
    });
    if (nextMessageId === null) return;

    const delayMs = queuedMessageAutoPromoteDelayMs(queuedGrokDrainActive);
    const timer = window.setTimeout(() => {
      void promoteNextQueuedGrokMessage();
    }, delayMs);
    return () => window.clearTimeout(timer);
  }, [
    activeThreadKey,
    deliveredMessageIds,
    hasQueuedGrokMessages,
    promoteNextQueuedGrokMessage,
    queuedGrokDrainActive,
    queuedGrokMessageIds,
    queuedMessagePromotionInFlight,
  ]);

  const canResumeTogether = serverConfig?.environment.capabilities.pausedThreadBulkResume === true;
  const {
    pendingUsageLockedSwitch,
    setPendingUsageLockedSwitch,
    describeModelSelectionName,
    findUsageLockedSwitchCandidates,
    resumeOthersBehindThisChat,
    resumeUsageLockedChoices,
  } = useChatUsageLockedBulkResume({
    environmentId,
    activeThreadKey,
    activeServerThread,
    providerStatuses,
    setComposerDraftModelSelection,
  });

  const onSend = async (
    e?: { preventDefault: () => void },
    inputOrigin?: OrchestrationMessageInputOrigin,
    sendOptions?: {
      readonly sendNow?: boolean;
      readonly allowEmptyResume?: boolean;
      readonly promptOverride?: string;
      readonly imageMarkup?: { readonly image: ComposerImageAttachment; readonly prompt: string };
    },
  ) => {
    e?.preventDefault();
    const imageMarkup = sendOptions?.imageMarkup;
    if (imageMarkup && (activePendingProgress || activePendingApproval)) {
      throw new Error("Resolve this chat’s pending question or approval before sending the image.");
    }
    if (
      !activeThread ||
      activeProviderAuthenticationPaused ||
      isSendBusy ||
      isConnecting ||
      (activeEnvironmentUnavailable && !canQueueLocalMessage) ||
      sendInFlightRef.current
    ) {
      // Never a dead button: if the send cannot go, either hold it until the
      // blocker clears or say why. Reported from mobile Safari as pressing
      // send and nothing happening at all, which took force-quitting the
      // browser to escape.
      const blocked = resolveBlockedSend({
        hasThread: activeThread !== null && activeThread !== undefined,
        sendInFlight: isSendBusy || sendInFlightRef.current,
        providerAuthenticationPaused: activeProviderAuthenticationPaused,
        connecting: isConnecting,
        threadCatchingUp,
        environmentUnavailable: activeEnvironmentUnavailable,
        canQueueLocalMessage,
        environmentLabel: activeEnvironmentUnavailableLabel,
      });
      if (imageMarkup) {
        throw new Error(
          blocked.kind === "explain"
            ? blocked.message
            : "This chat is still getting ready. Try sending the image again in a moment.",
        );
      }
      if (blocked.kind === "queue") {
        // Keep what they typed exactly where it is; the flush effect resends
        // this very call once the wait ends.
        deferredSendOriginRef.current = {
          origin: inputOrigin,
          threadKey: activeThreadKey,
          ...(sendOptions?.allowEmptyResume ? { allowEmptyResume: true } : {}),
          ...(sendOptions?.promptOverride !== undefined
            ? { promptOverride: sendOptions.promptOverride }
            : {}),
        };
        toastManager.add(
          stackedThreadToast({
            type: "info",
            title: "Message queued",
            description: blocked.message,
            priority: "high",
          }),
        );
      } else if (blocked.kind === "explain") {
        toastManager.add(
          stackedThreadToast({
            type: "warning",
            title: "Message not sent",
            description: blocked.message,
            priority: "high",
          }),
        );
      }
      return;
    }
    if (activePendingProgress) {
      if (readyVoiceTranscriptionTask) {
        dismissVoiceTranscriptionResult(readyVoiceTranscriptionTask.id);
      }
      onAdvanceActivePendingUserInput();
      return;
    }
    const sendCtx = composerRef.current?.getSendContext();
    if (sendCtx?.hasPendingImageDrops) {
      if (imageMarkup) throw new Error("Wait for the draft images to finish attaching.");
      toastManager.add({ type: "info", title: "Images are still attaching" });
      return;
    }
    if (!sendCtx?.providerAvailable) {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: "Message not sent",
          description: "No model is available for this conversation right now.",
          priority: "high",
        }),
      );
      return;
    }
    if (readyVoiceTranscriptionTask && !imageMarkup) {
      dismissVoiceTranscriptionResult(readyVoiceTranscriptionTask.id);
    }
    const composerIsEmpty =
      promptRef.current.trim().length === 0 &&
      sendCtx.images.length === 0 &&
      sendCtx.terminalContexts.length === 0 &&
      sendCtx.elementContexts.length === 0 &&
      sendCtx.previewAnnotations.length === 0 &&
      sendCtx.reviewComments.length === 0;
    if (
      composerIsEmpty &&
      hasQueuedGrokMessages &&
      sendOptions?.promptOverride === undefined &&
      !imageMarkup
    ) {
      await promoteQueuedMessagesNow();
      return;
    }
    const {
      selectedProvider: ctxSelectedProvider,
      selectedModel: ctxSelectedModel,
      selectedProviderModels: ctxSelectedProviderModels,
      selectedPromptEffort: ctxSelectedPromptEffort,
      selectedModelSelection: ctxSelectedModelSelection,
    } = sendCtx;
    const composerImages = imageMarkup ? [imageMarkup.image] : sendCtx.images;
    const composerTerminalContexts = imageMarkup ? [] : sendCtx.terminalContexts;
    const composerElementContexts = imageMarkup ? [] : sendCtx.elementContexts;
    const composerPreviewAnnotations = imageMarkup ? [] : sendCtx.previewAnnotations;
    const composerReviewComments = imageMarkup ? [] : sendCtx.reviewComments;
    const draftPrompt = promptRef.current;
    const promptOverride = imageMarkup?.prompt ?? sendOptions?.promptOverride;
    // Strip inline terminal context placeholders (`\uFFFC`) before parsing
    // Solla slash commands so attached terminal chips never break matching or
    // leak into the expanded header/prompt.
    const slashCommandPrompt =
      promptOverride === undefined ? stripInlineTerminalContextPlaceholders(draftPrompt) : "";
    // `/action <request>` asks the agent to set up a project action.
    const actionRequest =
      promptOverride === undefined ? parseActionSlashCommand(slashCommandPrompt) : null;
    if (actionRequest === "") {
      toastManager.add(
        stackedThreadToast({
          type: "info",
          title: "Say what the action should do",
          description: "For example: /action start the dev server and open its preview",
        }),
      );
      return;
    }
    const sideChatTask = parseSideChatSlashCommand(slashCommandPrompt);
    if (sideChatTask === "") {
      toastManager.add(
        stackedThreadToast({
          type: "info",
          title: "Give the side chat a task",
          description: "For example: /sidechat check the failing tests",
        }),
      );
      return;
    }
    // Bare `/noslop` opens the configuration UI; `/noslop <fields>` expands directly.
    const noSlopFields =
      promptOverride === undefined ? parseNoSlopSlashCommand(slashCommandPrompt) : null;
    if (noSlopFields === "") {
      composerRef.current?.openNoSlopDialog();
      return;
    }
    const isEmptyResumeSend =
      promptOverride === undefined &&
      sendOptions?.allowEmptyResume === true &&
      composerIsEmpty &&
      !(showPlanFollowUpPrompt && activeProposedPlan) &&
      isServerThread &&
      (activeThread.messages.length > 0 || activeThread.latestTurn !== null);
    const promptForSend =
      promptOverride !== undefined
        ? promptOverride
        : isEmptyResumeSend
          ? RESUME_PROMPT
          : actionRequest !== null
            ? projectActionRequestMessage(actionRequest)
            : sideChatTask !== null
              ? sideChatRequestMessage(sideChatTask)
              : noSlopFields !== null
                ? noSlopRequestMessage(noSlopFields)
                : draftPrompt;
    const sendScope = composerSendScopeRef.current;
    const ownsComposer = () =>
      chatViewMountedRef.current &&
      activeThreadKeyRef.current === activeThreadKey &&
      composerSendScopeRef.current === sendScope;
    const sentContent = {
      prompt: draftPrompt,
      images: composerImages,
      terminalContexts: composerTerminalContexts,
      elementContexts: composerElementContexts,
      previewAnnotations: composerPreviewAnnotations,
      reviewComments: composerReviewComments,
    };
    const releaseSavedDraft = () => {
      if (imageMarkup) return;
      const currentDraft = useComposerDraftStore.getState().getComposerDraft(composerDraftTarget);
      if (!composerDraftMatchesSend(currentDraft, sentContent)) return;
      clearComposerDraftContent(composerDraftTarget);
      if (ownsComposer() && promptRef.current === draftPrompt) {
        promptRef.current = "";
        composerRef.current?.resetCursorState();
      }
    };
    const {
      trimmedPrompt: trimmed,
      sendableTerminalContexts: sendableComposerTerminalContexts,
      expiredTerminalContextCount,
      hasSendableContent,
    } = deriveComposerSendState({
      prompt: promptForSend,
      imageCount: composerImages.length,
      terminalContexts: composerTerminalContexts,
      elementContextCount:
        composerElementContexts.length +
        composerPreviewAnnotations.length +
        composerReviewComments.length,
    });
    // Plan Ready takes over only an empty Send, which means "implement".
    // Anything typed or attached goes through the normal path below - in Plan
    // mode as feedback that refines the plan, in Build or Agent as
    // instructions that go with implementing it (the server records the plan
    // as implemented) - so slash commands, images, and contexts work exactly as
    // they do without a plan.
    if (showPlanFollowUpPrompt && activeProposedPlan && !hasSendableContent) {
      const saved = await onImplementProposedPlan(activeProposedPlan);
      if (saved) releaseSavedDraft();
      return;
    }
    const standaloneSlashCommand =
      composerImages.length === 0 &&
      sendableComposerTerminalContexts.length === 0 &&
      composerElementContexts.length === 0 &&
      composerPreviewAnnotations.length === 0 &&
      composerReviewComments.length === 0
        ? parseStandaloneComposerSlashCommand(trimmed)
        : null;
    if (standaloneSlashCommand) {
      if (standaloneSlashCommand === "refresh-plan") {
        // Acts exactly like pressing the refresh button: no message is sent and
        // the turn is untouched. Must be handled before the mode change below,
        // which would otherwise be given a value that is not an interaction
        // mode at all.
        const threadId = activeThread?.id;
        if (threadId) {
          void refreshThreadPlanCommand({ environmentId, input: { threadId } });
        }
      } else {
        handleInteractionModeChange(standaloneSlashCommand);
      }
      promptRef.current = "";
      clearComposerDraftContent(composerDraftTarget);
      composerRef.current?.resetCursorState();
      return;
    }
    if (!hasSendableContent) {
      if (expiredTerminalContextCount > 0) {
        const toastCopy = buildExpiredTerminalContextToastCopy(
          expiredTerminalContextCount,
          "empty",
        );
        toastManager.add(
          stackedThreadToast({
            type: "warning",
            title: toastCopy.title,
            description: toastCopy.description,
          }),
        );
      }
      return;
    }
    if (!activeProject) {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: "Choose a project first",
          description: "This draft no longer points to an available project.",
        }),
      );
      return;
    }
    const threadIdForSend = activeThread.id;
    const isFirstMessage = !isServerThread || activeThread.messages.length === 0;
    const baseBranchForWorktree =
      isFirstMessage && sendEnvMode === "worktree" && !activeThread.worktreePath
        ? activeThreadBranch
        : null;

    // In worktree mode, require an explicit base branch so we don't silently
    // fall back to local execution when branch selection is missing.
    const shouldCreateWorktree =
      isFirstMessage && sendEnvMode === "worktree" && !activeThread.worktreePath;
    if (shouldCreateWorktree && !activeThreadBranch) {
      setThreadError(threadIdForSend, "Select a base branch before sending in New worktree mode.");
      return;
    }

    const sendInterruption = backgroundInterruptionFor(ctxSelectedModelSelection, promptForSend);
    if (
      activeThreadKey !== null &&
      isServerThread &&
      sendInterruption !== null &&
      shouldHoldComposerSend({
        wouldStopBackgroundTasks: true,
        hasSendableContent,
        sendNow: sendOptions?.sendNow === true,
      })
    ) {
      const images = composerImages.map(cloneComposerImageForRetry);
      const terminals = [...sendableComposerTerminalContexts];
      const elements = [...composerElementContexts];
      const annotations = [...composerPreviewAnnotations];
      const reviews = [...composerReviewComments];
      const answeredRequest = imageMarkup ? null : getWaitingOnYouAttachment(activeThreadKey);
      const contextText = appendReviewCommentsToPrompt(
        annotations.reduce(
          (text, annotation) => appendPreviewAnnotationPrompt(text, annotation),
          appendElementContextsToPrompt(
            appendTerminalContextsToPrompt(promptForSend, terminals),
            elements,
          ),
        ),
        reviews,
      );
      const outgoingText =
        isEmptyResumeSend && answeredRequest === null
          ? RESUME_PROMPT
          : formatOutgoingPrompt({
              provider: ctxSelectedProvider,
              model: ctxSelectedModel,
              models: ctxSelectedProviderModels,
              effort: ctxSelectedPromptEffort,
              text:
                (answeredRequest
                  ? prependWaitingOnYouReply(contextText, answeredRequest.title)
                  : contextText) ||
                (images.some((attachment) => attachment.type === "audio")
                  ? "[Voice note attached]"
                  : IMAGE_ONLY_BOOTSTRAP_PROMPT),
            });
      const messageId = MessageId.make(backgroundHeldMessageId(newMessageId(), sendInterruption));
      sendInFlightRef.current = true;
      beginLocalDispatch({ preparingWorktree: false });
      try {
        const attachments = await prepareComposerAttachmentsForSend(images);
        const result = await startThreadTurn({
          environmentId,
          input: {
            commandId: CommandId.make(`queue:${messageId}`),
            threadId: threadIdForSend,
            ...(answeredRequest
              ? {
                  afterReply: {
                    vmAgentId: answeredRequest.vmAgentId,
                    blockerId: answeredRequest.blockerId,
                    answeredInChat: true,
                  },
                }
              : {}),
            message: {
              messageId,
              role: "user",
              text: outgoingText,
              ...(inputOrigin !== undefined ? { inputOrigin } : {}),
              attachments,
            },
            modelSelection: ctxSelectedModelSelection,
            runtimeMode,
            interactionMode,
            createdAt: new Date().toISOString(),
          },
        });
        if (result._tag === "Failure") throw squashAtomCommandFailure(result);
      } catch (error) {
        if (imageMarkup) throw error;
        setThreadError(
          threadIdForSend,
          error instanceof Error
            ? error.message
            : "Could not save queued message. Your draft is unchanged.",
        );
        return;
      } finally {
        if (ownsComposer()) {
          sendInFlightRef.current = false;
          resetLocalDispatch();
        }
        for (const image of images) revokeBlobPreviewUrl(image.previewUrl);
      }
      if (answeredRequest) detachWaitingOnYou(activeThreadKey);
      releaseSavedDraft();
      return true;
    }
    let interruptedTaskTitles: ReadonlyArray<string> = [];
    if (sendInterruption !== null) {
      if (
        !(await confirmInApp(describeSendOverRunningTasks(runningBackgroundTasks.length), {
          confirmLabel: "Send anyway",
        }))
      )
        return;
      interruptedTaskTitles = runningBackgroundTasks.map(
        (task) => task.title || task.taskType || "Background task",
      );
      for (const task of runningBackgroundTasks) onStopProviderTask(task.taskId);
    }

    sendInFlightRef.current = true;
    const shouldBootstrapCreateThread = isLocalDraftThread && !isServerThread;
    if (isDraftHeroState && activeThreadKey) {
      let resolveDockStarted: (() => void) | undefined;
      const dockStarted = new Promise<void>((resolve) => {
        resolveDockStarted = resolve;
      });
      const dockTransition = runMobileComposerTransition(() => {
        flushSync(() => {
          captureDraftHeroComposerRect();
          setDockedDraftHeroThreadKey(activeThreadKey);
        });
        resolveDockStarted?.();
      });
      void dockTransition.catch(() => resolveDockStarted?.());
      await dockStarted;
    }
    if (ownsComposer()) beginLocalDispatch({ preparingWorktree: Boolean(baseBranchForWorktree) });

    const composerImagesSnapshot = [...composerImages];
    const composerTerminalContextsSnapshot = [...sendableComposerTerminalContexts];
    const composerElementContextsSnapshot = [...composerElementContexts];
    const composerPreviewAnnotationsSnapshot = [...composerPreviewAnnotations];
    const composerReviewCommentsSnapshot: ReviewCommentContext[] = [...composerReviewComments];
    const messageTextWithContexts = appendElementContextsToPrompt(
      appendTerminalContextsToPrompt(promptForSend, composerTerminalContextsSnapshot),
      composerElementContextsSnapshot,
    );
    const messageTextWithPreviewAnnotations = composerPreviewAnnotationsSnapshot.reduce(
      (text, annotation) => appendPreviewAnnotationPrompt(text, annotation),
      messageTextWithContexts,
    );
    const messageTextWithReviewComments = appendReviewCommentsToPrompt(
      messageTextWithPreviewAnnotations,
      composerReviewCommentsSnapshot,
    );
    // Appended last, so the render path can strip it before the blocks that
    // must be trailing to parse — see deriveDisplayedUserMessageState.
    const messageTextWithInterruptedTasks = appendInterruptedTasksNotice(
      messageTextWithReviewComments,
      interruptedTaskTitles,
    );
    // Captured here rather than re-read once the turn starts: this message
    // quotes the request, so it answers it even if the user takes the tag off
    // while the send is still in flight.
    const answeredRequest =
      activeThreadKey === null || imageMarkup ? null : getWaitingOnYouAttachment(activeThreadKey);
    const messageTextForSend =
      answeredRequest === null
        ? messageTextWithInterruptedTasks
        : prependWaitingOnYouReply(messageTextWithInterruptedTasks, answeredRequest.title);
    const messageIdForSend = newMessageId();
    const messageCreatedAt = new Date().toISOString();
    const outgoingMessageText =
      isEmptyResumeSend && answeredRequest === null && interruptedTaskTitles.length === 0
        ? RESUME_PROMPT
        : formatOutgoingPrompt({
            provider: ctxSelectedProvider,
            model: ctxSelectedModel,
            models: ctxSelectedProviderModels,
            effort: ctxSelectedPromptEffort,
            text:
              messageTextForSend ||
              (composerImagesSnapshot.some((attachment) => attachment.type === "audio")
                ? "[Voice note attached]"
                : IMAGE_ONLY_BOOTSTRAP_PROMPT),
          });
    const turnAttachmentsPromise = prepareComposerAttachmentsForSend(composerImagesSnapshot);
    prepareTimelineForSend(messageIdForSend);
    setThreadError(threadIdForSend, null);
    // Keep the draft (including its files) until the outbox transaction commits.

    let firstComposerImageName: string | null = null;
    if (composerImagesSnapshot.length > 0) {
      const firstComposerImage = composerImagesSnapshot[0];
      if (firstComposerImage) {
        firstComposerImageName = firstComposerImage.name;
      }
    }
    // A chat or project mention reads as its title, not as link markup.
    let titleSeed = flattenComposerReferenceLinks(trimmed).trim();
    if (!titleSeed) {
      if (firstComposerImageName) {
        titleSeed = `Image: ${firstComposerImageName}`;
      } else if (composerTerminalContextsSnapshot.length > 0) {
        titleSeed = formatTerminalContextLabel(composerTerminalContextsSnapshot[0]!);
      } else if (composerElementContextsSnapshot.length > 0) {
        titleSeed = formatElementContextLabel(composerElementContextsSnapshot[0]!);
      } else {
        titleSeed = "New thread";
      }
    }
    const title = truncate(titleSeed);
    const threadCreateModelSelection = createModelSelection(
      ctxSelectedModelSelection.instanceId,
      ctxSelectedModel || activeProject.defaultModelSelection?.model || DEFAULT_MODEL,
      ctxSelectedModelSelection.options,
    );

    let failure: AtomCommandResult<unknown, unknown> | null = null;
    const turnAttachmentsResult = await settlePromise(() => turnAttachmentsPromise);
    if (failure === null && turnAttachmentsResult._tag === "Failure") {
      failure = turnAttachmentsResult;
    }

    const sendSourceThread = activeServerThread;
    let turnStartSucceeded = false;
    if (failure === null && turnAttachmentsResult._tag === "Success") {
      const bootstrap =
        shouldBootstrapCreateThread || baseBranchForWorktree
          ? {
              ...(shouldBootstrapCreateThread
                ? {
                    createThread: {
                      projectId: activeProject.id,
                      title,
                      modelSelection: threadCreateModelSelection,
                      runtimeMode,
                      interactionMode,
                      branch: activeThreadBranch,
                      worktreePath: activeThread.worktreePath,
                      createdAt: activeThread.createdAt,
                    },
                  }
                : {}),
              ...(baseBranchForWorktree
                ? {
                    prepareWorktree: {
                      projectCwd: activeProject.workspaceRoot,
                      baseBranch: baseBranchForWorktree,
                      branch: buildTemporaryWorktreeBranchName(randomHex),
                      ...(startFromOrigin ? { startFromOrigin: true } : {}),
                    },
                    runSetupScript: true,
                  }
                : {}),
            }
          : undefined;
      if (ownsComposer()) beginLocalDispatch({ preparingWorktree: false });
      const startResult = await startThreadTurn({
        environmentId,
        input: {
          threadId: threadIdForSend,
          ...(answeredRequest
            ? {
                afterReply: {
                  vmAgentId: answeredRequest.vmAgentId,
                  blockerId: answeredRequest.blockerId,
                  answeredInChat: true,
                },
              }
            : {}),
          message: {
            messageId: messageIdForSend,
            role: "user",
            text: outgoingMessageText,
            ...(inputOrigin !== undefined ? { inputOrigin } : {}),
            attachments: turnAttachmentsResult.value,
          },
          modelSelection: ctxSelectedModelSelection,
          titleSeed: title,
          ...(isServerThread
            ? {
                metadata: {
                  ...(isFirstMessage ? { title } : {}),
                  ...(localCheckoutBranchMismatch
                    ? { branch: localCheckoutBranchMismatch.currentBranch, worktreePath: null }
                    : {}),
                },
              }
            : {}),
          runtimeMode,
          interactionMode,
          ...(bootstrap ? { bootstrap } : {}),
          createdAt: messageCreatedAt,
        },
      });
      if (startResult._tag === "Failure") {
        failure = startResult;
      } else {
        turnStartSucceeded = true;
      }
    }

    if (failure !== null) {
      const error = squashAtomCommandFailure(failure);
      setThreadError(
        threadIdForSend,
        error instanceof Error
          ? error.message
          : "Could not save message. Your draft is still here.",
      );
    } else if (turnStartSucceeded) {
      releaseSavedDraft();
      if (answeredRequest && activeThreadKey) detachWaitingOnYou(activeThreadKey);
      if (
        sendSourceThread &&
        (sendSourceThread.modelSelection.instanceId !== ctxSelectedModelSelection.instanceId ||
          sendSourceThread.modelSelection.model !== ctxSelectedModelSelection.model ||
          (sendSourceThread.session?.providerInstanceId != null &&
            sendSourceThread.session.providerInstanceId !== ctxSelectedModelSelection.instanceId))
      ) {
        const candidates = findUsageLockedSwitchCandidates(
          sendSourceThread,
          ctxSelectedModelSelection,
        );
        if (candidates.length > 0) {
          setPendingUsageLockedSwitch({
            targetModelName: describeModelSelectionName(ctxSelectedModelSelection),
            threads: candidates,
            mode: "after-switch",
          });
        }
      }
    }
    if (ownsComposer()) {
      sendInFlightRef.current = false;
      resetLocalDispatch();
      if (!turnStartSucceeded) {
        setDockedDraftHeroThreadKey((currentThreadKey) =>
          currentThreadKey === activeThreadKey ? null : currentThreadKey,
        );
      }
    }
    if (failure !== null && imageMarkup) throw squashAtomCommandFailure(failure);
    return turnStartSucceeded;
  };

  const onSendRef = useRef(onSend);
  useLayoutEffect(() => {
    onSendRef.current = onSend;
  });
  // Reports whether the send actually started. The caller closes the
  // "Transcription ready" card on the strength of that: closing over a send
  // that silently returned early would drop the user's words with no trace.
  const sendAwayVoiceTranscriptRef = useRef<
    (transcript: string, target?: ScopedThreadRef | DraftId) => boolean
  >(() => false);
  // `target` pins the send to the conversation the recording belongs to.
  // Synced on layout commit so a transcript offered for a thread the user has
  // since navigated away from resolves cleanly via `target` without mutating
  // refs during render.
  useLayoutEffect(() => {
    sendAwayVoiceTranscriptRef.current = (transcript, target) => {
      if (!activeThread || !isServerThread) return false;
      const draftTarget = target ?? composerDraftTarget;
      const draftStore = useComposerDraftStore.getState();
      const draft = draftStore.getComposerDraft(draftTarget);
      const prompt = draft?.prompt?.trim() || transcript.trim();
      if (prompt.length === 0) return false;
      // Screenshots the user dropped in the composer belong to this message. The
      // away-send used to post the transcript with `attachments: []`, silently
      // leaving them behind in the draft.
      const draftImages = [...(draft?.images ?? [])];
      const threadIdForSend =
        typeof draftTarget === "string" ? activeThread.id : draftTarget.threadId;
      const createdAt = new Date().toISOString();
      const modelSelection = activeThread.modelSelection;
      const interruption =
        threadIdForSend === activeThread.id
          ? backgroundInterruptionFor(modelSelection, prompt)
          : null;
      const messageId = MessageId.make(
        interruption ? backgroundHeldMessageId(newMessageId(), interruption) : newMessageId(),
      );
      const runtimeModeForSend = activeThread.runtimeMode;
      const interactionModeForSend = activeThread.interactionMode;
      if (readyVoiceTranscriptionTask) {
        dismissVoiceTranscriptionResult(readyVoiceTranscriptionTask.id);
      }
      void prepareComposerAttachmentsForSend(draftImages)
        // A screenshot that will not encode must not cost the user their words.
        .catch(() => [] as ReadonlyArray<never>)
        .then((attachments) =>
          startThreadTurn({
            environmentId,
            input: {
              threadId: threadIdForSend,
              message: {
                messageId,
                role: "user",
                text: prompt,
                inputOrigin: "transcription",
                attachments,
              },
              modelSelection,
              runtimeMode: runtimeModeForSend,
              interactionMode: interactionModeForSend,
              createdAt,
            },
          }),
        )
        .then((result) => {
          if (result._tag === "Success") {
            const current = useComposerDraftStore.getState().getComposerDraft(draftTarget);
            if (draft && composerDraftMatchesSend(current, draft))
              clearComposerDraftContent(draftTarget);
            return;
          }
          if (isAtomCommandInterrupted(result)) return;
          const error = squashAtomCommandFailure(result);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Could not send transcription",
              description:
                error instanceof Error ? error.message : "Failed to send the transcript.",
            }),
          );
        });
      return true;
    };
  });
  // Walking back into the conversation retires its "Transcription ready" card.
  // The transcript is already restored into the composer in front of them, so
  // leaving a live Send button up is just a second way to post the same words.
  useEffect(() => {
    if (activeThreadKey === null) return;
    const toastId = takePendingTranscriptionToast(activeThreadKey);
    if (toastId !== null) toastManager.close(toastId);
  }, [activeThreadKey]);

  // Flushes a send the user made while the conversation was still catching up.
  // Their text never left the composer, so replaying the call sends exactly
  // what they wrote — and if they kept editing in the meantime, it sends the
  // edited version, which is what someone who kept typing would expect.
  useEffect(() => {
    if (deferredSendOriginRef.current === null) return;
    if (threadCatchingUp || isConnecting || isSendBusy || sendInFlightRef.current) return;
    const deferred = deferredSendOriginRef.current;
    // Navigating away while the wait was still running means the text they
    // queued belongs to a conversation they left. Drop it rather than post it
    // into whatever thread happens to be open now.
    if (deferred.threadKey !== activeThreadKey) {
      deferredSendOriginRef.current = null;
      return;
    }
    deferredSendOriginRef.current = null;
    void onSendRef.current(
      undefined,
      deferred.origin,
      deferred.allowEmptyResume || deferred.promptOverride !== undefined
        ? {
            ...(deferred.allowEmptyResume ? { allowEmptyResume: true } : {}),
            ...(deferred.promptOverride !== undefined
              ? { promptOverride: deferred.promptOverride }
              : {}),
          }
        : undefined,
    );
  }, [activeThreadKey, threadCatchingUp, isConnecting, isSendBusy]);

  const sendAutomatedConversationTurn = useCallback(
    async (
      text: string,
      options?: {
        rawProviderCommand?: boolean;
        preserveExactText?: boolean;
        /** The plan this turn carries out, marked implemented when it starts. */
        sourceProposedPlanId?: string;
        /** Runs the turn here instead of on the composer's selection. */
        modelSelection?: ModelSelection;
      },
    ) => {
      if (!activeThread || !isServerThread || sendInFlightRef.current) {
        throw new Error("This thread is not ready to send another turn.");
      }
      const sendCtx = composerRef.current?.getSendContext();
      if (!sendCtx || (!sendCtx.providerAvailable && options?.modelSelection === undefined)) {
        throw new Error("The active provider is unavailable.");
      }

      const createdAt = new Date().toISOString();
      const messageText =
        options?.rawProviderCommand || options?.preserveExactText
          ? text
          : formatOutgoingPrompt({
              provider: sendCtx.selectedProvider,
              model: sendCtx.selectedModel,
              models: sendCtx.selectedProviderModels,
              effort: sendCtx.selectedPromptEffort,
              text,
            });
      const modelSelection = options?.modelSelection ?? sendCtx.selectedModelSelection;
      const interruption = backgroundInterruptionFor(modelSelection, messageText);
      const messageId = MessageId.make(
        interruption ? backgroundHeldMessageId(newMessageId(), interruption) : newMessageId(),
      );

      const sendScope = composerSendScopeRef.current;
      const ownsComposer = () =>
        chatViewMountedRef.current &&
        activeThreadKeyRef.current === activeThreadKey &&
        composerSendScopeRef.current === sendScope;
      sendInFlightRef.current = true;
      beginLocalDispatch({ preparingWorktree: false });
      setThreadError(activeThread.id, null);
      if (interruption === null) {
        prepareTimelineForSend(messageId);
        setOptimisticUserMessages((existing) => [
          ...existing,
          {
            id: messageId,
            role: "user",
            text: messageText,
            turnId: null,
            createdAt,
            updatedAt: createdAt,
            streaming: false,
          },
        ]);
      }

      const startResult = await startThreadTurn({
        environmentId,
        input: {
          commandId: CommandId.make(`automated-chat-turn:${messageId}`),
          threadId: activeThread.id,
          message: {
            messageId,
            role: "user",
            text: messageText,
            attachments: [],
          },
          modelSelection,
          titleSeed: activeThread.title,
          runtimeMode,
          interactionMode,
          ...(options?.sourceProposedPlanId === undefined
            ? {}
            : {
                sourceProposedPlan: {
                  threadId: activeThread.id,
                  planId: options.sourceProposedPlanId,
                },
              }),
          createdAt,
        },
      });
      if (ownsComposer()) {
        sendInFlightRef.current = false;
        resetLocalDispatch();
      }
      if (startResult._tag === "Success") {
        return;
      }

      setOptimisticUserMessages((existing) =>
        existing.filter((message) => message.id !== messageId),
      );
      if (isAtomCommandInterrupted(startResult)) {
        throw new Error("The chat command was interrupted.");
      }
      const cause = squashAtomCommandFailure(startResult);
      throw cause instanceof Error ? cause : new Error("Failed to start the provider turn.");
    },
    [
      activeThread,
      activeThreadKey,
      appliedInteractionMode,
      beginLocalDispatch,
      environmentId,
      interactionMode,
      isServerThread,
      prepareTimelineForSend,
      resetLocalDispatch,
      runtimeMode,
      setThreadError,
      startThreadTurn,
      backgroundInterruptionFor,
    ],
  );

  const applyComposerSettingsNow = useCallback(
    (description: string) => {
      if (isApplyingComposerSettings) return;
      setIsApplyingComposerSettings(true);
      // Applying Build or Agent tells the agent to "continue the current task",
      // which with a plan waiting means building it - the documented way to
      // apply a plan besides Implement - so the turn carries that plan.
      const appliesWaitingPlan = interactionMode !== "plan" && activeProposedPlan !== null;
      void sendAutomatedConversationTurn(buildSettingsUpdatePrompt(description), {
        preserveExactText: true,
        ...(appliesWaitingPlan ? { sourceProposedPlanId: activeProposedPlan.id } : {}),
      })
        .catch((error: unknown) => {
          const message =
            error instanceof Error ? error.message : "Failed to apply conversation settings.";
          if (activeThread) setThreadError(activeThread.id, message);
        })
        .finally(() => setIsApplyingComposerSettings(false));
    },
    [
      activeProposedPlan,
      activeThread,
      interactionMode,
      isApplyingComposerSettings,
      sendAutomatedConversationTurn,
      setThreadError,
    ],
  );
  const onApplyComposerSettings = useCallback(
    (description: string) => {
      if (isApplyingComposerSettings) return;
      const nextSelection = composerRef.current?.getSendContext().selectedModelSelection;
      if (
        activeServerThread &&
        nextSelection &&
        (activeServerThread.modelSelection.instanceId !== nextSelection.instanceId ||
          activeServerThread.modelSelection.model !== nextSelection.model ||
          (activeServerThread.session?.providerInstanceId != null &&
            activeServerThread.session.providerInstanceId !== nextSelection.instanceId))
      ) {
        const candidates = findUsageLockedSwitchCandidates(activeServerThread, nextSelection);
        if (candidates.length > 0) {
          setPendingUsageLockedSwitch({
            targetModelName: describeModelSelectionName(nextSelection),
            threads: candidates,
            mode: "before-switch",
            applyThisChat: () => applyComposerSettingsNow(description),
          });
          return;
        }
      }
      applyComposerSettingsNow(description);
    },
    [
      activeServerThread,
      applyComposerSettingsNow,
      describeModelSelectionName,
      findUsageLockedSwitchCandidates,
      isApplyingComposerSettings,
    ],
  );

  const resumableSessionFailure = canResumeFailedThreadSession(activeThread);
  const onResumeIncompleteTurn = useCallback(
    (modelSelection?: ModelSelection) => {
      if (
        !activeThread ||
        (resumableAssistantMessageId === null &&
          resumableRuntimeErrorActivityId === null &&
          !resumableSessionFailure) ||
        isWorking ||
        activeEnvironmentUnavailable ||
        resumeIncompleteTurnInFlightRef.current ||
        sendInFlightRef.current
      ) {
        return;
      }

      setIsResumeIncompleteTurnBusy(true);
      void runResumeIncompleteTurn({
        inFlightRef: resumeIncompleteTurnInFlightRef,
        send: (message) =>
          sendAutomatedConversationTurn(message, {
            preserveExactText: true,
            ...(modelSelection === undefined ? {} : { modelSelection }),
          }),
      })
        .catch((error: unknown) => {
          const message =
            error instanceof Error ? error.message : "Failed to resume the incomplete response.";
          setThreadError(activeThread.id, message);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Could not resume response",
              description: message,
            }),
          );
        })
        .finally(() => {
          setIsResumeIncompleteTurnBusy(false);
        });
    },
    [
      activeThread,
      activeEnvironmentUnavailable,
      isWorking,
      resumableAssistantMessageId,
      resumableRuntimeErrorActivityId,
      resumableSessionFailure,
      sendAutomatedConversationTurn,
      setThreadError,
    ],
  );

  const {
    threadPause,
    pausedInstanceId,
    pausedModel,
    pausedProviderIsClaude,
    onResumePausedClicked,
    switchPausedThreadModel,
    switchPausedThreadAccount,
  } = useChatPausedThreadCard({
    environmentId,
    routeThreadKey,
    isServerThread,
    activeThread,
    activeServerThread,
    composerDraftTarget,
    threadActivities,
    providerStatuses,
    settings,
    canResumeTogether,
    resumableSessionFailure,
    activeProviderAuthenticationPaused,
    dismissedServerError: dismissedServerErrorsByThreadKey[routeThreadKey] ?? null,
    unsentMessageId: unsentMessage?.messageId ?? null,
    composerRef,
    requestProviderAccountSwitch,
    onResumeIncompleteTurn,
    sendUnsentMessageAgain,
    updateThreadMetadata,
    setComposerDraftModelSelection,
    setPendingUsageLockedSwitch,
    describeModelSelectionName,
    findUsageLockedSwitchCandidates,
    resumeOthersBehindThisChat,
  });

  useEffect(() => {
    const waiter = compactionCompletionWaiterRef.current;
    if (!waiter || waiter.settled) return;
    if (!activeThreadKey || activeThreadKey !== waiter.threadKey) {
      waiter.settled = true;
      waiter.reject(new Error("The active thread changed before compaction completed."));
      return;
    }
    if (
      contextCompactionActivityCount > waiter.baselineActivityCount &&
      latestTurnSettled &&
      phase !== "running"
    ) {
      waiter.settled = true;
      waiter.resolve();
      return;
    }
    if (
      activeLatestTurn?.turnId !== waiter.baselineTurnId &&
      latestTurnSettled &&
      phase !== "running" &&
      contextCompactionActivityCount === waiter.baselineActivityCount
    ) {
      waiter.settled = true;
      waiter.reject(
        new Error("The provider finished without confirming that context was compacted."),
      );
    }
  }, [
    activeLatestTurn?.turnId,
    activeThreadKey,
    contextCompactionActivityCount,
    latestTurnSettled,
    phase,
  ]);

  const onCompactAndContinue = useCallback(() => {
    if (
      compactAndContinueInFlightRef.current ||
      !activeThread ||
      !activeThreadKey ||
      isWorking ||
      !latestTurnSettled
    ) {
      return;
    }

    compactAndContinueInFlightRef.current = true;
    setIsCompactAndContinueBusy(true);
    const completion = new Promise<void>((resolve, reject) => {
      compactionCompletionWaiterRef.current = {
        threadKey: activeThreadKey,
        baselineActivityCount: contextCompactionActivityCount,
        baselineTurnId: activeLatestTurn?.turnId ?? null,
        settled: false,
        resolve,
        reject,
      };
    });

    void runCompactAndContinue({
      onStageChange: setCompactionOperationStage,
      startCompaction: () =>
        sendAutomatedConversationTurn("/compact", { rawProviderCommand: true }),
      awaitCompactionComplete: () => completion,
      sendContinuation: () =>
        sendAutomatedConversationTurn(
          "Continue the conversation from where you left off after compacting the context.",
        ),
    })
      .catch((error: unknown) => {
        const message =
          error instanceof Error ? error.message : "Failed to compact and continue this thread.";
        setThreadError(activeThread.id, message);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Could not compact and continue",
            description: message,
          }),
        );
      })
      .finally(() => {
        compactionCompletionWaiterRef.current = null;
        compactAndContinueInFlightRef.current = false;
        setIsCompactAndContinueBusy(false);
        setCompactionOperationStage(null);
      });
  }, [
    activeLatestTurn?.turnId,
    activeThread,
    activeThreadKey,
    contextCompactionActivityCount,
    isWorking,
    latestTurnSettled,
    sendAutomatedConversationTurn,
    setThreadError,
  ]);

  const onInterrupt = async () => {
    if (!activeThread || !activeThreadKey || isInterrupting) return;
    setInterruptRequestedThreadKey(activeThreadKey);
    // Stop is a hard cancel of this turn — clear a sticky provider error so a
    // fallback/unavailable banner cannot keep the thread looking broken while
    // the harness is being killed.
    setThreadError(activeThread.id, null);
    const result = await interruptThreadTurn({
      environmentId,
      input: buildThreadTurnInterruptInput(activeThread),
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      setInterruptRequestedThreadKey(null);
      const error = squashAtomCommandFailure(result);
      setThreadError(
        activeThread.id,
        error instanceof Error ? error.message : "Failed to interrupt the current turn.",
      );
    }
  };

  const navigateToThread = useCallback(
    (params: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId }) =>
      navigate({
        to: "/$environmentId/$threadId",
        params,
      }),
    [navigate],
  );
  const { onImplementProposedPlan, onImplementPlanInNewThread, onImplementTimelinePlan } =
    useChatPlanActions({
      environmentId,
      activeThread,
      activeThreadRef,
      activeThreadKey,
      activeThreadKeyRef,
      activeThreadBranch,
      activeProject,
      activeProposedPlan,
      isServerThread,
      isSendBusy,
      isConnecting,
      activeEnvironmentUnavailable,
      runtimeMode,
      interactionMode,
      autoOpenPlanSidebar,
      chatViewMountedRef,
      composerSendScopeRef,
      sendInFlightRef,
      composerRef,
      planSidebarDismissedForTurnRef,
      planSidebarOpenOnNextThreadRef,
      beginLocalDispatch,
      resetLocalDispatch,
      setThreadError,
      prepareTimelineForSend,
      setOptimisticUserMessages,
      setComposerDraftInteractionMode,
      startThreadTurn,
      createThread,
      deleteThread,
      navigateToThread,
    });

  const updateEnvironmentSettings = useUpdateEnvironmentSettings(environmentId);
  const [addedClaudeAccountId, setAddedClaudeAccountId] = useState<ProviderInstanceId | null>(null);
  const addClaudeAccount = useCallback(() => {
    if (addedClaudeAccountId !== null) return;
    const { instanceId, config } = nextClaudeAccountInstance([
      ...Object.keys(settings.providerInstances ?? {}),
      ...providerStatuses.map((provider) => provider.instanceId),
    ]);
    updateEnvironmentSettings({
      providerInstances: { ...settings.providerInstances, [instanceId]: config },
    });
    setAddedClaudeAccountId(instanceId);
  }, [
    addedClaudeAccountId,
    providerStatuses,
    settings.providerInstances,
    updateEnvironmentSettings,
  ]);
  // Login needs the server to have built the new instance first.
  useEffect(() => {
    if (
      addedClaudeAccountId === null ||
      !providerStatuses.some((provider) => provider.instanceId === addedClaudeAccountId)
    ) {
      return;
    }
    setAddedClaudeAccountId(null);
    newClaudeAccountLoginRef.current = addedClaudeAccountId;
    void beginProviderAccountSwitch(addedClaudeAccountId);
  }, [addedClaudeAccountId, beginProviderAccountSwitch, providerStatuses]);

  const removeClaudeAccount = useCallback(
    (instanceId: ProviderInstanceId) => {
      if (instanceId === "claudeAgent" || !settings.providerInstances?.[instanceId]) return;
      const { [instanceId]: _removed, ...rest } = settings.providerInstances;
      updateEnvironmentSettings({ providerInstances: rest });
    },
    [settings.providerInstances, updateEnvironmentSettings],
  );
  const manageProviderAccounts = useCallback(() => {
    void navigate({ to: "/settings/providers" });
  }, [navigate]);

  const onProviderModelSelect = useCallback(
    (instanceId: ProviderInstanceId, model: string) => {
      if (!activeThread) return;
      // Look up the configured instance so model normalization and custom
      // model lookup stay scoped to that exact instance. Unknown instance ids
      // are rejected by returning early; the server remains authoritative too.
      const entry = providerStatuses.find((snapshot) => snapshot.instanceId === instanceId);
      const resolvedDriverKind = entry?.driver ?? null;
      if (
        lockedProvider !== null &&
        resolvedDriverKind !== null &&
        resolvedDriverKind !== lockedProvider
      ) {
        scheduleComposerFocus();
        return;
      }
      if (lockedProvider !== null && activeThread.session?.providerInstanceId) {
        const currentEntry = providerStatuses.find(
          (snapshot) => snapshot.instanceId === activeThread.session?.providerInstanceId,
        );
        if (
          currentEntry?.continuation?.groupKey &&
          entry?.continuation?.groupKey &&
          currentEntry.continuation.groupKey !== entry.continuation.groupKey
        ) {
          scheduleComposerFocus();
          return;
        }
      }
      const resolvedModel = resolveAppModelSelectionForInstance(
        instanceId,
        settings,
        providerStatuses,
        model,
      );
      if (!resolvedModel) {
        scheduleComposerFocus();
        return;
      }
      const currentSelection =
        composerRef.current?.getSendContext().selectedModelSelection ?? activeThread.modelSelection;
      const savedSelection = useComposerDraftStore.getState().getComposerDraft(composerDraftTarget)
        ?.modelSelectionByProvider[instanceId];
      const nextModelSelection = selectAppModelWithHighEffort(
        currentSelection,
        {
          instanceId,
          model: resolvedModel,
          ...(savedSelection?.options
            ? { options: savedSelection.options }
            : currentSelection.instanceId === instanceId && currentSelection.options
              ? { options: currentSelection.options }
              : {}),
        },
        providerStatuses,
      );
      const modelChanged =
        activeThread.modelSelection.instanceId !== nextModelSelection.instanceId ||
        activeThread.modelSelection.model !== nextModelSelection.model;
      if (modelChanged && providerTasks.length > 0) {
        // These rows belong to the provider state we are leaving. The task
        // dismissal store revives any genuinely live task as soon as it emits
        // an event newer than this dismissal, while a dead runtime ghost stays
        // gone instead of repopulating every time the user switches models.
        dismissProviderTasks(providerTasks.map((task) => task.taskId));
      }
      setComposerDraftModelSelection(composerDraftTarget, nextModelSelection, {
        replaceOptions: true,
      });
      // Keep the pick in the composer until Apply, Send, or Resume persists
      // it. Saving metadata here hid Apply before the running agent switched.
      if (persistComposerModelDefaults) {
        setStickyComposerModelSelection(nextModelSelection);
      }
      scheduleComposerFocus();
    },
    [
      activeThread,
      composerDraftTarget,
      dismissProviderTasks,
      persistComposerModelDefaults,
      providerTasks,
      lockedProvider,
      scheduleComposerFocus,
      setComposerDraftModelSelection,
      setStickyComposerModelSelection,
      providerStatuses,
      settings,
    ],
  );

  /**
   * Claude's account list for the paused card and the usage card: the same
   * panel the composer's account button opens, with that place's own way of
   * using the picked account.
   */
  const renderClaudeAccounts = useCallback(
    (options: {
      readonly activeInstanceId: ProviderInstanceId | null;
      readonly activeModel: string | null;
      readonly onUseAccount: (instanceId: ProviderInstanceId, model: string) => void;
      readonly onSwitchUser: (instanceId: ProviderInstanceId) => void;
      readonly close: () => void;
    }) => (
      <ClaudeAccountsPanel
        providers={providerStatuses}
        activeInstanceId={options.activeInstanceId}
        activeSwitch={providerAccountSwitch}
        environmentId={environmentId}
        {...(options.activeModel ? { activeModel: options.activeModel } : {})}
        onUseAccount={options.onUseAccount}
        onSwitchUser={options.onSwitchUser}
        onSignInAccount={(instanceId) => void beginProviderAccountSwitch(instanceId)}
        onAddAccount={addClaudeAccount}
        onRemoveAccount={removeClaudeAccount}
        onManageAccounts={manageProviderAccounts}
        onShowAccountSwitch={showProviderAccountSwitch}
        close={options.close}
      />
    ),
    [
      addClaudeAccount,
      beginProviderAccountSwitch,
      environmentId,
      manageProviderAccounts,
      providerAccountSwitch,
      providerStatuses,
      removeClaudeAccount,
      showProviderAccountSwitch,
    ],
  );
  const renderUsageClaudeAccounts = useCallback(
    (_provider: ServerProvider, close: () => void) =>
      renderClaudeAccounts({
        activeInstanceId: providerUsageModelSelection?.instanceId ?? null,
        activeModel: providerUsageModelSelection?.model ?? null,
        onUseAccount: onProviderModelSelect,
        onSwitchUser: requestProviderAccountSwitch,
        close,
      }),
    [
      onProviderModelSelect,
      providerUsageModelSelection,
      renderClaudeAccounts,
      requestProviderAccountSwitch,
    ],
  );
  // The first sign-in of an account added from the composer decides what
  // happens to it: signed in, this chat uses it; cancelled, it was never
  // wanted and leaves the list. A failure keeps it so "Try again" still works.
  useEffect(() => {
    const instanceId = newClaudeAccountLoginRef.current;
    if (instanceId === null || providerAccountSwitch?.instanceId !== instanceId) return;
    if (providerAccountSwitch.status === "cancelled") {
      newClaudeAccountLoginRef.current = null;
      removeClaudeAccount(instanceId);
      // Its panel would only describe a login that no longer exists.
      clearProviderAccountSwitchState(providerAccountSwitch.id);
      return;
    }
    if (providerAccountSwitch.status !== "succeeded") return;
    const account = providerStatuses.find((provider) => provider.instanceId === instanceId);
    if (account === undefined || account.models.length === 0) return;
    newClaudeAccountLoginRef.current = null;
    const wanted = providerUsageModelSelection?.model;
    const model =
      account.models.find((candidate) => candidate.slug === wanted)?.slug ??
      account.models.find((candidate) => candidate.isDefault === true)?.slug ??
      account.models[0]?.slug;
    if (model !== undefined) onProviderModelSelect(instanceId, model);
  }, [
    clearProviderAccountSwitchState,
    onProviderModelSelect,
    providerAccountSwitch,
    providerStatuses,
    providerUsageModelSelection?.model,
    removeClaudeAccount,
  ]);

  // Assisted "Initialize Git" is raised from the chat header, which cannot send
  // a turn itself. It queues the prompt plus the provider the user picked; this
  // applies that provider, then sends once the composer reports it as active.
  // Two passes are required — the send reads the composer's live context, which
  // still holds the previous selection during the render that changes it.
  const gitInitRequest = useGitInitRequestStore((state) => state.request);
  const clearGitInitRequest = useGitInitRequestStore((state) => state.clearRequest);
  useEffect(() => {
    if (gitInitRequest === null) return;
    if (!activeThread || !isServerThread) return;

    const sendCtx = composerRef.current?.getSendContext();
    if (
      !isGitInitRequestReady({
        request: gitInitRequest,
        activeInstanceId: sendCtx?.selectedModelSelection?.instanceId ?? null,
        activeModel: sendCtx?.selectedModelSelection?.model ?? null,
      })
    ) {
      onProviderModelSelect(gitInitRequest.instanceId, gitInitRequest.model);
      return;
    }
    if (sendInFlightRef.current || isSendBusy) return;

    const prompt = gitInitRequest.prompt;
    clearGitInitRequest();
    void sendAutomatedConversationTurn(prompt, { preserveExactText: true }).catch(
      (error: unknown) => {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Could not start repository setup",
            description: error instanceof Error ? error.message : "The turn could not be started.",
          }),
        );
      },
    );
  }, [
    activeThread,
    clearGitInitRequest,
    gitInitRequest,
    isSendBusy,
    isServerThread,
    onProviderModelSelect,
    sendAutomatedConversationTurn,
  ]);

  const onEnvModeChange = useCallback(
    (mode: DraftThreadEnvMode) => {
      if (canOverrideServerThreadEnvMode) {
        setPendingServerThreadEnvMode(mode);
        scheduleComposerFocus();
        return;
      }
      if (isLocalDraftThread) {
        setDraftThreadContext(composerDraftTarget, {
          envMode: mode,
          startFromOrigin: resolveNewDraftStartFromOrigin({
            envMode: mode,
            newWorktreesStartFromOrigin: primaryServerSettings.newWorktreesStartFromOrigin,
          }),
          ...(mode === "worktree" && draftThread?.worktreePath ? { worktreePath: null } : {}),
        });
      }
      scheduleComposerFocus();
    },
    [
      canOverrideServerThreadEnvMode,
      composerDraftTarget,
      draftThread?.worktreePath,
      isLocalDraftThread,
      primaryServerSettings.newWorktreesStartFromOrigin,
      setPendingServerThreadEnvMode,
      scheduleComposerFocus,
      setDraftThreadContext,
    ],
  );

  const onStartFromOriginChange = (nextStartFromOrigin: boolean) => {
    if (canOverrideServerThreadEnvMode && activeThread) {
      setPendingServerThreadStartFromOriginByThreadId((current) =>
        current[activeThread.id] === nextStartFromOrigin
          ? current
          : { ...current, [activeThread.id]: nextStartFromOrigin },
      );
      return;
    }
    if (isLocalDraftThread) {
      setDraftThreadContext(composerDraftTarget, {
        startFromOrigin: nextStartFromOrigin,
      });
    }
  };

  useLayoutEffect(() => {
    currentImageDraftTarget.current = composerDraftTarget;
  }, [composerDraftTarget]);
  const onExpandTimelineImage = useCallback((preview: ExpandedImagePreview) => {
    expandedImageDraftTarget.current = currentImageDraftTarget.current;
    chatAuxDialogsRef.current?.openExpandedImage(preview);
  }, []);
  const applyImageMarkup = useCallback(
    async (file: File, feedback: string, action: ImageMarkupAction) => {
      const target = expandedImageDraftTarget.current;
      if (target === null) throw new Error("This chat draft is unavailable.");
      const id = randomUUID();
      const image = {
        id,
        type: "image" as const,
        name: file.name,
        mimeType: file.type,
        sizeBytes: file.size,
        file,
      };
      if (action === "send") {
        const prompt = feedback.trim();
        if (prompt.length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS) {
          throw new Error("Shorten the prompt before sending this image.");
        }
        const current = currentImageDraftTarget.current;
        const sameChat =
          typeof target === "string" || typeof current === "string"
            ? target === current
            : scopedThreadKey(target) === scopedThreadKey(current);
        if (!sameChat) throw new Error("Reopen the image in its chat to send it.");
        const previewUrl = URL.createObjectURL(file);
        try {
          const sent = await onSendRef.current(undefined, undefined, {
            imageMarkup: { image: { ...image, previewUrl }, prompt },
          });
          if (!sent)
            throw new Error("The chat could not send this image. Your edit is still here.");
        } finally {
          URL.revokeObjectURL(previewUrl);
        }
        return;
      }
      const store = useComposerDraftStore.getState();
      const draft = store.getComposerDraft(target);
      if ((draft?.images.length ?? 0) >= PROVIDER_SEND_TURN_MAX_ATTACHMENTS) {
        throw new Error("Remove an attachment from this draft before adding another.");
      }
      const sameAttachmentKey = draft?.images.some(
        (attachment) =>
          attachment.name === file.name &&
          attachment.sizeBytes === file.size &&
          attachment.mimeType === file.type,
      );
      const name = sameAttachmentKey
        ? file.name.replace(/\.[^.]+$/u, (ext) => `-${id.slice(0, 8)}${ext}`)
        : file.name;
      store.addImage(target, { ...image, name, previewUrl: URL.createObjectURL(file) });
      if (feedback.trim()) {
        store.setPrompt(target, appendImageFeedback(draft?.prompt ?? "", feedback));
      }
    },
    [],
  );
  // The timeline's row context is memoized, and these handlers close over the
  // thread, which is a new object on every streamed update. The rows get
  // stable wrappers that call the current handler at call time. The refs are
  // written at commit, not during render: navigation renders in a transition
  // and this view is reused across threads, so a render React discards must
  // not point the rows on screen at another thread's handlers.
  const timelineThreadHandlersRef = useRef({ onCompactAndContinue, onResumeIncompleteTurn });
  const openTurnDiffTargetRef = useRef({ activeThreadRef, isServerThread, onDiffPanelOpen });
  useLayoutEffect(() => {
    timelineThreadHandlersRef.current = { onCompactAndContinue, onResumeIncompleteTurn };
    openTurnDiffTargetRef.current = { activeThreadRef, isServerThread, onDiffPanelOpen };
  });
  const onTimelineCompactAndContinue = useCallback(
    () => timelineThreadHandlersRef.current.onCompactAndContinue(),
    [],
  );
  const onTimelineResumeIncompleteTurn = useCallback(
    () => timelineThreadHandlersRef.current.onResumeIncompleteTurn(),
    [],
  );
  const onOpenTurnDiff = useCallback((turnId: TurnId, filePath?: string) => {
    const target = openTurnDiffTargetRef.current;
    if (!target.isServerThread || !target.activeThreadRef) return;
    useDiffPanelStore.getState().selectTurn(target.activeThreadRef, turnId, filePath);
    useRightPanelStore.getState().open(target.activeThreadRef, "diff");
    target.onDiffPanelOpen?.();
  }, []);
  // Both the Map and the revert handler are read from refs at call-time so
  // the callback reference is fully stable and never busts context identity.
  const revertTurnCountRef = useRef(revertTurnCountByUserMessageId);
  const onRevertToTurnCountRef = useRef(onRevertToTurnCount);
  useLayoutEffect(() => {
    revertTurnCountRef.current = revertTurnCountByUserMessageId;
    onRevertToTurnCountRef.current = onRevertToTurnCount;
  }, [onRevertToTurnCount, revertTurnCountByUserMessageId]);
  const onRevertUserMessage = useCallback((messageId: MessageId) => {
    const targetTurnCount = revertTurnCountRef.current.get(messageId);
    if (typeof targetTurnCount !== "number") {
      return;
    }
    void onRevertToTurnCountRef.current(targetTurnCount);
  }, []);
  const onDeleteMessage = useCallback((messageId: MessageId) => {
    chatAuxDialogsRef.current?.openDeleteMessage(messageId);
  }, []);
  const onEditUserMessageImpl = async (input: {
    readonly messageId: MessageId;
    readonly originalText: string;
    readonly editedText: string;
  }): Promise<boolean> => {
    if (!activeThread || !isServerThread) return false;
    if (
      activeProviderAuthenticationPaused ||
      isSendBusy ||
      isConnecting ||
      (activeEnvironmentUnavailable && !canQueueLocalMessage) ||
      sendInFlightRef.current
    ) {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: "Edit not sent",
          description: "Wait for the current send or connection state to settle, then try again.",
        }),
      );
      return false;
    }
    const editedTrimmed = input.editedText.trim();
    if (editedTrimmed.length === 0 || editedTrimmed === input.originalText.trim()) {
      return false;
    }
    const sendCtx = composerRef.current?.getSendContext();
    const editModelSelection = sendCtx?.selectedModelSelection ?? activeThread.modelSelection;
    const editPrompt = formatEditedMessagePrompt({
      originalText: input.originalText,
      editedText: editedTrimmed,
    });
    const outgoingText = sendCtx
      ? formatOutgoingPrompt({
          provider: sendCtx.selectedProvider,
          model: sendCtx.selectedModel,
          models: sendCtx.selectedProviderModels,
          effort: sendCtx.selectedPromptEffort,
          text: editPrompt,
        })
      : editPrompt;

    const editInterruption = backgroundInterruptionFor(editModelSelection, outgoingText);
    const holdEdit = editInterruption !== null;
    const baseEditMessageId = makeEditedMessageId(input.messageId, newMessageId());
    const editMessageId = MessageId.make(
      editInterruption
        ? backgroundHeldMessageId(baseEditMessageId, editInterruption)
        : baseEditMessageId,
    );
    const createdAt = new Date().toISOString();
    sendInFlightRef.current = true;
    try {
      if (!holdEdit) {
        prepareTimelineForSend(editMessageId);
      }
      setThreadError(activeThread.id, null);
      const result = await startThreadTurn({
        environmentId,
        input: {
          ...(holdEdit ? { commandId: CommandId.make(`queue:${editMessageId}`) } : {}),
          threadId: activeThread.id,
          message: {
            messageId: editMessageId,
            role: "user",
            text: outgoingText,
            attachments: [],
          },
          modelSelection: editModelSelection,
          runtimeMode,
          interactionMode,
          createdAt,
        },
      });
      if (result._tag === "Failure") {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Could not send edit",
            description: error instanceof Error ? error.message : "Try again.",
          }),
        );
        return false;
      }
      return true;
    } finally {
      sendInFlightRef.current = false;
    }
  };
  const onEditUserMessageImplRef = useRef(onEditUserMessageImpl);
  useLayoutEffect(() => {
    onEditUserMessageImplRef.current = onEditUserMessageImpl;
  });
  const onEditUserMessage = useCallback(
    (input: {
      readonly messageId: MessageId;
      readonly originalText: string;
      readonly editedText: string;
    }) => onEditUserMessageImplRef.current(input),
    [],
  );

  const {
    activeShipItCta,
    shipItRocketLaunch,
    dismissShipItCta,
    onConfirmShipIt,
    handleShipItRocketComplete,
  } = useChatShipIt({
    environmentId,
    activeThread,
    activeThreadKey,
    activeThreadKeyRef,
    isServerThread,
    threadSyncPhase,
    threadActivities,
    recoveredSendMessages,
    activeProviderAuthenticationPaused,
    isSendBusy,
    isConnecting,
    activeEnvironmentUnavailable,
    canQueueLocalMessage,
    runtimeMode,
    interactionMode,
    sendInFlightRef,
    composerRef,
    backgroundInterruptionFor,
    prepareTimelineForSend,
    setThreadError,
    startThreadTurn,
  });
  const transcriptionOwnerKeyRef = useRef(transcriptionOwnerKey);
  useLayoutEffect(() => {
    transcriptionOwnerKeyRef.current = transcriptionOwnerKey;
  }, [transcriptionOwnerKey]);
  const onReplyToMessage = useCallback((text: string) => {
    const quoted = truncateReplyQuote(text);
    if (quoted.length === 0) return;
    useComposerQuoteStore.getState().requestQuote(quoted, transcriptionOwnerKeyRef.current);
  }, []);

  const handleTimelineInitialSettle = useCallback(() => {
    onChatTransitionSettle(routeThreadKey);
  }, [onChatTransitionSettle, routeThreadKey]);

  const activeEnvironmentCannotSync =
    activeEnvironment !== null &&
    (activeEnvironmentConnectionPhase === "offline" ||
      activeEnvironmentConnectionPhase === "error" ||
      (activeEnvironmentConnectionPhase === "available" &&
        routeServerThreadStatus !== "synchronizing"));
  const serverThreadDataReady =
    routeKind !== "server" ||
    activeEnvironmentCannotSync ||
    routeServerThreadStatus === "deleted" ||
    (routeServerThreadDetail !== null && routeServerThreadStatus === "live");
  const canSettleInitialChatLoad =
    (chatTransitionPhase === "blank" || chatTransitionPhase === "loading-indicator") &&
    serverThreadDataReady;

  useEffect(() => {
    if (chatTransitionPhase !== "blank" && chatTransitionPhase !== "loading-indicator") {
      return;
    }
    if (routeKind === "server" && routeServerThreadStatus === "deleted") {
      onChatTransitionSettle(routeThreadKey);
      return;
    }
    if (!activeThread) {
      return;
    }
    if (
      isDraftHeroState ||
      terminalMainSurfaceActive ||
      rightPanelMaximized ||
      (activeEnvironmentCannotSync && routeServerThreadDetail === null)
    ) {
      onChatTransitionSettle(routeThreadKey);
    }
  }, [
    activeEnvironmentCannotSync,
    activeThread,
    chatTransitionPhase,
    isDraftHeroState,
    onChatTransitionSettle,
    rightPanelMaximized,
    routeKind,
    routeServerThreadDetail,
    routeServerThreadStatus,
    routeThreadKey,
    terminalMainSurfaceActive,
  ]);

  const awaitingBootstrap = props.routeKind === "server" && props.awaitingBootstrap === true;

  return {
    composerBannerItems,
    handleSwitchCheckoutToThread,
    rightPanelTerminalOpen,
    onRevertToTurnCount,
    promoteNextQueuedGrokMessage,
    promoteQueuedMessagesNow,
    canResumeTogether,
    pendingUsageLockedSwitch,
    setPendingUsageLockedSwitch,
    describeModelSelectionName,
    findUsageLockedSwitchCandidates,
    resumeOthersBehindThisChat,
    resumeUsageLockedChoices,
    onSend,
    onSendRef,
    sendAwayVoiceTranscriptRef,
    sendAutomatedConversationTurn,
    applyComposerSettingsNow,
    onApplyComposerSettings,
    resumableSessionFailure,
    onResumeIncompleteTurn,
    threadPause,
    pausedInstanceId,
    pausedModel,
    pausedProviderIsClaude,
    onResumePausedClicked,
    switchPausedThreadModel,
    switchPausedThreadAccount,
    onCompactAndContinue,
    onInterrupt,
    navigateToThread,
    onImplementProposedPlan,
    onImplementPlanInNewThread,
    onImplementTimelinePlan,
    updateEnvironmentSettings,
    addedClaudeAccountId,
    setAddedClaudeAccountId,
    addClaudeAccount,
    removeClaudeAccount,
    manageProviderAccounts,
    onProviderModelSelect,
    renderClaudeAccounts,
    renderUsageClaudeAccounts,
    gitInitRequest,
    clearGitInitRequest,
    onEnvModeChange,
    onStartFromOriginChange,
    onExpandTimelineImage,
    applyImageMarkup,
    timelineThreadHandlersRef,
    openTurnDiffTargetRef,
    onTimelineCompactAndContinue,
    onTimelineResumeIncompleteTurn,
    onOpenTurnDiff,
    revertTurnCountRef,
    onRevertToTurnCountRef,
    onRevertUserMessage,
    onDeleteMessage,
    onEditUserMessageImpl,
    onEditUserMessageImplRef,
    onEditUserMessage,
    activeShipItCta,
    shipItRocketLaunch,
    dismissShipItCta,
    onConfirmShipIt,
    handleShipItRocketComplete,
    transcriptionOwnerKeyRef,
    onReplyToMessage,
    handleTimelineInitialSettle,
    activeEnvironmentCannotSync,
    serverThreadDataReady,
    canSettleInitialChatLoad,
    awaitingBootstrap,
  };
}

export type ChatViewActions = ReturnType<typeof useChatViewActions>;
