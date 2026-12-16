import { connectionStatusTitle } from "@t3tools/client-runtime/connection";
import { type ServerProvider } from "@t3tools/contracts";
import { MessageSquareIcon } from "lucide-react";
import { cn } from "~/lib/utils";
import { BranchToolbar } from "../../BranchToolbar";
import { resolveSendDisabledReason } from "../../ChatView.logic";
import { ComposerAgentCall } from "../../agentCall/ComposerAgentCall";
import { WaitingOnYouComposerTag } from "../../agents/WaitingOnYouComposerTag";
import { detachWaitingOnYou } from "../../agents/waitingOnYouAttachment";
import { ChatComposer } from "../../chat/ChatComposer";
import { ComposerBannerStack } from "../../chat/ComposerBannerStack";
import { ComposerConnectionChip } from "../../chat/ComposerConnectionChip";
import { ComposerStatusRail } from "../../chat/ComposerStatusRail";
import { DraftHeroHeadline } from "../../chat/DraftHeroHeadline";
import { OfflineOutboxChip } from "../../chat/OfflineOutbox";
import { PreviewHandBackBar } from "../../chat/PreviewHandBackBar";
import { ProjectFolderMissingBanner } from "../../chat/ProjectFolderMissingBanner";
import { ProviderUsageBar, providerUsageDetailsSide } from "../../chat/ProviderUsageBar";
import { SharedBackendQueueChip } from "../../chat/SharedBackendQueueChip";
import { ShipItCtaBar } from "../../chat/ShipItCtaBar";
import { ShipItRocketOverlay } from "../../chat/ShipItRocketOverlay";
import { SideChatSessionIcon } from "../../chat/SideChatSessionIcon";
import { TerminalSessionIcon } from "../../chat/TerminalSessionIcon";
import { ThreadPausedCard } from "../../chat/ThreadPausedCard";
import { VoiceTranscriptionStatusChip } from "../../chat/VoiceTranscriptionStatusChip";
import {
  COMPOSER_STATUS_COUNT_CHIP_CLASS_NAME,
  COMPOSER_WORKING_CHIP_CLASS_NAME,
} from "../../chat/composerStatusIconChip";
import {
  MOBILE_COMPOSER_VIEW_TRANSITION_NAME,
  MOBILE_DRAFT_HEADLINE_VIEW_TRANSITION_NAME,
} from "../../chat/draftHeroTransition";
import type { ChatViewActions } from "../useChatViewActions";
import type { ChatViewRightPanel } from "../useChatViewRightPanel";
import type { ChatViewThreadState } from "../useChatViewThreadState";
import type { ChatViewTimelineState } from "../useChatViewTimelineState";
import type { ActiveChatThread } from "./ChatViewHeader";

export interface ChatViewComposerSectionProps {
  readonly activeThread: ActiveChatThread;
  readonly threadState: ChatViewThreadState;
  readonly timelineState: ChatViewTimelineState;
  readonly rightPanel: ChatViewRightPanel;
  readonly actions: ChatViewActions;
}

export function ChatViewComposerSection({
  activeThread,
  threadState,
  timelineState,
  rightPanel,
  actions,
}: ChatViewComposerSectionProps) {
  const {
    environmentId,
    threadId,
    routeKind,
    forceExpandedMobileComposer,
    embeddedSideChat,
    draftId,
    routeThreadRef,
    threadCatchingUp,
    composerDraftTarget,
    settings,
    timestampFormat,
    navigate,
    resolvedTheme,
    promptRef,
    composerImagesRef,
    composerTerminalContextsRef,
    composerElementContextsRef,
    composerRef,
    isConnecting,
    hostRepairStartingErrorKey,
    hostRepairStartedErrorKey,
    setPendingServerThreadBranch,
    setComposerOverlayElement,
    composerOverlayHeight,
    phoneComposerFocused,
    phoneVisualViewportBottomInset,
    terminalMainSurfaceActive,
    isServerThread,
    activeThreadKey,
    activeProviderAuthenticationPaused,
    hostRepairErrorKey,
    runtimeMode,
    interactionMode,
    isLocalDraftThread,
    canCheckoutPullRequestIntoThread,
    activeThreadId,
    activeTerminalActivity,
    persistComposerModelDefaults,
    activeSideChatActivity,
    waitingOnYouAttachment,
    isHandingBackPreviewTabs,
    visibleTakenOverPreviewTabs,
    handBackTakenOverPreviewTabs,
    focusTakenOverPreviewTab,
    planSidebarOpen,
    activeProjectRef,
    activeProject,
    handleMainSurfaceChange,
    outboxMessages,
    outboxChipPhase,
    retryOutboxMessage,
    canReferenceLocalFiles,
    activeEnvironmentUnavailable,
    canQueueLocalMessage,
    activeEnvironmentUnavailableState,
    connectionChipShown,
    handleReconnectActiveEnvironment,
    logicalProjectEnvironments,
    hasMultipleEnvironments,
    openPullRequestDialog,
    lockedProvider,
    providerStatuses,
  } = threadState;
  const {
    refreshProviderUsage,
    redeemProviderUsageReset,
    askFewerQuestionsAvailable,
    providerUsageModelSelection,
    phase,
    isThreadInterruptible,
    isResumeIncompleteTurnBusy,
    isApplyingComposerSettings,
    isInterrupting,
    pendingApprovals,
    pendingUserInputs,
    respondingRequestIds,
    respondingUserInputRequestIds,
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
    planSidebarLabel,
    showPlanFollowUpPrompt,
    activePendingApproval,
    hasFocusedPhonePendingAnswer,
    isPreparingWorktree,
    isSendBusy,
    isWorking,
    threadSharedBackendState,
    visiblePushToTalkStatus,
    visiblePushToTalkLabel,
    pushToTalkEnabledRef,
    pushToTalkToggleRef,
    queuedMessagesChip,
    hasQueuedGrokMessages,
    isPromotingQueuedMessages,
    isDraftHeroState,
    providerUsagePlacement,
    dockPhoneDraftComposer,
    chatFooterLayout,
    gitCwd,
    keybindings,
    providerAccountSwitch,
    beginProviderAccountSwitch,
    requestProviderAccountSwitch,
    showProviderAccountSwitch,
    showComposerContextStrip,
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
    handleRuntimeModeChange,
    handleInteractionModeChange,
    toggleInteractionMode,
    togglePlanSidebar,
    openWorkingSideChat,
    openWorkingTerminal,
    canOverrideServerThreadEnvMode,
    envMode,
    activeThreadBranch,
    startFromOrigin,
  } = rightPanel;
  const {
    composerBannerItems,
    promoteQueuedMessagesNow,
    onSend,
    onApplyComposerSettings,
    threadPause,
    onResumePausedClicked,
    stagePausedProvider,
    stagePausedModel,
    stagePausedEffort,
    undoPausedStaged,
    onInterrupt,
    onImplementPlanInNewThread,
    addingClaudeAccount,
    addClaudeAccount,
    removeClaudeAccount,
    manageProviderAccounts,
    onProviderModelSelect,
    renderUsageClaudeAccounts,
    onEnvModeChange,
    onStartFromOriginChange,
    onExpandTimelineImage,
    activeShipItCta,
    shipItRocketLaunch,
    dismissShipItCta,
    onConfirmShipIt,
    handleShipItRocketComplete,
  } = actions;

  return (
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
                      className="inline-flex items-center gap-1.5 rounded-full bg-accent px-3 py-1 text-foreground max-sm:min-h-11 max-sm:px-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      aria-pressed
                    >
                      <MessageSquareIcon className="size-3" />
                      Chat
                    </button>
                    <button
                      type="button"
                      className="inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-muted-foreground transition-colors hover:text-foreground max-sm:min-h-11 max-sm:px-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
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
                activeSwitch={providerAccountSwitch}
                onShowAccountSwitch={showProviderAccountSwitch}
              />
            ) : null
          }
          actions={
            (connectionChipShown && activeEnvironmentUnavailableState) ||
            threadSharedBackendState?.phase === "queued" ||
            activeSideChatActivity ||
            activeTerminalActivity ||
            queuedMessagesChip ||
            providerTasksChip ||
            outboxChipPhase !== "hidden" ? (
              <>
                {threadSharedBackendState?.phase === "queued" ? (
                  <SharedBackendQueueChip
                    state={threadSharedBackendState}
                    onCancel={() => void onInterrupt()}
                    isCancelling={isInterrupting}
                  />
                ) : null}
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
                      activeEnvironmentUnavailableState.connection.phase === "connecting" ||
                      activeEnvironmentUnavailableState.connection.phase === "reconnecting"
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
              onStageProvider={stagePausedProvider}
              onStageModel={stagePausedModel}
              onStageEffort={stagePausedEffort}
              onUndoStaged={undoPausedStaged}
              onDismiss={dismissThreadError}
              onResetSession={() => void resetFailedThreadSession()}
              {...(hostRepairErrorKey && hostRepairStartedErrorKey !== hostRepairErrorKey
                ? { onFixWithAi: () => void startHostRepairForThreadError() }
                : {})}
              fixingWithAi={
                hostRepairErrorKey !== null && hostRepairStartingErrorKey === hostRepairErrorKey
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
          {activeShipItCta && activePendingApproval === null && pendingUserInputs.length === 0 ? (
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
                    forceExpandedOnMobile={forceExpandedMobileComposer && isDraftHeroState}
                    acceptUntargetedQuotes={!embeddedSideChat}
                    projectSelectionRequired={isLocalDraftThread && activeProject === null}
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
                      pendingUserInputs.length > 0 ? "Answer this question with text" : null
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
                    activeProjectDefaultModelSelection={activeProject?.defaultModelSelection}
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
                    addingProviderAccount={addingClaudeAccount}
                    onAddProviderAccount={addClaudeAccount}
                    onRemoveProviderAccount={removeClaudeAccount}
                    onShowProviderAccountSwitch={showProviderAccountSwitch}
                    onManageProviderAccounts={manageProviderAccounts}
                    onApplySettings={
                      // While paused, Apply is the card's Resume: one action, one path.
                      threadPause !== null ? () => onResumePausedClicked() : onApplyComposerSettings
                    }
                    onPromoteQueued={() => void promoteQueuedMessagesNow()}
                    onInterrupt={onInterrupt}
                    onImplementPlanInNewThread={onImplementPlanInNewThread}
                    onRespondToApproval={onRespondToApproval}
                    onSelectActivePendingUserInputOption={onSelectActivePendingUserInputOption}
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
                              onActiveThreadBranchOverrideChange: setPendingServerThreadBranch,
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
  );
}
