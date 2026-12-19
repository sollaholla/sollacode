import {
  activeThreadCapacityWait,
  providerMessageCapacityWait,
  providerMessageProgress,
  sharedTurnState,
  sharedAgentStatus,
  isSharedTurnActive,
} from "@t3tools/client-runtime/state/queued-turn-promotion";
import { useCallback, useMemo, useState } from "react";
import { PENDING_WORK_WAITING_FOR_PROVIDER_CAPACITY } from "@t3tools/contracts";
import { describeRunningBackgroundTasks } from "@t3tools/client-runtime/state/thread-activity";
import { threadEnvironment } from "../../../state/threads";
import { useAtomCommand } from "../../../state/use-atom-command";
import { beginComposerImageDrag, endComposerImageDrag } from "~/lib/composerImageDrop";
import { cn } from "~/lib/utils";
import { describePendingTurnStart, formatCapacityQueueStatusLabel } from "../../ChatView.logic";
import { ChatNotificationHighlight } from "../../chat/ChatNotificationHighlight";
import { MessagesTimeline } from "../../chat/MessagesTimeline";
import { TIMELINE_CONTENT_MAX_WIDTH } from "../../chat/MessagesTimeline.logic";
import { PersistentThreadTerminalDrawer } from "../../chat/PersistentThreadTerminal";
import { ProviderAccountSwitchOverlay } from "../../chat/ProviderAccountSwitchOverlay";
import { ProviderStatusBanner } from "../../chat/ProviderStatusBanner";
import {
  ProviderUsageBar,
  ProviderUsagePlacementRow,
  providerUsageDetailsSide,
} from "../../chat/ProviderUsageBar";
import { ThreadSyncOverlay } from "../../chat/ThreadSyncStatusPill";
import { TimelineScrollToEndButton } from "../../chat/TimelineScrollToEndButton";
import { VoiceTranscriptionStatusChip } from "../../chat/VoiceTranscriptionStatusChip";
import {
  EMPTY_PROVIDER_SKILLS,
  EMPTY_PROVIDER_SLASH_COMMANDS,
  type ChatViewContentProps,
} from "../chatViewTypes";
import type { ChatViewActions } from "../useChatViewActions";
import type { ChatViewRightPanel } from "../useChatViewRightPanel";
import type { ChatViewThreadState } from "../useChatViewThreadState";
import type { ChatViewTimelineState } from "../useChatViewTimelineState";
import type { ActiveChatThread } from "./ChatViewHeader";

export interface ChatViewTimelinePaneProps {
  readonly props: ChatViewContentProps;
  readonly activeThread: ActiveChatThread;
  readonly threadState: ChatViewThreadState;
  readonly timelineState: ChatViewTimelineState;
  readonly rightPanel: ChatViewRightPanel;
  readonly actions: ChatViewActions;
}

export function ChatViewTimelinePane({
  props,
  activeThread,
  threadState,
  timelineState,
  rightPanel,
  actions,
}: ChatViewTimelinePaneProps) {
  const {
    environmentId,
    embeddedSideChat,
    chatViewRootRef,
    chatMainPaneEl,
    rightPanelMaximized,
    chatTransitionPhase,
    chatTransitionExpired,
    threadSyncPhase,
    threadDetailLoading,
    routeThreadKey,
    threadEnvironmentUnreachable,
    hasOlderThreadHistory,
    olderHistoryMessageCount,
    olderHistoryLoading,
    loadOlderThreadHistory,
    timestampFormat,
    resolvedTheme,
    diffThemeName,
    isFileDragOverTimeline,
    isRevertingCheckpoint,
    terminalFocusRequestId,
    legendListRef,
    storeSetTerminalFullscreen,
    terminalMainSurfaceActive,
    phoneTerminalLayout,
    terminalFullscreen,
    isServerThread,
    activeThreadKey,
    activeEnvironment,
    activeThreadRef,
    activeLatestTurn,
    latestTurnSettled,
    activeEnvironmentUnavailable,
    showThreadSyncOverlay,
    scrollToEndChipVisible,
    providerStatuses,
  } = threadState;
  const {
    refreshProviderUsage,
    redeemProviderUsageReset,
    isThreadInterruptible,
    isCompactAndContinueBusy,
    compactionOperationStage,
    isResumeIncompleteTurnBusy,
    resumableAssistantMessageId,
    deliveryProvider,
    activePendingUserInput,
    proposedPlanStatuses,
    proposedPlanMarkdowns,
    visiblePushToTalkStatus,
    visiblePushToTalkLabel,
    serverPendingWork,
    visibleStartupAutoResumePending,
    runningBackgroundTasks,
    sendingNowIdSet,
    visibleAgentAutoResumePending,
    timelineIsWorking,
    showsBackgroundWork,
    timelineWorkStartedAt,
    timelineEntries,
    unavailableImageIds,
    onMarkImageUnavailable,
    resumableRuntimeErrorActivityId,
    pendingMessageIds,
    deliveredMessageIds,
    newestUserMessageId,
    unsentMessage,
    sendUnsentMessageAgain,
    isDraftHeroState,
    providerUsagePlacement,
    turnDiffSummaryByAssistantMessageId,
    revertTurnCountByUserMessageId,
    gitCwd,
    keybindings,
    activeProviderStatus,
    providerAccountSwitch,
    providerAccountSwitchCancelling,
    providerAccountSwitchHidden,
    providerAccountSwitchSubmittingCode,
    providerAuthOpensHere,
    requestProviderAccountSwitch,
    showProviderAccountSwitch,
    dismissProviderAccountSwitch,
    retryProviderAccountSwitch,
    cancelActiveProviderAccountSwitch,
    submitActiveProviderAuthenticationCode,
    openProviderAuthenticationLink,
    openProviderAuthenticationLinkHere,
    providerStatusBannerKey,
    providerStatusScopeKey,
    setDismissedProviderBannerByScope,
    visibleProviderStatus,
    hasOverlayTimelineTopBanner,
    activeWorkspaceRoot,
    turnFileReferences,
    activeTerminalLaunchContext,
    splitTerminalShortcutLabel,
    splitTerminalVerticalShortcutLabel,
    newTerminalShortcutLabel,
    closeTerminalShortcutLabel,
  } = timelineState;
  const activeTurnId =
    activeThread.session?.status === "running" ? activeThread.session.activeTurnId : null;
  const starting = !!serverPendingWork;
  const progress = useMemo(
    () =>
      activeTurnId || starting
        ? providerMessageProgress(activeThread.activities, newestUserMessageId, activeTurnId)
        : null,
    [activeThread.activities, newestUserMessageId, activeTurnId, starting],
  );
  const capacityWait = useMemo(
    () =>
      activeTurnId || starting
        ? (providerMessageCapacityWait(
            activeThread.activities,
            newestUserMessageId,
            activeTurnId,
          ) ?? activeThreadCapacityWait(activeThread.activities, activeTurnId))
        : null,
    [activeThread.activities, newestUserMessageId, activeTurnId, starting],
  );
  const waitingForSlot = progress === "waiting" || capacityWait !== null;
  const effectiveDeliveryProvider = useMemo(() => {
    const fromCapacityWait = deliveryProvider.resolveByInstanceId(capacityWait?.providerInstanceId);
    if (fromCapacityWait) return fromCapacityWait;
    if (!timelineIsWorking) {
      return {
        name: deliveryProvider.requestedName,
        receiptsExpected: deliveryProvider.requestedReceiptsExpected,
      };
    }
    return {
      name: deliveryProvider.name,
      receiptsExpected: deliveryProvider.receiptsExpected,
    };
  }, [capacityWait?.providerInstanceId, deliveryProvider, timelineIsWorking]);
  const promoteCapacityQueue = useAtomCommand(threadEnvironment.promoteCapacityQueue, {
    reportFailure: false,
  });
  const [isPromotingCapacityQueue, setIsPromotingCapacityQueue] = useState(false);
  const canPromoteCapacityQueue =
    waitingForSlot &&
    !timelineIsWorking &&
    capacityWait !== null &&
    capacityWait.queuePosition !== null &&
    capacityWait.queuePosition > 1;
  const onPromoteCapacityQueue = useCallback(() => {
    if (isPromotingCapacityQueue || !canPromoteCapacityQueue) return;
    setIsPromotingCapacityQueue(true);
    void promoteCapacityQueue({
      environmentId: activeThread.environmentId,
      input: { threadId: activeThread.id },
    }).finally(() => {
      setIsPromotingCapacityQueue(false);
    });
  }, [
    activeThread.environmentId,
    activeThread.id,
    canPromoteCapacityQueue,
    isPromotingCapacityQueue,
    promoteCapacityQueue,
  ]);
  const handoff = useMemo(
    () => sharedTurnState(activeThread.activities, activeTurnId),
    [activeThread.activities, activeTurnId],
  );

  const {
    onTimelineFileDragEnter,
    onTimelineFileDragOver,
    onTimelineFileDragLeave,
    onTimelineFileDrop,
    addTerminalContextToDraft,
    restoredTimelineScroll,
    timelineLiveFollowEnabled,
    cancelTimelineLiveFollowForUserNavigation,
    scrollToEnd,
    onIsAtEndChange,
    onTimelineScrollStateChange,
  } = rightPanel;
  const {
    onImplementTimelinePlan,
    renderUsageClaudeAccounts,
    onExpandTimelineImage,
    onTimelineCompactAndContinue,
    onTimelineResumeIncompleteTurn,
    onOpenTurnDiff,
    onRevertUserMessage,
    onDeleteMessage,
    onEditUserMessage,
    onReplyToMessage,
    handleTimelineInitialSettle,
    canSettleInitialChatLoad,
  } = actions;

  return (
    <>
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
          onRetry={retryProviderAccountSwitch}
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
            selectedModelSelection={timelineState.providerUsageModelSelection}
            detailsSide={providerUsageDetailsSide(true)}
            onRefreshProvider={refreshProviderUsage}
            onSwitchUser={requestProviderAccountSwitch}
            onUseReset={redeemProviderUsageReset}
            renderAccounts={renderUsageClaudeAccounts}
            activeSwitch={providerAccountSwitch}
            onShowAccountSwitch={showProviderAccountSwitch}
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
          deliveryProviderName={effectiveDeliveryProvider.name}
          deliveryReceiptsExpected={effectiveDeliveryProvider.receiptsExpected}
          // While a turn runs here the message waits for that turn first, and
          // "Queued" says so.
          deliveryWaitingForCapacity={
            waitingForSlot ||
            (!timelineIsWorking &&
              serverPendingWork?.waitingFor === PENDING_WORK_WAITING_FOR_PROVIDER_CAPACITY)
          }
          deliveryCapacityWait={waitingForSlot ? capacityWait : null}
          unsentMessage={unsentMessage}
          sendingAgainMessageIds={sendingNowIdSet}
          onSendAgain={sendUnsentMessageAgain}
          newestUserMessageId={newestUserMessageId}
          // Whenever the composer offers a stop button, the transcript has
          // to say something is running. Interruptible pending work — a
          // turn being recovered — is not `running`, so the timeline stayed
          // silent while the composer showed a red stop: a state that
          // looked active but never said "Working" (reported 2026-09-01).
          isWorking={
            waitingForSlot || timelineIsWorking || isThreadInterruptible || showsBackgroundWork
          }
          pendingContinuation={visibleAgentAutoResumePending || visibleStartupAutoResumePending}
          receivedBy={
            progress === "received" && timelineIsWorking ? effectiveDeliveryProvider.name : null
          }
          sharedModeActive={isSharedTurnActive(handoff)}
          canPromoteCapacityQueue={canPromoteCapacityQueue}
          isPromotingCapacityQueue={isPromotingCapacityQueue}
          onPromoteCapacityQueue={canPromoteCapacityQueue ? onPromoteCapacityQueue : undefined}
          workingStatusLabel={
            sharedAgentStatus(handoff, effectiveDeliveryProvider.name) ??
            (waitingForSlot
              ? formatCapacityQueueStatusLabel({
                  providerName: effectiveDeliveryProvider.name,
                  capacityWait,
                })
              : // A steer held behind a running subagent stays plain "Working":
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
                              requestedProviderInstanceId: deliveryProvider.requestedInstanceId,
                              providerName: effectiveDeliveryProvider.name,
                              capacityWait,
                            }) ?? "Recovering the interrupted response")
                          : // A turn that happens to have compacted earlier is just a
                            // turn; labelling the rest of it "Continuing after
                            // compaction" pins an implementation detail to the status
                            // line long after it stopped being what is happening. The
                            // default elapsed "Working for X" is the honest read.
                            null)
          }
          activeTurnInProgress={timelineIsWorking || !latestTurnSettled}
          activeTurnStartedAt={timelineWorkStartedAt}
          listRef={legendListRef}
          timelineEntries={timelineEntries}
          latestTurn={activeLatestTurn}
          runningTurnId={
            activeThread.session?.status === "running" ? activeThread.session.activeTurnId : null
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
          unavailableImageIds={unavailableImageIds}
          onMarkImageUnavailable={onMarkImageUnavailable}
          markdownCwd={gitCwd ?? undefined}
          resolvedTheme={resolvedTheme}
          diffThemeName={diffThemeName}
          timestampFormat={timestampFormat}
          workspaceRoot={activeWorkspaceRoot}
          skills={activeProviderStatus?.skills ?? EMPTY_PROVIDER_SKILLS}
          slashCommands={activeProviderStatus?.slashCommands ?? EMPTY_PROVIDER_SLASH_COMMANDS}
          followEnd={timelineLiveFollowEnabled}
          initialScrollAtEnd={restoredTimelineScroll?.followEnd ?? true}
          initialScrollOffset={
            restoredTimelineScroll?.followEnd === false ? restoredTimelineScroll.scrollOffset : null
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
          embeddedSideChat={embeddedSideChat}
          localSearchAvailable={
            !terminalMainSurfaceActive && !isDraftHeroState && !rightPanelMaximized
          }
          chatPaneElement={chatMainPaneEl}
          chatRootRef={chatViewRootRef}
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
    </>
  );
}
