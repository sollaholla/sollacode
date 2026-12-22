import { useCallback } from "react";

import { PullRequestThreadDialog } from "../../PullRequestThreadDialog";
import { ChatOverviewCollapsedToggle, ChatOverviewPanel } from "../../chat/ChatOverviewPanel";
import type { ExpandedImagePreview } from "../../chat/ExpandedImagePreview";
import { ProviderAccountActionDialog } from "../../chat/ProviderAccountActionDialog";
import { SwitchUsageLockedThreadsDialog } from "../../chat/SwitchUsageLockedThreadsDialog";
import { timelineImagePreview } from "../../chat/timelineImageGallery";
import { ThreadPreviewMiniPlayer } from "../../preview/ThreadPreviewMiniPlayer";
import { EMPTY_OVERVIEW_SIDE_CHATS, EMPTY_OVERVIEW_TERMINALS } from "../chatViewTypes";
import type { ChatViewActions } from "../useChatViewActions";
import type { ChatViewRightPanel } from "../useChatViewRightPanel";
import type { ChatViewThreadState } from "../useChatViewThreadState";
import type { ChatViewTimelineState } from "../useChatViewTimelineState";
import type { ActiveChatThread } from "./ChatViewHeader";

export interface ChatViewPaneOverlaysProps {
  readonly activeThread: ActiveChatThread;
  readonly threadState: ChatViewThreadState;
  readonly timelineState: ChatViewTimelineState;
  readonly rightPanel: ChatViewRightPanel;
  readonly actions: ChatViewActions;
}

export function ChatViewPaneOverlays({
  activeThread,
  threadState,
  timelineState,
  rightPanel,
  actions,
}: ChatViewPaneOverlaysProps) {
  const {
    environmentId,
    embeddedSideChat,
    chatOverviewPanelCollapsed,
    overviewPanelWidth,
    resolvedTheme,
    chatAuxDialogsRef,
    pullRequestDialogState,
    floatingFooterBottomInset,
    isServerThread,
    activeThreadKey,
    activeEnvironment,
    activeProviderAuthenticationPaused,
    activeThreadRef,
    activeRightPanelSurface,
    visibleSecondaryRightPanelSurface,
    visibleRightPanelPreviewSurface,
    previewControllerByTabId,
    activePreviewMiniPlayer,
    previewPanelOpen,
    sideChatAvailable,
    activeProject,
    closePullRequestDialog,
    handlePreparedPullRequestThread,
    providerStatuses,
  } = threadState;
  const {
    panelProposedPlan,
    taskList,
    planSidebarLabel,
    runningBackgroundTasks,
    isDraftHeroState,
    turnDiffSummaries,
    gitStatusQuery,
    pendingProviderAccountAction,
    confirmProviderAccountSwitch,
    clearPendingProviderAccountSwitch,
    visibleProviderStatus,
    activeThreadWorktreePath,
    isGitRepo,
    timelineEntries,
    timelineImages,
    unavailableImageIds,
    onMarkImageUnavailable,
  } = timelineState;
  const {
    addDiffSurface,
    openArtifactSurface,
    addSideChatSurface,
    addTerminalSurface,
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
  } = rightPanel;
  const {
    pendingUsageLockedSwitch,
    setPendingUsageLockedSwitch,
    resumeUsageLockedChoices,
    applySimilarConfigChoices,
    renderUsageClaudeAccounts,
    onExpandTimelineImage,
  } = actions;

  const openOverviewImage = useCallback(
    (imageId: string, fallback: ExpandedImagePreview) => {
      if (!activeThreadRef) {
        onExpandTimelineImage(fallback);
        return;
      }
      onExpandTimelineImage(
        timelineImagePreview(
          timelineEntries,
          { environmentId: activeThreadRef.environmentId, threadId: activeThreadRef.threadId },
          imageId,
          fallback,
          unavailableImageIds,
        ),
      );
    },
    [activeThreadRef, onExpandTimelineImage, timelineEntries, unavailableImageIds],
  );

  return (
    <>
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
                  visibleSecondaryRightPanelSurface.resourceId === activePreviewMiniPlayer.tabId)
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
            archivedSideChats={
              embeddedSideChat ? EMPTY_OVERVIEW_SIDE_CHATS : rightPanel.overviewArchivedSideChats
            }
            sideChatAvailable={sideChatAvailable}
            taskList={taskList}
            hasProposedPlan={panelProposedPlan !== null}
            planSidebarLabel={planSidebarLabel}
            runningBackgroundTasks={runningBackgroundTasks}
            images={timelineImages}
            onOpenImage={openOverviewImage}
            onImageUnavailable={onMarkImageUnavailable}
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
            onOpenArchivedSideChat={rightPanel.openOverviewArchivedSideChat}
            onRestoreArchivedSideChat={rightPanel.restoreOverviewArchivedSideChat}
            onAddSideChat={addSideChatSurface}
            {...(embeddedSideChat ? {} : { onOpenPlan: openOverviewPlan })}
            onOpenArtifact={embeddedSideChat ? openEmbeddedOverviewArtifact : openArtifactSurface}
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

      <ProviderAccountActionDialog
        environmentId={environmentId}
        environmentLabel={activeEnvironment?.label ?? null}
        pending={pendingProviderAccountAction}
        providers={providerStatuses}
        authenticationPaused={activeProviderAuthenticationPaused}
        onClose={clearPendingProviderAccountSwitch}
        onConfirm={confirmProviderAccountSwitch}
        renderClaudeAccounts={renderUsageClaudeAccounts}
      />

      <SwitchUsageLockedThreadsDialog
        open={pendingUsageLockedSwitch !== null && pendingUsageLockedSwitch.threads.length > 0}
        kind={pendingUsageLockedSwitch?.kind ?? "usage-locked"}
        targetModelName={pendingUsageLockedSwitch?.targetModelName ?? ""}
        sourceLabel={pendingUsageLockedSwitch?.sourceLabel ?? null}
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
            void (pending.kind === "similar-config"
              ? applySimilarConfigChoices(chosen)
              : resumeUsageLockedChoices(chosen));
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
    </>
  );
}
