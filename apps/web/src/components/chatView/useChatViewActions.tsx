import { type EnvironmentId, type ProviderInstanceId, type ThreadId } from "@t3tools/contracts";
import { useCallback, useEffect, useState } from "react";

import { useChatParkedAndBranchBanners } from "../chat/useChatParkedAndBranchBanners";
import {
  useChatPausedThreadCard,
  useChatUsageLockedBulkResume,
} from "../chat/useChatPausedThreadRecovery";
import { useChatPlanActions } from "../chat/useChatPlanActions";
import { useChatShipIt } from "../chat/useChatShipIt";
import { type ChatViewContentProps } from "./chatViewTypes";
import { useChatViewProviderAccountActions } from "./useChatViewProviderAccountActions";
import type { ChatViewRightPanel } from "./useChatViewRightPanel";
import { useChatViewSendActions } from "./useChatViewSendActions";
import { useChatViewShortcutsAndTerminalEffects } from "./useChatViewShortcutsAndTerminalEffects";
import type { ChatViewThreadState } from "./useChatViewThreadState";
import type { ChatViewTimelineState } from "./useChatViewTimelineState";
import { useChatViewTurnLifecycleActions } from "./useChatViewTurnLifecycleActions";

export function useChatViewActions(
  props: ChatViewContentProps,
  threadState: ChatViewThreadState,
  timelineState: ChatViewTimelineState,
  rightPanel: ChatViewRightPanel,
) {
  const {
    environmentId,
    routeKind,
    chatTransitionPhase,
    onChatTransitionSettle,
    routeServerThreadDetail,
    routeServerThreadStatus,
    threadSyncPhase,
    routeThreadKey,
    createThread,
    deleteThread,
    updateThreadMetadata,
    startThreadTurn,
    composerDraftTarget,
    serverThread,
    activeServerThread,
    autoOpenPlanSidebar,
    navigate,
    setComposerDraftModelSelection,
    setComposerDraftInteractionMode,
    composerRef,
    setOptimisticUserMessages,
    dismissedServerErrorsByThreadKey,
    isConnecting,
    planSidebarDismissedForTurnRef,
    planSidebarOpenOnNextThreadRef,
    sendInFlightRef,
    composerSendScopeRef,
    terminalMainSurfaceActive,
    isServerThread,
    activeThread,
    activeThreadKey,
    activeThreadKeyRef,
    chatViewMountedRef,
    activeEnvironment,
    activeProviderAuthenticationPaused,
    runtimeMode,
    interactionMode,
    activeThreadRef,
    rightPanelMaximized,
    activeProject,
    recoveredSendMessages,
    activeEnvironmentConnectionPhase,
    activeEnvironmentUnavailable,
    canQueueLocalMessage,
    serverConfig,
    systemComposerBannerItems,
    providerStatuses,
  } = threadState;
  const {
    threadActivities,
    activeProposedPlan,
    beginLocalDispatch,
    resetLocalDispatch,
    isSendBusy,
    backgroundInterruptionFor,
    unsentMessage,
    sendUnsentMessageAgain,
    isDraftHeroState,
    gitStatusQuery,
    requestProviderAccountSwitch,
    activeProjectCwd,
    setThreadError,
  } = timelineState;
  const {
    scheduleComposerFocus,
    prepareTimelineForSend,
    activeThreadBranch,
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

  const { rightPanelTerminalOpen } = useChatViewShortcutsAndTerminalEffects(
    threadState,
    timelineState,
    rightPanel,
  );

  const canResumeTogether = serverConfig?.environment.capabilities.pausedThreadBulkResume === true;
  const usageLockedBulkResume = useChatUsageLockedBulkResume({
    environmentId,
    activeThreadKey,
    activeServerThread,
    providerStatuses,
    setComposerDraftModelSelection,
  });
  const {
    pendingUsageLockedSwitch,
    setPendingUsageLockedSwitch,
    describeModelSelectionName,
    findUsageLockedSwitchCandidates,
    resumeOthersBehindThisChat,
    resumeUsageLockedChoices,
    applySimilarConfigChoices,
  } = usageLockedBulkResume;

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

  const {
    promoteNextQueuedGrokMessage,
    promoteQueuedMessagesNow,
    onSend,
    onSendRef,
    sendAwayVoiceTranscriptRef,
  } = useChatViewSendActions(threadState, timelineState, rightPanel, {
    onImplementProposedPlan,
    usageLockedBulkResume,
  });

  const {
    onRevertToTurnCount,
    sendAutomatedConversationTurn,
    applyComposerSettingsNow,
    onApplyComposerSettings,
    resumableSessionFailure,
    onResumeIncompleteTurn,
    onCompactAndContinue,
    onInterrupt,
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
    transcriptionOwnerKeyRef,
    onReplyToMessage,
  } = useChatViewTurnLifecycleActions(threadState, timelineState, rightPanel, {
    onSendRef,
    usageLockedBulkResume,
  });

  const [pauseAccountPicker, setPauseAccountPicker] = useState<{
    readonly threadKey: string;
    readonly instanceId: ProviderInstanceId;
  } | null>(null);
  const requestPausedAccountSwitch = useCallback(
    (instanceId: ProviderInstanceId) => {
      if (providerStatuses.some((p) => p.instanceId === instanceId && p.driver === "claudeAgent")) {
        setPauseAccountPicker({ threadKey: routeThreadKey, instanceId });
        return;
      }
      requestProviderAccountSwitch(instanceId);
    },
    [providerStatuses, requestProviderAccountSwitch, routeThreadKey],
  );
  const closePauseAccountPicker = useCallback(() => setPauseAccountPicker(null), []);
  useEffect(closePauseAccountPicker, [closePauseAccountPicker, routeThreadKey]);

  const {
    threadPause,
    pausedInstanceId,
    pausedModel,
    onResumePausedClicked,
    stageProvider: stagePausedProvider,
    stageModel: stagePausedModel,
    stageEffort: stagePausedEffort,
    undoStaged: undoPausedStaged,
  } = useChatPausedThreadCard({
    environmentId,
    routeThreadKey,
    isServerThread,
    activeThread,
    activeServerThread,
    composerDraftTarget,
    threadActivities,
    providerStatuses,
    canResumeTogether,
    resumableSessionFailure,
    activeProviderAuthenticationPaused,
    dismissedServerError: dismissedServerErrorsByThreadKey[routeThreadKey] ?? null,
    unsentMessageId: unsentMessage?.messageId ?? null,
    requestProviderAccountSwitch: requestPausedAccountSwitch,
    onResumeIncompleteTurn,
    sendUnsentMessageAgain,
    updateThreadMetadata,
    setComposerDraftModelSelection,
    setPendingUsageLockedSwitch,
    describeModelSelectionName,
    findUsageLockedSwitchCandidates,
    resumeOthersBehindThisChat,
  });

  const {
    updateEnvironmentSettings,
    addedClaudeAccountId,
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
  } = useChatViewProviderAccountActions(threadState, timelineState, rightPanel, {
    sendAutomatedConversationTurn,
  });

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
    applySimilarConfigChoices,
    onSend,
    onSendRef,
    sendAwayVoiceTranscriptRef,
    sendAutomatedConversationTurn,
    applyComposerSettingsNow,
    onApplyComposerSettings,
    resumableSessionFailure,
    onResumeIncompleteTurn,
    threadPause,
    pausedAccountPickerInstanceId:
      pauseAccountPicker?.threadKey === routeThreadKey ? pauseAccountPicker.instanceId : null,
    closePauseAccountPicker,
    pausedInstanceId,
    pausedModel,
    onResumePausedClicked,
    stagePausedProvider,
    stagePausedModel,
    stagePausedEffort,
    undoPausedStaged,
    onCompactAndContinue,
    onInterrupt,
    navigateToThread,
    onImplementProposedPlan,
    onImplementPlanInNewThread,
    onImplementTimelinePlan,
    updateEnvironmentSettings,
    addedClaudeAccountId,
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
