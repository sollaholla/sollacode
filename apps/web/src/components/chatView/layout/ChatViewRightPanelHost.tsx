import { type EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { ReactNode } from "react";
import { shortcutLabelForCommand } from "../../../keybindings";
import { isPreviewSupportedInRuntime } from "../../../previewStateStore";
import { type RightPanelSurface } from "../../../rightPanelStore";
import { RightPanelSheet } from "../../RightPanelSheet";
import { RightPanelSplitLayout } from "../../RightPanelSplitLayout";
import { resolveRightPanelSurfaceTitle, RightPanelTabs } from "../../RightPanelTabs";
import { ThreadArtifactMenu } from "../../artifacts/ThreadArtifactShelf";
import { ChatRightPanelSurfaceContent } from "../../chat/ChatRightPanelSurfaceContent";
import { PanelLayoutControls } from "../../chat/PanelLayoutControls";
import type { ChatViewRightPanel } from "../useChatViewRightPanel";
import type { ChatViewThreadState } from "../useChatViewThreadState";
import type { ChatViewTimelineState } from "../useChatViewTimelineState";

export interface ChatViewRightPanelHostProps {
  readonly threadState: ChatViewThreadState;
  readonly timelineState: ChatViewTimelineState;
  readonly rightPanel: ChatViewRightPanel;
  readonly panelLayoutControls: ReactNode;
  readonly renderEmbeddedSideChat: (input: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly embeddedPanelMaximized: boolean;
  }) => ReactNode;
}

export function ChatViewRightPanelHost({
  threadState,
  timelineState,
  rightPanel,
  panelLayoutControls,
  renderEmbeddedSideChat,
}: ChatViewRightPanelHostProps) {
  const {
    environmentId,
    routeThreadKey,
    composerDraftTarget,
    timestampFormat,
    chatAuxDialogsRef,
    shouldUsePlanSidebarSheet,
    terminalFocusRequestId,
    terminalMainSurfaceActive,
    isServerThread,
    activeThreadKey,
    activeTerminalLabelsById,
    activeThreadRef,
    promotingSideChatThreadId,
    rightPanelSurfaces,
    rightPanelWidth,
    activeRightPanelSurface,
    visibleSecondaryRightPanelSurface,
    rightPanelSplitDirection,
    rightPanelSplitRatio,
    activePreviewState,
    previewControllerByTabId,
    floatingPreviewTabIds,
    visibleRightPanelOpen,
    rightPanelMaximized,
    sideChatAvailable,
    planSidebarOpen,
    activeProject,
    codeSurfaceSaveControlRef,
    pendingFileSurfaceIds,
    handleCodePendingChange,
    handleFilePendingChange,
    configuredPreviewUrls,
    rightPanelOpen,
  } = threadState;
  const {
    sideChatStatusByThreadId,
    panelProposedPlan,
    taskList,
    planSidebarLabel,
    gitCwd,
    keybindings,
    availableEditors,
    activeWorkspaceRoot,
    activeTerminalLaunchContext,
    isGitRepo,
    initialDiffPanelGitScope,
    diffPanelGitStatusResolutionKey,
    newTerminalShortcutLabel,
    closeTerminalShortcutLabel,
  } = timelineState;
  const {
    addTerminalContextToDraft,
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
    togglePinSideChatSurface,
    promoteSideChatSurface,
    closeRightPanelSurface,
    closeOtherRightPanelSurfaces,
    closeRightPanelSurfacesToRight,
    closeAllRightPanelSurfaces,
    reorderRightPanelSurface,
    renameRightPanelSurface,
    copyRightPanelFilePath,
    copySideChatId,
  } = rightPanel;

  if (!activeThreadRef) {
    return null;
  }

  const sheetCloseControls = terminalMainSurfaceActive ? null : (
    <PanelLayoutControls
      mode="sheet-close"
      rightPanelAvailable={activeThreadRef !== null}
      rightPanelOpen={rightPanelOpen}
      rightPanelShortcutLabel={null}
      onToggleRightPanel={planSidebarOpen ? closePlanSidebar : closePreviewPanel}
    />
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
      sideChatPinned={
        surface?.kind === "side-chat"
          ? sideChatStatusByThreadId.get(surface.resourceId)?.pinnedAt != null
          : undefined
      }
      onTogglePinSideChat={(targetSurface) => {
        void togglePinSideChatSurface(targetSurface);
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

  if (!shouldUsePlanSidebarSheet) {
    return (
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
        onTogglePinSideChat={(targetSurface) => {
          void togglePinSideChatSurface(targetSurface);
        }}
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
    );
  }

  return (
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
        onTogglePinSideChat={(targetSurface) => {
          void togglePinSideChatSurface(targetSurface);
        }}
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
        {primaryRightPanelContent}
      </RightPanelTabs>
    </RightPanelSheet>
  );
}
