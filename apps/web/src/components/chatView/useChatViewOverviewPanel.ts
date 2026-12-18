import { type DiscoveredLocalServer, type ThreadArtifactSummary } from "@t3tools/contracts";
import { useCallback, useEffect, useMemo } from "react";

import { setActivePreviewTab, useThreadPreviewState } from "../../previewStateStore";
import { useRightPanelOwnerRef } from "../../rightPanelOwner";
import { useRightPanelStore } from "../../rightPanelStore";
import { sideChatDisplayTitle } from "../../sideChat";
import { requestTerminalGeometryActivation } from "../../terminalGeometryActivation";
import { type ThreadShell } from "../../types";
import { type ChatOverviewTerminalEntry } from "../chat/ChatOverviewPanel";
import {
  resolveChatOverviewPanelWidth,
  shouldAllowChatOverviewPanel,
} from "../chat/ChatOverviewPanel.logic";
import { openDiscoveredPort } from "../preview/openDiscoveredPort";
import type { ChatViewThreadState } from "./useChatViewThreadState";
import type { ChatViewTimelineState } from "./useChatViewTimelineState";

/**
 * Derives ChatOverviewPanel visibility, width measurement, entries (side chats,
 * terminals, browser tabs, remote environment), and quick-open actions.
 */
export function useChatViewOverviewPanel(
  threadState: ChatViewThreadState,
  timelineState: ChatViewTimelineState,
) {
  const {
    embeddedSideChat,
    embeddedPanelMaximized,
    agentSurfaces,
    routeThreadRef,
    openPreview,
    setChatOverviewPanelCollapsed,
    chatMainPaneEl,
    setOverviewPanelWidth,
    shouldUsePlanSidebarSheet,
    planSidebarDismissedForTurnRef,
    setTerminalFocusRequestId,
    storeSetMainSurface,
    terminalMainSurfaceActive,
    storeSetActiveTerminal,
    activeEnvironment,
    runningTerminalIds,
    activeKnownTerminalIds,
    activeTerminalLabelsById,
    activeTerminalActivity,
    activeThreadRef,
    closingSideChatThreadIds,
    sideChatChildShells,
    activeSideChatActivity,
    rightPanelSurfaces,
    panelTerminalIds,
    visibleRightPanelOpen,
    activeProject,
    primaryEnvironmentId,
  } = threadState;
  const { runningBackgroundTasks, isDraftHeroState, gitStatusQuery } = timelineState;

  const overviewPanelAllowed = shouldAllowChatOverviewPanel({
    embeddedSideChat,
    embeddedPanelMaximized,
    rightPanelOpen: visibleRightPanelOpen,
    terminalMainSurfaceActive,
    isDraftHeroState,
    compactLayout: shouldUsePlanSidebarSheet,
  });

  useEffect(() => {
    if (!overviewPanelAllowed || !chatMainPaneEl) {
      setOverviewPanelWidth(null);
      return;
    }
    const updateWidth = (width: number, height: number) => {
      const nextWidth = resolveChatOverviewPanelWidth(width, height);
      setOverviewPanelWidth((current) => (current === nextWidth ? current : nextWidth));
    };
    const initialRect = chatMainPaneEl.getBoundingClientRect();
    updateWidth(initialRect.width, initialRect.height);
    if (typeof ResizeObserver === "undefined") {
      return;
    }
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      updateWidth(entry.contentRect.width, entry.contentRect.height);
    });
    observer.observe(chatMainPaneEl);
    return () => {
      observer.disconnect();
    };
  }, [chatMainPaneEl, overviewPanelAllowed, setOverviewPanelWidth]);

  const overviewSideChats = useMemo(
    () => sideChatChildShells.filter((thread) => !closingSideChatThreadIds.has(thread.id)),
    [closingSideChatThreadIds, sideChatChildShells],
  );
  const overviewTerminals = useMemo<ChatOverviewTerminalEntry[]>(() => {
    const runningSet = new Set(runningTerminalIds);
    return activeKnownTerminalIds.map((terminalId) => ({
      terminalId,
      label: activeTerminalLabelsById.get(terminalId) ?? terminalId,
      running: runningSet.has(terminalId),
    }));
  }, [activeKnownTerminalIds, activeTerminalLabelsById, runningTerminalIds]);

  // The panel the overview's actions open into. A maximized side chat has no
  // panel of its own: it sits in its parent's, which also holds its browser.
  const overviewPanelRef = useRightPanelOwnerRef(activeThreadRef);
  const overviewPreviewState = useThreadPreviewState(overviewPanelRef);
  const overviewBrowserTabs = useMemo(
    () =>
      Object.values(overviewPreviewState.sessions).filter(
        (session) => session.simulator === undefined,
      ),
    [overviewPreviewState.sessions],
  );
  const overviewHasActiveIndicator =
    activeSideChatActivity !== null ||
    activeTerminalActivity !== null ||
    runningBackgroundTasks.length > 0 ||
    gitStatusQuery.data?.hasWorkingTreeChanges === true;
  const overviewRemoteEnvironmentLabel =
    activeEnvironment &&
    primaryEnvironmentId !== null &&
    activeEnvironment.environmentId !== primaryEnvironmentId
      ? activeEnvironment.label
      : null;

  const openOverviewSideChat = useCallback(
    (sideChat: ThreadShell) => {
      if (!activeThreadRef) return;
      useRightPanelStore
        .getState()
        .openSideChat(activeThreadRef, sideChat.id, sideChatDisplayTitle(sideChat.title));
    },
    [activeThreadRef],
  );

  const openOverviewPlan = useCallback(() => {
    if (!activeThreadRef) return;
    planSidebarDismissedForTurnRef.current = null;
    useRightPanelStore.getState().open(activeThreadRef, "plan");
  }, [activeThreadRef, planSidebarDismissedForTurnRef]);

  const openOverviewTerminal = useCallback(
    (terminalId: string) => {
      if (!routeThreadRef) return;
      const openInRightPanel = agentSurfaces || panelTerminalIds.has(terminalId);
      requestTerminalGeometryActivation(
        routeThreadRef,
        terminalId,
        openInRightPanel ? "right-panel" : "drawer",
      );
      setTerminalFocusRequestId((value) => value + 1);
      if (openInRightPanel) {
        const panel = useRightPanelStore.getState();
        const surface = rightPanelSurfaces.find(
          (entry) => entry.kind === "terminal" && entry.terminalIds.includes(terminalId),
        );
        if (surface?.kind === "terminal") {
          panel.activateTerminal(routeThreadRef, surface.id, terminalId);
          panel.activateSurface(routeThreadRef, surface.id);
        } else {
          panel.openTerminal(routeThreadRef, terminalId);
        }
        return;
      }
      storeSetMainSurface(routeThreadRef, "terminal");
      storeSetActiveTerminal(routeThreadRef, terminalId);
    },
    [
      agentSurfaces,
      panelTerminalIds,
      rightPanelSurfaces,
      routeThreadRef,
      setTerminalFocusRequestId,
      storeSetActiveTerminal,
      storeSetMainSurface,
    ],
  );

  const openOverviewPort = useCallback(
    (port: DiscoveredLocalServer) => {
      if (!overviewPanelRef) return;
      void openDiscoveredPort({ threadRef: overviewPanelRef, port, openPreview });
    },
    [openPreview, overviewPanelRef],
  );

  const openOverviewBrowserTab = useCallback(
    (tabId: string) => {
      if (!overviewPanelRef) return;
      useRightPanelStore.getState().openBrowser(overviewPanelRef, tabId);
      setActivePreviewTab(overviewPanelRef, tabId);
    },
    [overviewPanelRef],
  );

  // Side chats share their parent's project and worktree, so a file means the
  // same thing in the parent's panel.
  const openOverviewFile = useCallback(
    (relativePath: string) => {
      if (!overviewPanelRef || !activeProject) return;
      useRightPanelStore.getState().openFile(overviewPanelRef, relativePath);
    },
    [activeProject, overviewPanelRef],
  );

  const openOverviewFiles = useCallback(() => {
    if (!overviewPanelRef || !activeProject) return;
    useRightPanelStore.getState().open(overviewPanelRef, "files");
  }, [activeProject, overviewPanelRef]);

  const openEmbeddedOverviewArtifact = useCallback(
    (target: { readonly summary: ThreadArtifactSummary }) => {
      if (!overviewPanelRef) return;
      useRightPanelStore
        .getState()
        .openArtifact(
          overviewPanelRef,
          target.summary.artifact.artifactId,
          target.summary.artifact.currentRevision,
          target.summary.artifact.title,
        );
    },
    [overviewPanelRef],
  );

  const collapseOverviewPanel = useCallback(() => {
    setChatOverviewPanelCollapsed(true);
  }, [setChatOverviewPanelCollapsed]);

  const expandOverviewPanel = useCallback(() => {
    setChatOverviewPanelCollapsed(false);
  }, [setChatOverviewPanelCollapsed]);

  return {
    overviewPanelAllowed,
    overviewSideChats,
    overviewTerminals,
    overviewPanelRef,
    overviewPreviewState,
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
  };
}
