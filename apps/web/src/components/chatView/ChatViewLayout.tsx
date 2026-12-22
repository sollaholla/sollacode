import { isBuiltInProject } from "@t3tools/client-runtime/state/project-statistics";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { type EnvironmentId, type ThreadId } from "@t3tools/contracts";
import { ArchiveIcon, ArchiveRestoreIcon, ArrowLeftIcon } from "lucide-react";
import { type ReactNode } from "react";
import { createPortal } from "react-dom";
import { cn } from "~/lib/utils";
import { shortcutLabelForCommand } from "../../keybindings";
import { isPreviewSupportedInRuntime } from "../../previewStateStore";
import { buildThreadRouteParams } from "../../threadRoutes";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { NoActiveThreadState, SideChatLoadingState } from "../NoActiveThreadState";
import { ProjectScriptsControlForProject } from "../ProjectScriptsControl";
import { ThreadArtifactDeepLinkOpener } from "../artifacts/ThreadArtifactShelf";
import { ChatAuxDialogs } from "../chat/ChatAuxDialogs";
import { ChatLoadIndicator, chatTimelineTransitionClassName } from "../chat/ChatLoadOverlay";
import { ExpandedImagePreviewProvider } from "../chat/ExpandedImagePreview";
import { PanelLayoutControls, RightPanelMaximizeControl } from "../chat/PanelLayoutControls";
import { ThreadErrorBanner } from "../chat/ThreadErrorBanner";
import { VoiceNoteRecordingOverlay } from "../chat/VoiceNoteRecordingOverlay";
import { PreviewDownloadDirectorySync } from "../preview/PreviewDownloadDirectorySync";
import { PreviewSessionHydrator } from "../preview/PreviewSessionHydrator";
import { type ChatViewContentProps } from "./chatViewTypes";
import { ChatViewComposerSection } from "./layout/ChatViewComposerSection";
import { ChatViewHeader } from "./layout/ChatViewHeader";
import { ChatViewPaneOverlays } from "./layout/ChatViewPaneOverlays";
import { ChatViewRightPanelHost } from "./layout/ChatViewRightPanelHost";
import { ChatViewTimelinePane } from "./layout/ChatViewTimelinePane";
import type { ChatViewActions } from "./useChatViewActions";
import type { ChatViewRightPanel } from "./useChatViewRightPanel";
import type { ChatViewThreadState } from "./useChatViewThreadState";
import type { ChatViewTimelineState } from "./useChatViewTimelineState";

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
    routeKind,
    embeddedSideChat,
    projectScriptsPortalTarget,
    chatColumnHeader,
    chatTransitionPhase,
    chatTransitionExpired,
    requestedArtifactId,
    chatViewRootRef,
    transcriptionOwnerKey,
    setChatMainPaneEl,
    chatAuxDialogsRef,
    shouldUsePlanSidebarSheet,
    hasCoarsePointer,
    isPhonePortraitViewport,
    lastInvokedScriptByProjectId,
    terminalMainSurfaceActive,
    isServerThread,
    activeThread,
    activeThreadKey,
    threadError,
    activeThreadRef,
    rightPanelMaximized,
    showWorkspaceHeader,
    activeProject,
    visibleProjectScripts,
    showThreadSyncOverlay,
    rightPanelOpen,
  } = threadState;
  const {
    pushToTalkToggleRef,
    pushToTalkCancelRef,
    voiceNoteStream,
    gitStatusCwd,
    keybindings,
    dismissThreadError,
  } = timelineState;
  const {
    runProjectScript,
    saveProjectScript,
    updateProjectScript,
    deleteProjectScript,
    projectActionAgentRequest,
    openArtifactSurface,
    localCheckoutBranchMismatch,
    toggleRightPanel,
    toggleRightPanelMaximized,
  } = rightPanel;
  const {
    handleSwitchCheckoutToThread,
    onExpandTimelineImage,
    applyImageMarkup,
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
        inert={rightPanelMaximized}
        aria-hidden={rightPanelMaximized || undefined}
        className={cn(
          "relative flex min-h-0 min-w-0 flex-col overflow-x-hidden",
          rightPanelMaximized ? "invisible pointer-events-none w-0 flex-none" : "flex-1",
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
            <ChatViewHeader
              activeThread={activeThread}
              threadState={threadState}
              timelineState={timelineState}
              rightPanel={rightPanel}
              panelLayoutControls={panelLayoutControls}
            />
          ) : null}
          {chatColumnHeader}

          {isServerThread && activeThreadRef && activeThread.archivedAt !== null ? (
            <div
              data-archived-thread-banner="true"
              className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/70 bg-muted/40 px-4 py-2 text-xs text-muted-foreground"
            >
              <span className="inline-flex min-w-0 items-center gap-1.5">
                <ArchiveIcon className="size-3.5 shrink-0" aria-hidden />
                <span className="truncate">
                  {activeThread.isSideChat === true
                    ? "Archived side chat · History preserved"
                    : "Archived chat · History preserved"}
                </span>
              </span>
              <div className="flex shrink-0 items-center gap-1.5">
                {activeThread.isSideChat === true && activeThread.sideChatParentThreadId != null ? (
                  <button
                    type="button"
                    className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() => {
                      const parentId = activeThread.sideChatParentThreadId;
                      if (!parentId) return;
                      void threadState.navigate({
                        to: "/$environmentId/$threadId",
                        params: buildThreadRouteParams(
                          scopeThreadRef(activeThread.environmentId, parentId),
                        ),
                      });
                    }}
                  >
                    <ArrowLeftIcon className="size-3.5" aria-hidden />
                    <span>Parent chat</span>
                  </button>
                ) : null}
                <button
                  type="button"
                  className="inline-flex h-7 items-center gap-1.5 rounded-md border border-border/80 bg-background px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={() => {
                    void threadState.unarchiveThreadAction(activeThreadRef).then((result) => {
                      if (result._tag === "Success") {
                        toastManager.add({
                          type: "success",
                          title:
                            activeThread.isSideChat === true
                              ? "Side chat restored"
                              : "Chat restored",
                        });
                        return;
                      }
                      if (!isAtomCommandInterrupted(result)) {
                        const error = squashAtomCommandFailure(result);
                        toastManager.add(
                          stackedThreadToast({
                            type: "error",
                            title: "Failed to restore chat",
                            description:
                              error instanceof Error ? error.message : "An error occurred.",
                          }),
                        );
                      }
                    });
                  }}
                >
                  <ArchiveRestoreIcon className="size-3.5" aria-hidden />
                  <span>Restore</span>
                </button>
              </div>
            </div>
          ) : null}

          <ThreadErrorBanner error={threadError} occurredAt={null} onDismiss={dismissThreadError} />
          {/* Main content area with optional plan sidebar */}
          <div className="flex min-h-0 min-w-0 flex-1">
            {/* Chat column */}
            <div
              ref={setChatMainPaneEl}
              data-chat-main-pane="true"
              className="relative flex min-h-0 min-w-0 flex-1 flex-col"
            >
              <ChatViewTimelinePane
                props={props}
                activeThread={activeThread}
                threadState={threadState}
                timelineState={timelineState}
                rightPanel={rightPanel}
                actions={actions}
              />
              <ChatViewComposerSection
                activeThread={activeThread}
                threadState={threadState}
                timelineState={timelineState}
                rightPanel={rightPanel}
                actions={actions}
              />
              <ChatViewPaneOverlays
                activeThread={activeThread}
                threadState={threadState}
                timelineState={timelineState}
                rightPanel={rightPanel}
                actions={actions}
              />
            </div>
            {/* end chat column */}
          </div>
          {/* end horizontal flex container */}
        </div>
        <ChatLoadIndicator visible={chatTransitionPhase === "loading-indicator"} />
      </div>

      <ChatViewRightPanelHost
        threadState={threadState}
        timelineState={timelineState}
        rightPanel={rightPanel}
        panelLayoutControls={panelLayoutControls}
        renderEmbeddedSideChat={renderEmbeddedSideChat}
      />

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
