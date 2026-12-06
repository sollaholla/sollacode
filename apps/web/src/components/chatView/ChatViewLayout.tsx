import { beginComposerImageDrag, endComposerImageDrag } from "~/lib/composerImageDrop";
import { ChatNotificationHighlight } from "../chat/ChatNotificationHighlight";
import { isBuiltInProject } from "@t3tools/client-runtime/state/project-statistics";
import { describeRunningBackgroundTasks } from "@t3tools/client-runtime/state/thread-activity";
import { OfflineOutboxChip } from "../chat/OfflineOutbox";
import {
  COMPOSER_STATUS_COUNT_CHIP_CLASS_NAME,
  COMPOSER_WORKING_CHIP_CLASS_NAME,
} from "../chat/composerStatusIconChip";
import { type EnvironmentId, type ServerProvider, ThreadId } from "@t3tools/contracts";
import { connectionStatusTitle } from "@t3tools/client-runtime/connection";
import { type ReactNode } from "react";
import { createPortal } from "react-dom";
import { isElectron } from "../../env";
import { TimelineScrollToEndButton } from "../chat/TimelineScrollToEndButton";
import { type RightPanelSurface } from "../../rightPanelStore";
import { isPreviewSupportedInRuntime } from "../../previewStateStore";
import { ThreadPreviewMiniPlayer } from "../preview/ThreadPreviewMiniPlayer";
import { PreviewDownloadDirectorySync } from "../preview/PreviewDownloadDirectorySync";
import { PreviewSessionHydrator } from "../preview/PreviewSessionHydrator";
import { resolveRightPanelSurfaceTitle, RightPanelTabs } from "../RightPanelTabs";
import { RightPanelSplitLayout } from "../RightPanelSplitLayout";
import { ThreadArtifactDeepLinkOpener, ThreadArtifactMenu } from "../artifacts/ThreadArtifactShelf";
import { PanelLayoutControls, RightPanelMaximizeControl } from "../chat/PanelLayoutControls";
import { NoActiveThreadState, SideChatLoadingState } from "../NoActiveThreadState";
import { VoiceNoteRecordingOverlay } from "../chat/VoiceNoteRecordingOverlay";
import { BranchToolbar } from "../BranchToolbar";
import { shortcutLabelForCommand } from "../../keybindings";
import { MessageSquareIcon } from "lucide-react";
import { cn } from "~/lib/utils";

import {
  COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS,
  COLLAPSED_SIDEBAR_TITLEBAR_INSET_MD_CLASS,
} from "~/workspaceTitlebar";
import { resolveSendDisabledReason } from "../ChatView.logic";
import { ShipItCtaBar } from "../chat/ShipItCtaBar";
import { PreviewHandBackBar } from "../chat/PreviewHandBackBar";
import { ShipItRocketOverlay } from "../chat/ShipItRocketOverlay";
import { ChatAuxDialogs } from "../chat/ChatAuxDialogs";
import { ChatRightPanelSurfaceContent } from "../chat/ChatRightPanelSurfaceContent";
import { WaitingOnYouComposerTag } from "../agents/WaitingOnYouComposerTag";
import { detachWaitingOnYou } from "../agents/waitingOnYouAttachment";
import { ProjectScriptsControlForProject } from "../ProjectScriptsControl";
import { ChatComposer } from "../chat/ChatComposer";
import { ComposerAgentCall } from "../agentCall/ComposerAgentCall";
import { ComposerStatusRail } from "../chat/ComposerStatusRail";
import { ComposerConnectionChip } from "../chat/ComposerConnectionChip";
import { ProviderAccountSwitchConfirmation } from "../chat/ProviderAccountSwitchConfirmation";
import { ProviderApiKeyAccountDialog } from "../settings/ProviderApiKeyAccounts";
import { ProviderAccountSwitchOverlay } from "../chat/ProviderAccountSwitchOverlay";
import { DraftHeroHeadline } from "../chat/DraftHeroHeadline";
import { PullRequestThreadDialog } from "../PullRequestThreadDialog";
import { MessagesTimeline } from "../chat/MessagesTimeline";
import { TIMELINE_CONTENT_MAX_WIDTH } from "../chat/MessagesTimeline.logic";
import { ChatHeader } from "../chat/ChatHeader";
import { ChatOverviewCollapsedToggle, ChatOverviewPanel } from "../chat/ChatOverviewPanel";
import { TerminalSessionIcon } from "../chat/TerminalSessionIcon";
import { SideChatSessionIcon } from "../chat/SideChatSessionIcon";
import { ExpandedImagePreviewProvider } from "../chat/ExpandedImagePreview";
import { ProviderStatusBanner } from "../chat/ProviderStatusBanner";
import { ThreadErrorBanner } from "../chat/ThreadErrorBanner";
import { ComposerBannerStack } from "../chat/ComposerBannerStack";
import { ProjectFolderMissingBanner } from "../chat/ProjectFolderMissingBanner";
import { SwitchUsageLockedThreadsDialog } from "../chat/SwitchUsageLockedThreadsDialog";
import { ThreadPausedCard } from "../chat/ThreadPausedCard";
import { ChatLoadIndicator, chatTimelineTransitionClassName } from "../chat/ChatLoadOverlay";
import { ThreadSyncOverlay } from "../chat/ThreadSyncStatusPill";
import {
  ProviderUsageBar,
  ProviderUsagePlacementRow,
  providerUsageDetailsSide,
} from "../chat/ProviderUsageBar";
import {
  MOBILE_COMPOSER_VIEW_TRANSITION_NAME,
  MOBILE_DRAFT_HEADLINE_VIEW_TRANSITION_NAME,
} from "../chat/draftHeroTransition";
import { describePendingTurnStart } from "../ChatView.logic";
import { RightPanelSheet } from "../RightPanelSheet";
import { PersistentThreadTerminalDrawer } from "../chat/PersistentThreadTerminal";
import { VoiceTranscriptionStatusChip } from "../chat/VoiceTranscriptionStatusChip";
import {
  EMPTY_OVERVIEW_SIDE_CHATS,
  EMPTY_OVERVIEW_TERMINALS,
  EMPTY_PROVIDER_SKILLS,
  EMPTY_PROVIDER_SLASH_COMMANDS,
  type ChatViewContentProps,
} from "./chatViewTypes";
import type { ChatViewThreadState } from "./useChatViewThreadState";
import type { ChatViewTimelineState } from "./useChatViewTimelineState";
import type { ChatViewRightPanel } from "./useChatViewRightPanel";
import type { ChatViewActions } from "./useChatViewActions";

export interface ChatViewLayoutProps {
  readonly props: ChatViewContentProps;
  readonly threadState: ChatViewThreadState;
  readonly timelineState: ChatViewTimelineState;
  readonly rightPanel: ChatViewRightPanel;
  readonly actions: ChatViewActions;
  readonly renderEmbeddedSideChat: (input: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly embeddedPanelMaximized: boolean;
  }) => ReactNode;
}

export function ChatViewLayout({
  props,
  threadState,
  timelineState,
  rightPanel,
  actions,
  renderEmbeddedSideChat,
}: ChatViewLayoutProps) {
  const {
    environmentId,
    threadId,
    routeKind,
    reserveTitleBarControlInset,
    forceExpandedMobileComposer,
    embeddedSideChat,
    projectScriptsPortalTarget,
    chatColumnHeader,
    chatTransitionPhase,
    chatTransitionExpired,
    requestedArtifactId,
    chatViewRootRef,
    draftId,
    routeThreadRef,
    threadSyncPhase,
    threadDetailLoading,
    threadCatchingUp,
    routeThreadKey,
    threadEnvironmentUnreachable,
    composerDraftTarget,
    transcriptionOwnerKey,
    hasOlderThreadHistory,
    olderHistoryMessageCount,
    olderHistoryLoading,
    loadOlderThreadHistory,
    chatOverviewPanelCollapsed,
    setChatMainPaneEl,
    overviewPanelWidth,
    settings,
    timestampFormat,
    navigate,
    resolvedTheme,
    diffThemeName,
    promptRef,
    composerImagesRef,
    composerTerminalContextsRef,
    composerElementContextsRef,
    composerRef,
    isFileDragOverTimeline,
    chatAuxDialogsRef,
    isConnecting,
    isRevertingCheckpoint,
    hostRepairStartingErrorKey,
    hostRepairStartedErrorKey,
    shouldUsePlanSidebarSheet,
    hasCoarsePointer,
    isPhonePortraitViewport,
    terminalFocusRequestId,
    pullRequestDialogState,
    setPendingServerThreadBranch,
    lastInvokedScriptByProjectId,
    legendListRef,
    setComposerOverlayElement,
    composerOverlayHeight,
    phoneComposerFocused,
    phoneVisualViewportBottomInset,
    floatingFooterBottomInset,
    terminalUiState,
    storeSetTerminalFullscreen,
    terminalMainSurfaceActive,
    phoneTerminalLayout,
    terminalFullscreen,
    isServerThread,
    activeThread,
    activeThreadKey,
    activeEnvironment,
    activeProviderAuthenticationPaused,
    threadError,
    hostRepairErrorKey,
    runtimeMode,
    interactionMode,
    isLocalDraftThread,
    canCheckoutPullRequestIntoThread,
    activeThreadId,
    activeTerminalLabelsById,
    activeTerminalActivity,
    activeThreadRef,
    persistComposerModelDefaults,
    promotingSideChatThreadId,
    activeSideChatActivity,
    waitingOnYouAttachment,
    rightPanelSurfaces,
    rightPanelWidth,
    activeRightPanelSurface,
    visibleSecondaryRightPanelSurface,
    rightPanelSplitDirection,
    rightPanelSplitRatio,
    visibleRightPanelPreviewSurface,
    activePreviewState,
    isHandingBackPreviewTabs,
    visibleTakenOverPreviewTabs,
    handBackTakenOverPreviewTabs,
    focusTakenOverPreviewTab,
    previewControllerByTabId,
    activePreviewMiniPlayer,
    floatingPreviewTabIds,
    previewPanelOpen,
    visibleRightPanelOpen,
    rightPanelMaximized,
    inlineRightPanelOwnsTitleBar,
    showWorkspaceHeader,
    sideChatAvailable,
    planSidebarOpen,
    activeLatestTurn,
    latestTurnSettled,
    activeProjectRef,
    activeProject,
    visibleProjectScripts,
    handleNewThreadInActiveProject,
    handleMainSurfaceChange,
    outboxMessages,
    outboxChipPhase,
    retryOutboxMessage,
    codeSurfaceSaveControlRef,
    pendingFileSurfaceIds,
    handleCodePendingChange,
    handleFilePendingChange,
    configuredPreviewUrls,
    canReferenceLocalFiles,
    activeEnvironmentUnavailable,
    canQueueLocalMessage,
    showThreadSyncOverlay,
    scrollToEndChipVisible,
    activeEnvironmentUnavailableState,
    connectionChipShown,
    handleReconnectActiveEnvironment,
    logicalProjectEnvironments,
    hasMultipleEnvironments,
    openPullRequestDialog,
    closePullRequestDialog,
    handlePreparedPullRequestThread,
    lockedProvider,
    providerStatuses,
    rightPanelOpen,
  } = threadState;
  const {
    sideChatStatusByThreadId,
    refreshProviderUsage,
    redeemProviderUsageReset,
    askFewerQuestionsAvailable,
    providerUsageModelSelection,
    phase,
    isThreadInterruptible,
    isCompactAndContinueBusy,
    compactionOperationStage,
    isResumeIncompleteTurnBusy,
    isApplyingComposerSettings,
    isInterrupting,
    resumableAssistantMessageId,
    deliveryProvider,
    pendingApprovals,
    pendingUserInputs,
    respondingRequestIds,
    respondingUserInputRequestIds,
    activePendingUserInput,
    activePendingDraftAnswers,
    activePendingQuestionIndex,
    activePendingProgress,
    activePendingResolvedAnswers,
    activePendingIsResponding,
    onRespondToApproval,
    onRespondToUserInput,
    onSelectActivePendingUserInputOption,
    onChangeActivePendingUserInputCustomAnswer,
    onAdvanceActivePendingUserInput,
    onPreviousActivePendingUserInputQuestion,
    providerTasksChip,
    activeProposedPlan,
    panelProposedPlan,
    taskList,
    proposedPlanStatuses,
    proposedPlanMarkdowns,
    planSidebarLabel,
    showPlanFollowUpPrompt,
    activePendingApproval,
    hasFocusedPhonePendingAnswer,
    isPreparingWorktree,
    isSendBusy,
    isWorking,
    visiblePushToTalkStatus,
    visiblePushToTalkLabel,
    pushToTalkEnabledRef,
    pushToTalkToggleRef,
    pushToTalkCancelRef,
    voiceNoteStream,
    serverPendingWork,
    visibleStartupAutoResumePending,
    runningBackgroundTasks,
    sendingNowIdSet,
    queuedMessagesChip,
    visibleAgentAutoResumePending,
    timelineIsWorking,
    showsBackgroundWork,
    timelineWorkStartedAt,
    timelineEntries,
    resumableRuntimeErrorActivityId,
    pendingMessageIds,
    deliveredMessageIds,
    hasQueuedGrokMessages,
    isPromotingQueuedMessages,
    newestUserMessageId,
    unsentMessage,
    sendUnsentMessageAgain,
    isDraftHeroState,
    providerUsagePlacement,
    dockPhoneDraftComposer,
    chatFooterLayout,
    turnDiffSummaries,
    turnDiffSummaryByAssistantMessageId,
    revertTurnCountByUserMessageId,
    gitCwd,
    gitStatusCwd,
    gitStatusQuery,
    keybindings,
    availableEditors,
    activeProviderStatus,
    providerAccountSwitch,
    providerAccountSwitchCancelling,
    providerAccountSwitchHidden,
    providerAccountSwitchSubmittingCode,
    pendingProviderAccountSwitchInstanceId,
    providerAuthOpensHere,
    beginProviderAccountSwitch,
    requestProviderAccountSwitch,
    clearPendingProviderAccountSwitch,
    dismissProviderAccountSwitch,
    retryProviderAccountSwitch,
    showProviderAccountSwitch,
    cancelActiveProviderAccountSwitch,
    submitActiveProviderAuthenticationCode,
    openProviderAuthenticationLink,
    openProviderAuthenticationLinkHere,
    providerStatusBannerKey,
    providerStatusScopeKey,
    setDismissedProviderBannerByScope,
    visibleProviderStatus,
    hasOverlayTimelineTopBanner,
    activeThreadWorktreePath,
    activeWorkspaceRoot,
    turnFileReferences,
    activeTerminalLaunchContext,
    isGitRepo,
    showComposerContextStrip,
    initialDiffPanelGitScope,
    diffPanelGitStatusResolutionKey,
    splitTerminalShortcutLabel,
    splitTerminalVerticalShortcutLabel,
    newTerminalShortcutLabel,
    closeTerminalShortcutLabel,
    envLocked,
    onEnvironmentChange,
    setThreadError,
    dismissThreadError,
    resetFailedThreadSession,
    attachDraftHeroTransitionGroupRef,
    attachDraftHeroComposerAnchorRef,
    startHostRepairForThreadError,
    removeOutboxMessage,
  } = timelineState;
  const {
    scheduleComposerFocus,
    onTimelineFileDragEnter,
    onTimelineFileDragOver,
    onTimelineFileDragLeave,
    onTimelineFileDrop,
    addTerminalContextToDraft,
    runProjectScript,
    saveProjectScript,
    updateProjectScript,
    deleteProjectScript,
    projectActionAgentRequest,
    handleRuntimeModeChange,
    handleInteractionModeChange,
    toggleInteractionMode,
    togglePlanSidebar,
    closePlanSidebar,
    createBrowserSurface,
    addDiffSurface,
    addFilesSurface,
    addCodeSurface,
    addSimulatorSurface,
    openFileInCodeSurface,
    openArtifactSurface,
    addSideChatSurface,
    openFileSurface,
    closePreviewPanel,
    addTerminalSurface,
    activatePanelTerminal,
    closePanelTerminal,
    openRightPanelSurfaceInSplit,
    toggleRightPanelSplit,
    toggleRightPanelSplitDirection,
    setRightPanelSplitRatio,
    setRightPanelWidth,
    swapRightPanelSplitPanes,
    closeRightPanelSplit,
    selectSecondaryRightPanelSurfaceById,
    openKindInRightPanelSplit,
    activateRightPanelSurface,
    openWorkingSideChat,
    openWorkingTerminal,
    overviewPanelAllowed,
    overviewSideChats,
    overviewTerminals,
    overviewBrowserTabs,
    overviewHasActiveIndicator,
    overviewRemoteEnvironmentLabel,
    openOverviewSideChat,
    openOverviewPlan,
    openOverviewTerminal,
    openOverviewPort,
    openOverviewBrowserTab,
    openOverviewFile,
    openOverviewFiles,
    openEmbeddedOverviewArtifact,
    collapseOverviewPanel,
    expandOverviewPanel,
    promoteSideChatSurface,
    closeRightPanelSurface,
    closeOtherRightPanelSurfaces,
    closeRightPanelSurfacesToRight,
    closeAllRightPanelSurfaces,
    reorderRightPanelSurface,
    renameRightPanelSurface,
    copyRightPanelFilePath,
    copySideChatId,
    restoredTimelineScroll,
    timelineLiveFollowEnabled,
    cancelTimelineLiveFollowForUserNavigation,
    scrollToEnd,
    onIsAtEndChange,
    onTimelineScrollStateChange,
    canOverrideServerThreadEnvMode,
    envMode,
    activeThreadBranch,
    startFromOrigin,
    localCheckoutBranchMismatch,
    toggleRightPanel,
    toggleRightPanelMaximized,
  } = rightPanel;
  const {
    composerBannerItems,
    handleSwitchCheckoutToThread,
    promoteQueuedMessagesNow,
    pendingUsageLockedSwitch,
    setPendingUsageLockedSwitch,
    resumeUsageLockedChoices,
    onSend,
    onApplyComposerSettings,
    threadPause,
    pausedInstanceId,
    pausedModel,
    pausedProviderIsClaude,
    onResumePausedClicked,
    switchPausedThreadModel,
    switchPausedThreadAccount,
    onInterrupt,
    onImplementPlanInNewThread,
    onImplementTimelinePlan,
    addClaudeAccount,
    removeClaudeAccount,
    manageProviderAccounts,
    onProviderModelSelect,
    renderClaudeAccounts,
    renderUsageClaudeAccounts,
    onEnvModeChange,
    onStartFromOriginChange,
    onExpandTimelineImage,
    applyImageMarkup,
    onTimelineCompactAndContinue,
    onTimelineResumeIncompleteTurn,
    onOpenTurnDiff,
    onRevertUserMessage,
    onDeleteMessage,
    onEditUserMessage,
    activeShipItCta,
    shipItRocketLaunch,
    dismissShipItCta,
    onConfirmShipIt,
    handleShipItRocketComplete,
    onReplyToMessage,
    handleTimelineInitialSettle,
    canSettleInitialChatLoad,
    awaitingBootstrap,
  } = actions;

  // Empty state: no active thread
  if (!activeThread) {
    if (routeKind === "server" && (chatTransitionPhase !== "visible" || awaitingBootstrap)) {
      // Match the exact wrapper tree of the populated chat layout so
      // ChatLoadIndicator and the opacity-transition wrapper stay mounted in
      // place when activeThread arrives instead of hard-unmounting mid-fade.
      return (
        <ExpandedImagePreviewProvider
          fullScreenMobile={isPhonePortraitViewport}
          onOpen={onExpandTimelineImage}
        >
          {null}
          {null}
          <div
            ref={chatViewRootRef}
            className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden bg-background"
            data-embedded-side-chat={embeddedSideChat ? "true" : undefined}
            data-chat-quote-target={transcriptionOwnerKey}
          >
            {null}
            <div
              className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden"
              data-chat-column-maximized-away="false"
            >
              {null}
              <div
                aria-busy={chatTransitionPhase === "loading-indicator"}
                data-chat-load-phase={chatTransitionPhase}
                className={cn(
                  "flex min-h-0 min-w-0 flex-1 flex-col transition-opacity ease-out motion-reduce:transition-none",
                  chatTimelineTransitionClassName(chatTransitionPhase),
                )}
              />
              <ChatLoadIndicator visible={chatTransitionPhase === "loading-indicator"} />
            </div>
          </div>
        </ExpandedImagePreviewProvider>
      );
    }
    return embeddedSideChat ? <SideChatLoadingState /> : <NoActiveThreadState />;
  }

  const panelToggleControls = terminalMainSurfaceActive ? null : (
    <PanelLayoutControls
      // Catch-up can restore the thread shell before its project detail. The
      // panel is thread-owned (Browser, Plan, Diff, side chats); only the Files
      // and Terminal actions below require a project, so disabling the whole
      // toggle here made the sidebar unreachable precisely while syncing.
      rightPanelAvailable={activeThreadRef !== null}
      rightPanelOpen={rightPanelOpen}
      rightPanelShortcutLabel={shortcutLabelForCommand(keybindings, "rightPanel.toggle")}
      onToggleRightPanel={toggleRightPanel}
    />
  );
  const sheetCloseControls = terminalMainSurfaceActive ? null : (
    <PanelLayoutControls
      mode="sheet-close"
      rightPanelAvailable={activeThreadRef !== null}
      rightPanelOpen={rightPanelOpen}
      rightPanelShortcutLabel={null}
      onToggleRightPanel={planSidebarOpen ? closePlanSidebar : closePreviewPanel}
    />
  );
  const panelLayoutControls = terminalMainSurfaceActive ? null : (
    <div
      className={cn(
        "workspace-titlebar-controls z-50 gap-1 [-webkit-app-region:no-drag]",
        chatTransitionPhase === "visible" ? "pointer-events-auto" : "pointer-events-none",
      )}
      data-right-panel-layout-controls
    >
      {rightPanelOpen && !shouldUsePlanSidebarSheet ? (
        <RightPanelMaximizeControl
          maximized={rightPanelMaximized}
          onToggle={toggleRightPanelMaximized}
        />
      ) : null}
      {panelToggleControls}
    </div>
  );
  const artifactMenu =
    isServerThread && activeThreadRef ? (
      <ThreadArtifactMenu
        threadRef={activeThreadRef}
        activeArtifactId={
          activeRightPanelSurface?.kind === "artifact" ? activeRightPanelSurface.resourceId : null
        }
        onOpen={openArtifactSurface}
        onRequestNew={() => chatAuxDialogsRef.current?.openRequestArtifact()}
        onDeleteMany={() => chatAuxDialogsRef.current?.openBulkDeleteArtifacts()}
      />
    ) : null;

  const renderRightPanelSurface = (
    surface: RightPanelSurface | null,
    pane: "primary" | "secondary",
  ) => (
    <ChatRightPanelSurfaceContent
      surface={surface}
      pane={pane}
      activeThreadRef={activeThreadRef}
      activeThreadKey={activeThreadKey}
      activeProject={activeProject}
      activeWorkspaceRoot={activeWorkspaceRoot}
      environmentId={environmentId}
      composerDraftTarget={composerDraftTarget}
      keybindings={keybindings}
      availableEditors={availableEditors}
      configuredPreviewUrls={configuredPreviewUrls}
      promotingSideChatThreadId={promotingSideChatThreadId}
      activeTerminalLaunchContext={activeTerminalLaunchContext ?? null}
      terminalFocusRequestId={terminalFocusRequestId}
      newTerminalShortcutLabel={newTerminalShortcutLabel}
      closeTerminalShortcutLabel={closeTerminalShortcutLabel}
      diffPanelGitStatusResolutionKey={diffPanelGitStatusResolutionKey}
      initialDiffPanelGitScope={initialDiffPanelGitScope}
      taskList={taskList}
      panelProposedPlan={panelProposedPlan}
      planSidebarLabel={planSidebarLabel}
      gitCwd={gitCwd}
      timestampFormat={timestampFormat}
      shouldUsePlanSidebarSheet={shouldUsePlanSidebarSheet}
      planSidebarOpen={planSidebarOpen}
      codeSurfaceSaveControlRef={codeSurfaceSaveControlRef}
      onCloseSurface={(targetSurface) => {
        void closeRightPanelSurface(targetSurface);
      }}
      onPromoteSideChat={(targetSurface) => {
        void promoteSideChatSurface(targetSurface);
      }}
      renderEmbeddedSideChat={(targetSurface) =>
        activeThreadRef
          ? renderEmbeddedSideChat({
              environmentId: activeThreadRef.environmentId,
              threadId: ThreadId.make(targetSurface.resourceId),
              embeddedPanelMaximized: rightPanelMaximized,
            })
          : null
      }
      onAddTerminalContext={addTerminalContextToDraft}
      onNewTerminal={addTerminalSurface}
      onActiveTerminalChange={activatePanelTerminal}
      onCloseTerminal={closePanelTerminal}
      onCodePendingChange={handleCodePendingChange}
      onClosePlanSidebar={closePlanSidebar}
      onClosePreviewPanel={closePreviewPanel}
      onOpenFileSurface={openFileSurface}
      onOpenFileInCodeSurface={openFileInCodeSurface}
      onFilePendingChange={handleFilePendingChange}
    />
  );
  const primaryRightPanelContent = renderRightPanelSurface(activeRightPanelSurface, "primary");
  const splitAvailableSurfaces = rightPanelSurfaces.map((surface) => ({
    id: surface.id,
    title: resolveRightPanelSurfaceTitle(
      surface,
      activePreviewState.sessions,
      activeTerminalLabelsById,
    ),
    isPrimary: surface.id === activeRightPanelSurface?.id,
  }));
  // Always mount primary content inside RightPanelSplitLayout so toggling split
  // keeps the primary surface mounted without losing scroll, terminal, or webview state.
  const inlineRightPanelContent = (
    <RightPanelSplitLayout
      isSplit={Boolean(activeRightPanelSurface && visibleSecondaryRightPanelSurface)}
      direction={rightPanelSplitDirection}
      ratio={rightPanelSplitRatio}
      primaryContent={primaryRightPanelContent}
      secondaryContent={renderRightPanelSurface(visibleSecondaryRightPanelSurface, "secondary")}
      secondarySurfaceId={visibleSecondaryRightPanelSurface?.id ?? null}
      availableSurfaces={splitAvailableSurfaces}
      onRatioChange={setRightPanelSplitRatio}
      onSelectSecondarySurface={selectSecondaryRightPanelSurfaceById}
      onToggleDirection={toggleRightPanelSplitDirection}
      onSwapPanes={swapRightPanelSplitPanes}
      onCloseSplit={closeRightPanelSplit}
    />
  );
  const rightPanelContent = primaryRightPanelContent;

  const chatLayout = (
    <div
      ref={chatViewRootRef}
      className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden bg-background"
      data-embedded-side-chat={embeddedSideChat ? "true" : undefined}
      data-chat-quote-target={transcriptionOwnerKey}
    >
      {isServerThread && activeThreadRef ? (
        <ThreadArtifactDeepLinkOpener
          threadRef={activeThreadRef}
          requestedArtifactId={requestedArtifactId}
          onOpen={openArtifactSurface}
        />
      ) : null}
      <div
        className={cn(
          "relative flex min-h-0 min-w-0 flex-col overflow-x-hidden",
          rightPanelMaximized ? "w-0 flex-none" : "flex-1",
        )}
        data-chat-column-maximized-away={rightPanelMaximized ? "true" : "false"}
      >
        {projectScriptsPortalTarget && activeProject && !isBuiltInProject(activeProject)
          ? createPortal(
              <ProjectScriptsControlForProject
                key={activeThreadKey}
                environmentId={activeThread.environmentId}
                cwd={activeProject.workspaceRoot}
                scripts={visibleProjectScripts}
                keybindings={keybindings}
                preferredScriptId={lastInvokedScriptByProjectId[activeProject.id] ?? null}
                onRunScript={runProjectScript}
                onAddScript={saveProjectScript}
                onUpdateScript={updateProjectScript}
                onDeleteScript={deleteProjectScript}
                agentRequest={projectActionAgentRequest}
              />,
              projectScriptsPortalTarget,
            )
          : null}
        <div
          aria-busy={
            (showThreadSyncOverlay && !chatTransitionExpired) ||
            chatTransitionPhase === "loading-indicator"
          }
          data-chat-load-phase={chatTransitionPhase}
          className={cn(
            "flex min-h-0 min-w-0 flex-1 flex-col transition-opacity ease-out motion-reduce:transition-none",
            chatTimelineTransitionClassName(chatTransitionPhase),
          )}
        >
          {/* Top bar */}
          {showWorkspaceHeader ? (
            <header
              data-chat-header
              className={cn(
                "bg-background transition-[padding-left] duration-200 ease-out motion-reduce:transition-none",
                // The right padding lives in `--chat-header-pad-right` so the
                // header actions can subtract it when they reserve room for
                // the parked right-panel toggle (see ChatHeader).
                isElectron
                  ? cn(
                      "workspace-topbar drag-region relative pl-3 sm:pl-5 pr-[var(--chat-header-pad-right)] [--chat-header-pad-right:0.75rem] sm:[--chat-header-pad-right:1.25rem]",
                      reserveTitleBarControlInset &&
                        !inlineRightPanelOwnsTitleBar &&
                        "wco:[--chat-header-pad-right:var(--workspace-native-controls-inset)]",
                    )
                  : "workspace-topbar pl-[calc(env(safe-area-inset-left)+0.75rem)] pr-[var(--chat-header-pad-right)] [--chat-header-pad-right:calc(env(safe-area-inset-right)+0.75rem)] sm:pl-[calc(env(safe-area-inset-left)+1.25rem)] sm:[--chat-header-pad-right:calc(env(safe-area-inset-right)+1.25rem)]",
                isElectron
                  ? COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS
                  : COLLAPSED_SIDEBAR_TITLEBAR_INSET_MD_CLASS,
              )}
            >
              <ChatHeader
                activeThreadEnvironmentId={activeThread.environmentId}
                activeThreadId={activeThread.id}
                {...(routeKind === "draft" && draftId ? { draftId } : {})}
                activeThreadTitle={activeThread.title}
                activeProjectName={activeProject?.title}
                projectReadOnly={activeProject ? isBuiltInProject(activeProject) : false}
                activeProjectCwd={activeProject?.workspaceRoot ?? null}
                openInCwd={gitCwd}
                activeProjectScripts={visibleProjectScripts}
                preferredScriptId={
                  activeProject ? (lastInvokedScriptByProjectId[activeProject.id] ?? null) : null
                }
                keybindings={keybindings}
                availableEditors={availableEditors}
                rightPanelOpen={visibleRightPanelOpen}
                gitCwd={gitCwd}
                mainSurface={terminalUiState.mainSurface}
                terminalsWorking={activeTerminalActivity !== null}
                chatWorking={timelineIsWorking}
                onMainSurfaceChange={handleMainSurfaceChange}
                onNewThreadInProject={handleNewThreadInActiveProject}
                onRunProjectScript={runProjectScript}
                onAddProjectScript={saveProjectScript}
                onUpdateProjectScript={updateProjectScript}
                onDeleteProjectScript={deleteProjectScript}
                projectActionAgentRequest={projectActionAgentRequest}
              />
              {!visibleRightPanelOpen ? panelLayoutControls : null}
            </header>
          ) : null}
          {chatColumnHeader}

          <ThreadErrorBanner error={threadError} occurredAt={null} onDismiss={dismissThreadError} />
          {/* Main content area with optional plan sidebar */}
          <div className="flex min-h-0 min-w-0 flex-1">
            {/* Chat column */}
            <div
              ref={setChatMainPaneEl}
              data-chat-main-pane="true"
              className="relative flex min-h-0 min-w-0 flex-1 flex-col"
            >
              {providerAccountSwitch && !providerAccountSwitchHidden ? (
                <ProviderAccountSwitchOverlay
                  environmentLabel={activeEnvironment?.label}
                  state={providerAccountSwitch}
                  provider={
                    providerStatuses.find(
                      (provider) => provider.instanceId === providerAccountSwitch.instanceId,
                    ) ?? null
                  }
                  cancelling={providerAccountSwitchCancelling}
                  submittingCode={providerAccountSwitchSubmittingCode}
                  onCancel={() => void cancelActiveProviderAccountSwitch()}
                  onDismiss={dismissProviderAccountSwitch}
                  onOpenAuthLink={openProviderAuthenticationLink}
                  onOpenAuthLinkHere={
                    providerAuthOpensHere ? openProviderAuthenticationLinkHere : undefined
                  }
                  onRetry={() => {
                    retryProviderAccountSwitch(providerAccountSwitch.instanceId);
                  }}
                  onSubmitAuthCode={submitActiveProviderAuthenticationCode}
                />
              ) : null}
              {/* Provider status overlays the timeline without changing its content height. */}
              <div className="pointer-events-none absolute inset-x-0 top-0 z-20">
                <ProviderStatusBanner
                  status={visibleProviderStatus}
                  onDismiss={() => {
                    if (!providerStatusScopeKey || !providerStatusBannerKey) return;
                    setDismissedProviderBannerByScope((current) => ({
                      ...current,
                      [providerStatusScopeKey]: providerStatusBannerKey,
                    }));
                  }}
                />
              </div>
              {providerUsagePlacement === "draft-pane-top" ? (
                <ProviderUsagePlacementRow
                  placement={providerUsagePlacement}
                  {...(terminalMainSurfaceActive ? { className: "pb-3" } : {})}
                >
                  <ProviderUsageBar
                    environmentId={environmentId}
                    providers={providerStatuses}
                    activities={activeThread.activities}
                    selectedModelSelection={providerUsageModelSelection}
                    detailsSide={providerUsageDetailsSide(true)}
                    onRefreshProvider={refreshProviderUsage}
                    onSwitchUser={requestProviderAccountSwitch}
                    onUseReset={redeemProviderUsageReset}
                    renderAccounts={renderUsageClaudeAccounts}
                  />
                </ProviderUsagePlacementRow>
              ) : null}
              {terminalMainSurfaceActive && activeThreadRef ? (
                // Terminal mode: the thread's main column is the multi-pane
                // terminal workspace instead of the chat timeline + composer.
                <div
                  data-chat-pane-flexible="true"
                  className="relative flex min-h-0 min-w-0 flex-1 flex-col"
                >
                  <PersistentThreadTerminalDrawer
                    key={`main:${activeThreadKey ?? ""}`}
                    threadRef={activeThreadRef}
                    threadId={activeThreadRef.threadId}
                    visible
                    paneLayout={terminalFullscreen ? "tabs" : "split"}
                    fullscreen={terminalFullscreen}
                    // A phone has nowhere to toggle to, so the control is not
                    // offered: its only possible effect is to break the layout.
                    {...(phoneTerminalLayout
                      ? {}
                      : {
                          onToggleFullscreen: () =>
                            storeSetTerminalFullscreen(activeThreadRef, !terminalFullscreen),
                        })}
                    launchContext={activeTerminalLaunchContext ?? null}
                    focusRequestId={terminalFocusRequestId}
                    splitShortcutLabel={splitTerminalShortcutLabel ?? undefined}
                    splitVerticalShortcutLabel={splitTerminalVerticalShortcutLabel ?? undefined}
                    newShortcutLabel={newTerminalShortcutLabel ?? undefined}
                    closeShortcutLabel={closeTerminalShortcutLabel ?? undefined}
                    keybindings={keybindings}
                    onAddTerminalContext={addTerminalContextToDraft}
                  />
                  {visiblePushToTalkStatus ? (
                    // No composer rail exists in terminal mode, so the voice
                    // status floats bottom-center above the workspace.
                    <div className="pointer-events-none absolute inset-x-0 bottom-4 z-30 flex justify-center">
                      <VoiceTranscriptionStatusChip
                        status={visiblePushToTalkStatus}
                        label={visiblePushToTalkLabel}
                      />
                    </div>
                  ) : null}
                </div>
              ) : null}
              <div
                className="mx-auto w-full min-w-0 shrink-0 px-3"
                style={{ maxWidth: TIMELINE_CONTENT_MAX_WIDTH }}
              >
                {props.routeKind === "server" && props.notificationCard !== undefined ? (
                  props.notificationCard
                ) : (
                  <ChatNotificationHighlight
                    environmentId={activeThread.environmentId}
                    threadId={activeThread.id}
                    pendingInput={activePendingUserInput}
                  />
                )}
              </div>
              {/* Messages Wrapper */}
              <div
                data-chat-pane-flexible="true"
                data-chat-file-drop-active={isFileDragOverTimeline ? "true" : "false"}
                className={cn(
                  "relative flex min-h-0 flex-1 flex-col",
                  (terminalMainSurfaceActive || isDraftHeroState) && "hidden",
                  isFileDragOverTimeline && "ring-1 ring-inset ring-primary/70",
                )}
                onDragStartCapture={(event) => {
                  if (event.target instanceof HTMLImageElement) {
                    beginComposerImageDrag(event.dataTransfer, event.target);
                  }
                }}
                onDragEndCapture={endComposerImageDrag}
                onDragEnter={onTimelineFileDragEnter}
                onDragLeave={onTimelineFileDragLeave}
                onDragOver={onTimelineFileDragOver}
                onDrop={onTimelineFileDrop}
              >
                {/* Messages — LegendList handles virtualization and scrolling internally */}
                <MessagesTimeline
                  key={routeThreadKey}
                  canSettleInitialLoad={canSettleInitialChatLoad}
                  onInitialSettle={handleTimelineInitialSettle}
                  environmentUnreachable={threadEnvironmentUnreachable}
                  deliveredMessageIds={deliveredMessageIds}
                  pendingMessageIds={pendingMessageIds}
                  deliveryProviderName={deliveryProvider.name}
                  deliveryReceiptsExpected={deliveryProvider.receiptsExpected}
                  unsentMessage={unsentMessage}
                  sendingAgainMessageIds={sendingNowIdSet}
                  onSendAgain={sendUnsentMessageAgain}
                  newestUserMessageId={newestUserMessageId}
                  // Whenever the composer offers a stop button, the transcript has
                  // to say something is running. Interruptible pending work — a
                  // turn being recovered — is not `running`, so the timeline stayed
                  // silent while the composer showed a red stop: a state that
                  // looked active but never said "Working" (reported 2026-09-01).
                  isWorking={timelineIsWorking || isThreadInterruptible || showsBackgroundWork}
                  pendingContinuation={
                    visibleAgentAutoResumePending || visibleStartupAutoResumePending
                  }
                  workingStatusLabel={
                    // A steer held behind a running subagent stays plain "Working":
                    // the user doesn't need the plumbing (asked 2026-11-16).
                    compactionOperationStage === "compacting"
                      ? "Compacting context"
                      : compactionOperationStage === "continuing"
                        ? "Continuing conversation"
                        : visibleStartupAutoResumePending
                          ? "Auto-resuming thread"
                          : visibleAgentAutoResumePending
                            ? "Agent auto-resuming"
                            : showsBackgroundWork
                              ? describeRunningBackgroundTasks(runningBackgroundTasks.length)
                              : !timelineIsWorking && isThreadInterruptible
                                ? // Reached only via the branch above: nothing is
                                  // streaming, but a queued send is being started
                                  // or an interrupted turn recovered. "Working for
                                  // X" would be wrong — no work is going out — so
                                  // say what it is.
                                  (describePendingTurnStart({
                                    pendingWork: serverPendingWork,
                                    latestTurnState: activeLatestTurn?.state ?? null,
                                    sessionProviderInstanceId:
                                      activeThread.session?.providerInstanceId ?? null,
                                    requestedProviderInstanceId:
                                      activeThread.modelSelection.instanceId,
                                    providerName: deliveryProvider.requestedName,
                                  }) ?? "Recovering the interrupted response")
                                : // A turn that happens to have compacted earlier is just a
                                  // turn; labelling the rest of it "Continuing after
                                  // compaction" pins an implementation detail to the status
                                  // line long after it stopped being what is happening. The
                                  // default elapsed "Working for X" is the honest read.
                                  null
                  }
                  activeTurnInProgress={timelineIsWorking || !latestTurnSettled}
                  activeTurnStartedAt={timelineWorkStartedAt}
                  listRef={legendListRef}
                  timelineEntries={timelineEntries}
                  latestTurn={activeLatestTurn}
                  runningTurnId={
                    activeThread.session?.status === "running"
                      ? activeThread.session.activeTurnId
                      : null
                  }
                  turnDiffSummaryByAssistantMessageId={turnDiffSummaryByAssistantMessageId}
                  turnFileReferences={turnFileReferences}
                  activeThreadEnvironmentId={activeThread.environmentId}
                  routeThreadKey={routeThreadKey}
                  onOpenTurnDiff={onOpenTurnDiff}
                  revertTurnCountByUserMessageId={revertTurnCountByUserMessageId}
                  onRevertUserMessage={onRevertUserMessage}
                  onEditUserMessage={isServerThread ? onEditUserMessage : undefined}
                  onReplyToMessage={onReplyToMessage}
                  onDeleteMessage={onDeleteMessage}
                  isRevertingCheckpoint={isRevertingCheckpoint}
                  onImageExpand={onExpandTimelineImage}
                  markdownCwd={gitCwd ?? undefined}
                  resolvedTheme={resolvedTheme}
                  diffThemeName={diffThemeName}
                  timestampFormat={timestampFormat}
                  workspaceRoot={activeWorkspaceRoot}
                  skills={activeProviderStatus?.skills ?? EMPTY_PROVIDER_SKILLS}
                  slashCommands={
                    activeProviderStatus?.slashCommands ?? EMPTY_PROVIDER_SLASH_COMMANDS
                  }
                  followEnd={timelineLiveFollowEnabled}
                  initialScrollAtEnd={restoredTimelineScroll?.followEnd ?? true}
                  initialScrollOffset={
                    restoredTimelineScroll?.followEnd === false
                      ? restoredTimelineScroll.scrollOffset
                      : null
                  }
                  onIsAtEndChange={onIsAtEndChange}
                  onManualNavigation={cancelTimelineLiveFollowForUserNavigation}
                  onScrollStateChange={onTimelineScrollStateChange}
                  hideEmptyPlaceholder={isDraftHeroState || threadDetailLoading}
                  topFadeEnabled={!hasOverlayTimelineTopBanner}
                  onCompactAndContinue={onTimelineCompactAndContinue}
                  isCompactAndContinueBusy={isCompactAndContinueBusy}
                  resumableAssistantMessageId={resumableAssistantMessageId}
                  resumableRuntimeErrorActivityId={resumableRuntimeErrorActivityId}
                  onResumeIncompleteTurn={onTimelineResumeIncompleteTurn}
                  isResumeIncompleteTurnBusy={isResumeIncompleteTurnBusy}
                  isResumeIncompleteTurnDisabled={activeEnvironmentUnavailable}
                  hasOlderHistory={hasOlderThreadHistory}
                  olderHistoryMessageCount={olderHistoryMessageCount}
                  olderHistoryLoading={olderHistoryLoading}
                  onLoadOlderHistory={loadOlderThreadHistory}
                  proposedPlanStatuses={proposedPlanStatuses}
                  proposedPlanMarkdowns={proposedPlanMarkdowns}
                  onImplementProposedPlan={onImplementTimelinePlan}
                />

                {showThreadSyncOverlay &&
                threadSyncPhase &&
                chatTransitionPhase === "visible" &&
                !chatTransitionExpired ? (
                  <ThreadSyncOverlay phase={threadSyncPhase} />
                ) : null}

                {/* scroll to end pill — shown when user has scrolled away from the live edge */}
                {scrollToEndChipVisible && (
                  <TimelineScrollToEndButton onScrollToEnd={() => scrollToEnd(true)} />
                )}
              </div>

              {/* The complete draft form takes space below the header and usage row, and scrolls when it cannot fit. */}
              <div
                ref={setComposerOverlayElement}
                data-chat-composer-overlay="true"
                data-chat-footer-layout={chatFooterLayout.mode}
                data-chat-footer-measured-height={composerOverlayHeight}
                data-chat-footer-reserved-inset={chatFooterLayout.timelineEndInset}
                data-chat-footer-keyboard-offset={phoneVisualViewportBottomInset}
                data-chat-composer-phone-focused={phoneComposerFocused ? "true" : "false"}
                data-chat-composer-viewport-inset={phoneVisualViewportBottomInset}
                data-chat-composer-focused-answer={hasFocusedPhonePendingAnswer || undefined}
                className={cn(
                  chatFooterLayout.mode === "draft-hero-flow"
                    ? "relative z-20 flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain"
                    : chatFooterLayout.mode === "draft-docked-overlay"
                      ? "pointer-events-none absolute inset-x-0 bottom-0 z-20 overscroll-none pt-1.5 sm:pt-2"
                      : "pointer-events-none relative z-20 shrink-0 overscroll-none pt-1.5 sm:pt-2",
                  terminalMainSurfaceActive && "hidden",
                )}
                style={
                  chatFooterLayout.bottomOffset > 0
                    ? { bottom: `${chatFooterLayout.bottomOffset}px` }
                    : chatFooterLayout.marginBottom > 0
                      ? { marginBottom: `${chatFooterLayout.marginBottom}px` }
                      : undefined
                }
              >
                <div
                  ref={attachDraftHeroTransitionGroupRef}
                  className={cn(
                    "chat-composer-horizontal-inset w-full",
                    chatFooterLayout.mode === "draft-hero-flow" && "my-auto shrink-0 py-6",
                  )}
                >
                  {isDraftHeroState && !dockPhoneDraftComposer ? (
                    <div>
                      <div
                        className="pb-6"
                        style={
                          forceExpandedMobileComposer
                            ? {
                                viewTransitionName: MOBILE_DRAFT_HEADLINE_VIEW_TRANSITION_NAME,
                              }
                            : undefined
                        }
                      >
                        <DraftHeroHeadline
                          activeProjectRef={activeProjectRef}
                          activeProjectTitle={activeProject?.title ?? null}
                        />
                        {routeThreadRef ? (
                          <div className="pointer-events-auto mt-4 flex justify-center">
                            <div className="inline-flex items-center gap-0.5 rounded-full border border-border bg-background/80 p-0.5 text-xs">
                              <button
                                type="button"
                                className="inline-flex items-center gap-1.5 rounded-full bg-accent px-3 py-1 text-foreground"
                                aria-pressed
                              >
                                <MessageSquareIcon className="size-3" />
                                Chat
                              </button>
                              <button
                                type="button"
                                className="inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-muted-foreground transition-colors hover:text-foreground"
                                onClick={() => handleMainSurfaceChange("terminal")}
                              >
                                <TerminalSessionIcon
                                  className="size-3"
                                  working={activeTerminalActivity !== null}
                                />
                                Terminal
                              </button>
                            </div>
                          </div>
                        ) : null}
                      </div>
                    </div>
                  ) : null}
                  <ComposerStatusRail
                    voice={
                      visiblePushToTalkStatus ? (
                        <VoiceTranscriptionStatusChip
                          status={visiblePushToTalkStatus}
                          label={visiblePushToTalkLabel}
                        />
                      ) : null
                    }
                    usage={
                      providerUsagePlacement === "active-footer" ? (
                        <ProviderUsageBar
                          environmentId={environmentId}
                          providers={providerStatuses}
                          activities={activeThread.activities}
                          selectedModelSelection={providerUsageModelSelection}
                          detailsSide={providerUsageDetailsSide(false)}
                          onRefreshProvider={refreshProviderUsage}
                          onSwitchUser={requestProviderAccountSwitch}
                          onUseReset={redeemProviderUsageReset}
                          renderAccounts={renderUsageClaudeAccounts}
                        />
                      ) : null
                    }
                    actions={
                      (connectionChipShown && activeEnvironmentUnavailableState) ||
                      activeSideChatActivity ||
                      activeTerminalActivity ||
                      queuedMessagesChip ||
                      providerTasksChip ||
                      outboxChipPhase !== "hidden" ? (
                        <>
                          {connectionChipShown && activeEnvironmentUnavailableState ? (
                            <ComposerConnectionChip
                              title={`${activeEnvironmentUnavailableState.label}: ${connectionStatusTitle(activeEnvironmentUnavailableState.connection)}`}
                              description={
                                canQueueLocalMessage
                                  ? "Messages sent now are saved on this device and dispatch when the connection returns."
                                  : (activeEnvironmentUnavailableState.connection.error ??
                                    "Reconnect this environment before sending messages or running actions.")
                              }
                              reconnecting={
                                activeEnvironmentUnavailableState.connection.phase ===
                                  "connecting" ||
                                activeEnvironmentUnavailableState.connection.phase ===
                                  "reconnecting"
                              }
                              onReconnect={() =>
                                void handleReconnectActiveEnvironment(
                                  activeEnvironmentUnavailableState.environmentId,
                                )
                              }
                              onConnections={() => void navigate({ to: "/settings/connections" })}
                            />
                          ) : null}
                          {outboxChipPhase !== "hidden" ? (
                            <OfflineOutboxChip
                              phase={outboxChipPhase}
                              messages={outboxMessages}
                              timestampFormat={timestampFormat}
                              onRetry={retryOutboxMessage}
                              onRemove={removeOutboxMessage}
                            />
                          ) : null}
                          {activeTerminalActivity ? (
                            <button
                              aria-label={`${activeTerminalActivity.count} ${activeTerminalActivity.count === 1 ? "terminal is" : "terminals are"} working. Open the terminal workspace.`}
                              className={cn(
                                COMPOSER_STATUS_COUNT_CHIP_CLASS_NAME,
                                COMPOSER_WORKING_CHIP_CLASS_NAME,
                              )}
                              data-chat-composer-status-chip="terminals"
                              onClick={openWorkingTerminal}
                              title="Open a working terminal"
                              type="button"
                            >
                              <TerminalSessionIcon className="size-3" working />
                              <span aria-hidden className="tabular-nums">
                                {activeTerminalActivity.count}
                              </span>
                            </button>
                          ) : null}
                          {activeSideChatActivity ? (
                            <button
                              aria-label={`${activeSideChatActivity.count} side ${activeSideChatActivity.count === 1 ? "chat is" : "chats are"} working. Open the first working side chat.`}
                              className={cn(
                                COMPOSER_STATUS_COUNT_CHIP_CLASS_NAME,
                                COMPOSER_WORKING_CHIP_CLASS_NAME,
                              )}
                              data-chat-composer-status-chip="side-chats"
                              onClick={openWorkingSideChat}
                              title="Open a working side chat"
                              type="button"
                            >
                              <SideChatSessionIcon className="size-3" working />
                              <span aria-hidden className="tabular-nums">
                                {activeSideChatActivity.count}
                              </span>
                            </button>
                          ) : null}
                          {providerTasksChip}
                          {queuedMessagesChip}
                        </>
                      ) : null
                    }
                  />
                  <div className="pointer-events-auto relative z-10">
                    <ComposerBannerStack className="relative z-0" items={composerBannerItems} />
                    {activeProject ? (
                      <ProjectFolderMissingBanner
                        environmentId={activeProject.environmentId}
                        project={activeProject}
                      />
                    ) : null}
                    {threadPause !== null ? (
                      <ThreadPausedCard
                        {...threadPause}
                        resuming={isResumeIncompleteTurnBusy}
                        disabled={activeEnvironmentUnavailable || isWorking}
                        onResume={onResumePausedClicked}
                        onSwitchModel={switchPausedThreadModel}
                        onSwitchAccount={switchPausedThreadAccount}
                        {...(pausedProviderIsClaude
                          ? {
                              renderAccounts: (close: () => void) =>
                                renderClaudeAccounts({
                                  activeInstanceId: pausedInstanceId,
                                  activeModel: pausedModel,
                                  onUseAccount: (instanceId, model) =>
                                    switchPausedThreadAccount({
                                      instanceId,
                                      model,
                                      label: "",
                                      percentLeft: null,
                                    }),
                                  onSwitchUser: () => threadPause.onSignInAnother?.(),
                                  close,
                                }),
                            }
                          : {})}
                        onDismiss={dismissThreadError}
                        onResetSession={() => void resetFailedThreadSession()}
                        {...(hostRepairErrorKey && hostRepairStartedErrorKey !== hostRepairErrorKey
                          ? { onFixWithAi: () => void startHostRepairForThreadError() }
                          : {})}
                        fixingWithAi={
                          hostRepairErrorKey !== null &&
                          hostRepairStartingErrorKey === hostRepairErrorKey
                        }
                      />
                    ) : null}
                    {visibleTakenOverPreviewTabs.length > 0 ? (
                      <PreviewHandBackBar
                        tabs={visibleTakenOverPreviewTabs}
                        disabled={isHandingBackPreviewTabs}
                        onHandBackAll={handBackTakenOverPreviewTabs}
                        onFocusTab={focusTakenOverPreviewTab}
                      />
                    ) : null}
                    {waitingOnYouAttachment && activeThreadKey ? (
                      <WaitingOnYouComposerTag
                        attachment={waitingOnYouAttachment}
                        onDetach={() => detachWaitingOnYou(activeThreadKey)}
                      />
                    ) : null}
                    {activeShipItCta &&
                    activePendingApproval === null &&
                    pendingUserInputs.length === 0 ? (
                      <ShipItCtaBar
                        key={`${activeThreadKey ?? "none"}:${activeShipItCta.ctaId}`}
                        cta={activeShipItCta}
                        disabled={isSendBusy || isConnecting || activeProviderAuthenticationPaused}
                        onConfirmShip={onConfirmShipIt}
                        onDismiss={dismissShipItCta}
                      />
                    ) : null}
                    <ShipItRocketOverlay
                      launch={shipItRocketLaunch}
                      onComplete={handleShipItRocketComplete}
                    />
                    {routeKind === "server" && !embeddedSideChat ? (
                      <ComposerAgentCall environmentId={environmentId} threadId={threadId} />
                    ) : null}
                    <div
                      className="relative"
                      style={
                        forceExpandedMobileComposer
                          ? { viewTransitionName: MOBILE_COMPOSER_VIEW_TRANSITION_NAME }
                          : undefined
                      }
                    >
                      <div
                        data-chat-composer-shell="true"
                        className={cn(
                          "chat-composer-glass-shell chat-composer-measure relative",
                          showComposerContextStrip && "chat-composer-glass-shell-with-context",
                        )}
                      >
                        <div className="chat-composer-glass-host relative z-10 w-full rounded-[22px]">
                          <div ref={attachDraftHeroComposerAnchorRef} className="relative z-10">
                            <ChatComposer
                              composerRef={composerRef}
                              composerDraftTarget={composerDraftTarget}
                              environmentId={environmentId}
                              routeKind={routeKind}
                              routeThreadRef={routeThreadRef}
                              draftId={draftId}
                              activeThreadId={activeThreadId}
                              activeThreadEnvironmentId={activeThread?.environmentId}
                              activeThread={activeThread}
                              isServerThread={isServerThread}
                              isLocalDraftThread={isLocalDraftThread}
                              forceExpandedOnMobile={
                                forceExpandedMobileComposer && isDraftHeroState
                              }
                              acceptUntargetedQuotes={!embeddedSideChat}
                              projectSelectionRequired={
                                isLocalDraftThread && activeProject === null
                              }
                              canReferenceLocalFiles={canReferenceLocalFiles}
                              phase={phase}
                              isInterruptible={isThreadInterruptible}
                              isConnecting={isConnecting}
                              isSendBusy={isSendBusy}
                              sendDisabledReason={resolveSendDisabledReason({
                                providerAuthenticationPaused: activeProviderAuthenticationPaused,
                                threadCatchingUp: threadCatchingUp && !activeThread,
                              })}
                              isPreparingWorktree={isPreparingWorktree}
                              pushToTalkStatus={visiblePushToTalkStatus}
                              pushToTalkDisabled={
                                !pushToTalkEnabledRef.current ||
                                pendingUserInputs.length > 0 ||
                                visiblePushToTalkStatus !== null
                              }
                              pushToTalkDisabledReason={
                                pendingUserInputs.length > 0
                                  ? "Answer this question with text"
                                  : null
                              }
                              isApplyingSettings={isApplyingComposerSettings}
                              isInterrupting={isInterrupting}
                              hasQueuedSendNow={hasQueuedGrokMessages}
                              isPromotingQueued={isPromotingQueuedMessages}
                              environmentUnavailable={
                                canQueueLocalMessage ? null : activeEnvironmentUnavailableState
                              }
                              activePendingApproval={activePendingApproval}
                              pendingApprovals={pendingApprovals}
                              pendingUserInputs={pendingUserInputs}
                              activePendingProgress={activePendingProgress}
                              activePendingResolvedAnswers={activePendingResolvedAnswers}
                              activePendingIsResponding={activePendingIsResponding}
                              activePendingDraftAnswers={activePendingDraftAnswers}
                              activePendingQuestionIndex={activePendingQuestionIndex}
                              respondingRequestIds={respondingRequestIds}
                              respondingUserInputRequestIds={respondingUserInputRequestIds}
                              onRespondToActivePendingUserInput={onRespondToUserInput}
                              showPlanFollowUpPrompt={showPlanFollowUpPrompt}
                              activeProposedPlan={activeProposedPlan}
                              activePlan={taskList}
                              sidebarProposedPlan={panelProposedPlan?.plan ?? null}
                              planSidebarLabel={planSidebarLabel}
                              planSidebarOpen={planSidebarOpen}
                              runtimeMode={runtimeMode}
                              interactionMode={interactionMode}
                              lockedProvider={lockedProvider}
                              providerStatuses={providerStatuses as ServerProvider[]}
                              activeProjectDefaultModelSelection={
                                activeProject?.defaultModelSelection
                              }
                              activeThreadModelSelection={activeThread?.modelSelection}
                              activeThreadActivities={activeThread?.activities}
                              persistModelSelectionAsDefault={persistComposerModelDefaults}
                              resolvedTheme={resolvedTheme}
                              settings={settings}
                              keybindings={keybindings}
                              terminalOpen={terminalMainSurfaceActive}
                              gitCwd={gitCwd}
                              promptRef={promptRef}
                              composerImagesRef={composerImagesRef}
                              composerTerminalContextsRef={composerTerminalContextsRef}
                              composerElementContextsRef={composerElementContextsRef}
                              onSend={onSend}
                              onPushToTalkToggle={() => pushToTalkToggleRef.current()}
                              activeProviderAccountSwitch={providerAccountSwitch}
                              onSwitchProviderAccount={requestProviderAccountSwitch}
                              onSignInProviderAccount={beginProviderAccountSwitch}
                              onAddProviderAccount={addClaudeAccount}
                              onRemoveProviderAccount={removeClaudeAccount}
                              onShowProviderAccountSwitch={showProviderAccountSwitch}
                              onManageProviderAccounts={manageProviderAccounts}
                              onApplySettings={onApplyComposerSettings}
                              onPromoteQueued={() => void promoteQueuedMessagesNow()}
                              onInterrupt={onInterrupt}
                              onImplementPlanInNewThread={onImplementPlanInNewThread}
                              onRespondToApproval={onRespondToApproval}
                              onSelectActivePendingUserInputOption={
                                onSelectActivePendingUserInputOption
                              }
                              onAdvanceActivePendingUserInput={onAdvanceActivePendingUserInput}
                              askFewerQuestionsAvailable={askFewerQuestionsAvailable}
                              onPreviousActivePendingUserInputQuestion={
                                onPreviousActivePendingUserInputQuestion
                              }
                              onChangeActivePendingUserInputCustomAnswer={
                                onChangeActivePendingUserInputCustomAnswer
                              }
                              onProviderModelSelect={onProviderModelSelect}
                              toggleInteractionMode={toggleInteractionMode}
                              setInteractionMode={handleInteractionModeChange}
                              handleRuntimeModeChange={handleRuntimeModeChange}
                              handleInteractionModeChange={handleInteractionModeChange}
                              togglePlanSidebar={togglePlanSidebar}
                              scheduleComposerFocus={scheduleComposerFocus}
                              setThreadError={setThreadError}
                              onExpandImage={onExpandTimelineImage}
                            />
                          </div>
                        </div>
                        <div className="min-h-0">
                          <div
                            data-terminal-open={terminalMainSurfaceActive ? "true" : undefined}
                            className="relative z-0"
                          >
                            {showComposerContextStrip && (
                              <div className="pointer-events-auto">
                                <BranchToolbar
                                  environmentId={activeThread.environmentId}
                                  threadId={activeThread.id}
                                  {...(routeKind === "draft" && draftId ? { draftId } : {})}
                                  onEnvModeChange={onEnvModeChange}
                                  startFromOrigin={startFromOrigin}
                                  onStartFromOriginChange={onStartFromOriginChange}
                                  {...(canOverrideServerThreadEnvMode
                                    ? { effectiveEnvModeOverride: envMode }
                                    : {})}
                                  {...(canOverrideServerThreadEnvMode
                                    ? {
                                        activeThreadBranchOverride: activeThreadBranch,
                                        onActiveThreadBranchOverrideChange:
                                          setPendingServerThreadBranch,
                                      }
                                    : {})}
                                  envLocked={envLocked}
                                  onComposerFocusRequest={scheduleComposerFocus}
                                  {...(canCheckoutPullRequestIntoThread
                                    ? { onCheckoutPullRequestRequest: openPullRequestDialog }
                                    : {})}
                                  {...(hasMultipleEnvironments ? { onEnvironmentChange } : {})}
                                  availableEnvironments={logicalProjectEnvironments}
                                />
                              </div>
                            )}
                          </div>
                        </div>
                      </div>
                      <div
                        aria-hidden
                        className="h-[calc(env(safe-area-inset-bottom)+1rem)] sm:h-[calc(env(safe-area-inset-bottom)+1.25rem)]"
                      />
                    </div>
                  </div>
                </div>
              </div>

              {activeThreadRef && activePreviewMiniPlayer ? (
                <ThreadPreviewMiniPlayer
                  key={`${activeThreadKey}:${activePreviewMiniPlayer.tabId}`}
                  threadRef={activeThreadRef}
                  tabId={activePreviewMiniPlayer.tabId}
                  bottomInset={isDraftHeroState ? 0 : floatingFooterBottomInset}
                  activePanelTabId={
                    previewPanelOpen
                      ? (activeRightPanelSurface?.kind === "preview" &&
                          activeRightPanelSurface.resourceId === activePreviewMiniPlayer.tabId) ||
                        (visibleSecondaryRightPanelSurface?.kind === "preview" &&
                          visibleSecondaryRightPanelSurface.resourceId ===
                            activePreviewMiniPlayer.tabId)
                        ? activePreviewMiniPlayer.tabId
                        : (visibleRightPanelPreviewSurface?.resourceId ?? null)
                      : null
                  }
                />
              ) : null}

              {overviewPanelAllowed && overviewPanelWidth !== null && activeThreadRef ? (
                chatOverviewPanelCollapsed ? (
                  <ChatOverviewCollapsedToggle
                    offsetForTopBanner={visibleProviderStatus !== null}
                    hasActiveIndicator={overviewHasActiveIndicator}
                    onExpand={expandOverviewPanel}
                  />
                ) : (
                  <ChatOverviewPanel
                    threadRef={activeThreadRef}
                    isServerThread={isServerThread}
                    resolvedTheme={resolvedTheme}
                    panelWidth={overviewPanelWidth}
                    offsetForTopBanner={visibleProviderStatus !== null}
                    reserveBottomForMiniPlayer={activePreviewMiniPlayer !== null}
                    gitStatus={gitStatusQuery.data ?? null}
                    isGitRepo={isGitRepo}
                    isWorktree={activeThreadWorktreePath !== null}
                    sideChats={embeddedSideChat ? EMPTY_OVERVIEW_SIDE_CHATS : overviewSideChats}
                    sideChatAvailable={sideChatAvailable}
                    taskList={taskList}
                    hasProposedPlan={panelProposedPlan !== null}
                    planSidebarLabel={planSidebarLabel}
                    runningBackgroundTasks={runningBackgroundTasks}
                    terminals={embeddedSideChat ? EMPTY_OVERVIEW_TERMINALS : overviewTerminals}
                    browserTabs={overviewBrowserTabs}
                    browserControllerByTabId={previewControllerByTabId}
                    filesAvailable={activeProject !== null}
                    // Its turn diffs, plan and terminals are its own; the parent's
                    // panel would show the parent's, so they stay out of reach.
                    diffAvailable={!embeddedSideChat && isServerThread && isGitRepo}
                    remoteEnvironmentLabel={overviewRemoteEnvironmentLabel}
                    messageCount={activeThread.messages.length}
                    checkpointCount={turnDiffSummaries.length}
                    onCollapse={collapseOverviewPanel}
                    onOpenDiff={addDiffSurface}
                    onOpenFile={openOverviewFile}
                    onOpenFiles={openOverviewFiles}
                    onOpenSideChat={openOverviewSideChat}
                    onAddSideChat={addSideChatSurface}
                    {...(embeddedSideChat ? {} : { onOpenPlan: openOverviewPlan })}
                    onOpenArtifact={
                      embeddedSideChat ? openEmbeddedOverviewArtifact : openArtifactSurface
                    }
                    {...(isServerThread
                      ? {
                          onRequestArtifact: () => chatAuxDialogsRef.current?.openRequestArtifact(),
                        }
                      : {})}
                    onOpenTerminal={openOverviewTerminal}
                    {...(activeProject !== null && !embeddedSideChat
                      ? { onOpenNewTerminal: addTerminalSurface }
                      : {})}
                    onOpenPort={openOverviewPort}
                    onOpenBrowserTab={openOverviewBrowserTab}
                  />
                )
              ) : null}

              {pendingProviderAccountSwitchInstanceId !== null &&
              providerStatuses.find(
                (provider) => provider.instanceId === pendingProviderAccountSwitchInstanceId,
              )?.driver === "deepcode" ? (
                <ProviderApiKeyAccountDialog
                  environmentId={environmentId}
                  instanceId={pendingProviderAccountSwitchInstanceId}
                  onClose={clearPendingProviderAccountSwitch}
                />
              ) : (
                <ProviderAccountSwitchConfirmation
                  open={pendingProviderAccountSwitchInstanceId !== null}
                  environmentLabel={activeEnvironment?.label ?? null}
                  authenticationPaused={activeProviderAuthenticationPaused}
                  onClose={clearPendingProviderAccountSwitch}
                  onConfirm={() => {
                    const instanceId = pendingProviderAccountSwitchInstanceId;
                    clearPendingProviderAccountSwitch();
                    if (instanceId) void beginProviderAccountSwitch(instanceId);
                  }}
                />
              )}

              <SwitchUsageLockedThreadsDialog
                open={
                  pendingUsageLockedSwitch !== null && pendingUsageLockedSwitch.threads.length > 0
                }
                targetModelName={pendingUsageLockedSwitch?.targetModelName ?? ""}
                threads={pendingUsageLockedSwitch?.threads ?? []}
                mode={pendingUsageLockedSwitch?.mode ?? "before-switch"}
                onClose={() => setPendingUsageLockedSwitch(null)}
                onConfirm={(selectedIds) => {
                  const pending = pendingUsageLockedSwitch;
                  setPendingUsageLockedSwitch(null);
                  if (!pending) return;
                  pending.applyThisChat?.();
                  if (selectedIds.length > 0) {
                    const selectedSet = new Set(selectedIds);
                    const chosen = pending.threads.filter((thread) => selectedSet.has(thread.id));
                    void resumeUsageLockedChoices(chosen);
                  }
                }}
              />

              {pullRequestDialogState ? (
                <PullRequestThreadDialog
                  key={pullRequestDialogState.key}
                  open
                  environmentId={activeThread.environmentId}
                  threadId={activeThread.id}
                  cwd={activeProject?.workspaceRoot ?? null}
                  initialReference={pullRequestDialogState.initialReference}
                  onOpenChange={(open) => {
                    if (!open) {
                      closePullRequestDialog();
                    }
                  }}
                  onPrepared={handlePreparedPullRequestThread}
                />
              ) : null}
            </div>
            {/* end chat column */}
          </div>
          {/* end horizontal flex container */}
        </div>
        <ChatLoadIndicator visible={chatTransitionPhase === "loading-indicator"} />
      </div>

      {!shouldUsePlanSidebarSheet && activeThreadRef ? (
        <RightPanelTabs
          key={routeThreadKey}
          mode="inline"
          open={visibleRightPanelOpen}
          maximized={rightPanelMaximized}
          panelWidth={rightPanelWidth}
          onPanelWidthChange={setRightPanelWidth}
          layoutControls={panelLayoutControls}
          surfaces={rightPanelSurfaces}
          activeSurfaceId={activeRightPanelSurface?.id ?? null}
          secondarySurfaceId={visibleSecondaryRightPanelSurface?.id ?? null}
          pendingSurfaceIds={pendingFileSurfaceIds}
          previewSessions={activePreviewState.sessions}
          previewControllerByTabId={previewControllerByTabId}
          floatingPreviewTabIds={floatingPreviewTabIds}
          terminalLabelsById={activeTerminalLabelsById}
          sideChatStatusByThreadId={sideChatStatusByThreadId}
          onActivate={activateRightPanelSurface}
          onOpenInSplit={openRightPanelSurfaceInSplit}
          onOpenKindInSplit={openKindInRightPanelSplit}
          onToggleSplit={toggleRightPanelSplit}
          onSwapSplit={swapRightPanelSplitPanes}
          onCloseSplit={closeRightPanelSplit}
          splitShortcutLabel={shortcutLabelForCommand(keybindings, "rightPanel.toggleSplit")}
          onCloseSurface={closeRightPanelSurface}
          onCloseOtherSurfaces={closeOtherRightPanelSurfaces}
          onCloseSurfacesToRight={closeRightPanelSurfacesToRight}
          onCloseAllSurfaces={closeAllRightPanelSurfaces}
          onReorderSurface={reorderRightPanelSurface}
          onRenameSurface={renameRightPanelSurface}
          onCopyFilePath={copyRightPanelFilePath}
          onCopySideChatId={copySideChatId}
          onAddBrowser={createBrowserSurface}
          onAddSimulator={addSimulatorSurface}
          onAddTerminal={addTerminalSurface}
          onAddCode={addCodeSurface}
          onAddDiff={addDiffSurface}
          onAddFiles={addFilesSurface}
          onAddSideChat={addSideChatSurface}
          browserAvailable={isPreviewSupportedInRuntime()}
          simulatorAvailable={isPreviewSupportedInRuntime()}
          codeAvailable={activeProject !== null}
          diffAvailable={isServerThread && isGitRepo}
          filesAvailable={activeProject !== null}
          sideChatAvailable={sideChatAvailable}
          artifactMenu={artifactMenu}
        >
          {inlineRightPanelContent}
        </RightPanelTabs>
      ) : null}
      {shouldUsePlanSidebarSheet && activeThreadRef ? (
        <RightPanelSheet
          key={routeThreadKey}
          open={visibleRightPanelOpen}
          onClose={planSidebarOpen ? closePlanSidebar : closePreviewPanel}
        >
          <RightPanelTabs
            mode="sheet"
            layoutControls={sheetCloseControls}
            surfaces={rightPanelSurfaces}
            activeSurfaceId={activeRightPanelSurface?.id ?? null}
            pendingSurfaceIds={pendingFileSurfaceIds}
            previewSessions={activePreviewState.sessions}
            previewControllerByTabId={previewControllerByTabId}
            floatingPreviewTabIds={floatingPreviewTabIds}
            terminalLabelsById={activeTerminalLabelsById}
            sideChatStatusByThreadId={sideChatStatusByThreadId}
            onActivate={activateRightPanelSurface}
            onCloseSurface={closeRightPanelSurface}
            onCloseOtherSurfaces={closeOtherRightPanelSurfaces}
            onCloseSurfacesToRight={closeRightPanelSurfacesToRight}
            onCloseAllSurfaces={closeAllRightPanelSurfaces}
            onReorderSurface={reorderRightPanelSurface}
            onRenameSurface={renameRightPanelSurface}
            onCopyFilePath={copyRightPanelFilePath}
            onCopySideChatId={copySideChatId}
            onAddBrowser={createBrowserSurface}
            onAddSimulator={addSimulatorSurface}
            onAddTerminal={addTerminalSurface}
            onAddCode={addCodeSurface}
            onAddDiff={addDiffSurface}
            onAddFiles={addFilesSurface}
            onAddSideChat={addSideChatSurface}
            browserAvailable={isPreviewSupportedInRuntime()}
            simulatorAvailable={isPreviewSupportedInRuntime()}
            codeAvailable={activeProject !== null}
            diffAvailable={isServerThread && isGitRepo}
            filesAvailable={activeProject !== null}
            sideChatAvailable={sideChatAvailable}
            artifactMenu={artifactMenu}
          >
            {rightPanelContent}
          </RightPanelTabs>
        </RightPanelSheet>
      ) : null}

      {/* Phones and tablets: recording takes over the screen until Done or Cancel. */}
      {voiceNoteStream !== null && hasCoarsePointer ? (
        <VoiceNoteRecordingOverlay
          stream={voiceNoteStream}
          onDone={() => pushToTalkToggleRef.current()}
          onCancel={() => pushToTalkCancelRef.current()}
        />
      ) : null}
      <ChatAuxDialogs
        dialogsRef={chatAuxDialogsRef}
        activeThreadKey={activeThreadKey}
        activeThreadRef={activeThreadRef}
        activeThreadEnvironmentId={activeThread.environmentId}
        activeThreadId={activeThread.id}
        isServerThread={isServerThread}
        isPhonePortraitViewport={isPhonePortraitViewport}
        branchRestoreTargetName={localCheckoutBranchMismatch?.threadBranch ?? null}
        onConfirmBranchRestore={() => {
          void handleSwitchCheckoutToThread();
        }}
        onApplyImageMarkup={applyImageMarkup}
        onArtifactRequested={(detail) => openArtifactSurface({ summary: detail })}
      />
    </div>
  );

  return (
    <ExpandedImagePreviewProvider
      fullScreenMobile={isPhonePortraitViewport}
      onOpen={onExpandTimelineImage}
    >
      {activeThreadRef && isPreviewSupportedInRuntime() ? (
        <PreviewSessionHydrator threadRef={activeThreadRef} />
      ) : null}
      {activeThreadRef ? (
        <PreviewDownloadDirectorySync
          environmentId={activeThreadRef.environmentId}
          threadId={activeThreadRef.threadId}
          projectId={activeThread?.projectId}
          browserProfileThreadId={activeThread?.browserProfileThreadId}
          cwd={gitStatusCwd}
        />
      ) : null}
      {chatLayout}
    </ExpandedImagePreviewProvider>
  );
}
