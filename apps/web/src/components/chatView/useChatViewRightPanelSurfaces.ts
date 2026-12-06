import { type ThreadArtifactSummary } from "@t3tools/contracts";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { projectScriptRuntimeEnv } from "@t3tools/shared/projectScripts";
import { nextTerminalId } from "@t3tools/shared/terminalLabels";
import { useCallback, useEffect } from "react";

import { isPreviewSupportedInRuntime, setActivePreviewTab } from "../../previewStateStore";
import {
  THREAD_TERMINAL_SURFACE_ID,
  selectActiveRightPanelSurface,
  selectSecondaryRightPanelSurface,
  selectThreadRightPanelState,
  type RightPanelSurface,
  useRightPanelStore,
} from "../../rightPanelStore";
import { sideChatDisplayTitle } from "../../sideChat";
import { requestTerminalGeometryActivation } from "../../terminalGeometryActivation";
import { useTerminalUiStateStore } from "../../terminalUiStateStore";
import { resolveArtifactRouteNavigation } from "../../threadRoutes";
import { addBrowserSurface } from "../preview/addBrowserSurface";
import { subscribePreviewAction } from "../preview/previewActionBus";
import { confirmInApp } from "../ui/appConfirm";
import { stackedThreadToast, toastManager } from "../ui/toast";
import type { ChatViewThreadState } from "./useChatViewThreadState";
import type { ChatViewTimelineState } from "./useChatViewTimelineState";

/**
 * Provides callbacks for opening, toggling, activating, splitting, and resizing
 * right-panel surfaces (plan, diff, browser, simulator, files, code, artifacts,
 * side chats, and panel terminals).
 */
export function useChatViewRightPanelSurfaces(
  threadState: ChatViewThreadState,
  timelineState: ChatViewTimelineState,
) {
  const {
    routeKind,
    onDiffPanelOpen,
    embeddedSideChat,
    agentSurfaces,
    requestedArtifactId,
    agentId,
    routeThreadRef,
    closeTerminalMutation,
    forkThreadAction,
    openPreview,
    navigate,
    shouldUsePlanSidebarSheet,
    planSidebarDismissedForTurnRef,
    setTerminalFocusRequestId,
    storeSetMainSurface,
    storeSetActiveTerminal,
    storeCloseTerminal,
    isServerThread,
    activeThread,
    activeThreadId,
    activeKnownTerminalIds,
    activeTerminalActivity,
    activeThreadRef,
    sideChatChildShells,
    activeSideChatActivity,
    rightPanelSurfaces,
    secondaryRightPanelSurface,
    diffOpen,
    rightPanelSplitDirection,
    visibleRightPanelTerminalSurface,
    activePreviewState,
    panelTerminalIds,
    previewPanelOpen,
    rightPanelOpen,
    canMaximizeRightPanel,
    rightPanelMaximized,
    sideChatAvailable,
    planSidebarOpen,
    activeProject,
    openTerminalWithRollback,
    persistLocalDraftThread,
    pendingCodePathsByThreadKeyRef,
    codeSurfaceSaveControlRef,
    clearCodePendingForThread,
  } = threadState;
  const {
    panelProposedPlan,
    taskList,
    gitCwd,
    activeThreadWorktreePath,
    activeWorkspaceRoot,
    isGitRepo,
  } = timelineState;

  const dismissPlanSidebarForCurrentTurn = useCallback(() => {
    planSidebarDismissedForTurnRef.current =
      taskList?.turnId ?? panelProposedPlan?.plan.turnId ?? "__dismissed__";
  }, [panelProposedPlan?.plan.turnId, planSidebarDismissedForTurnRef, taskList?.turnId]);

  const togglePlanSidebar = useCallback(() => {
    if (!activeThreadRef) return;
    if (planSidebarOpen) {
      dismissPlanSidebarForCurrentTurn();
    } else {
      planSidebarDismissedForTurnRef.current = null;
    }
    if (shouldUsePlanSidebarSheet && secondaryRightPanelSurface?.kind === "plan") {
      useRightPanelStore.getState().activateSurface(activeThreadRef, secondaryRightPanelSurface.id);
    } else {
      useRightPanelStore.getState().toggle(activeThreadRef, "plan");
    }
  }, [
    activeThreadRef,
    dismissPlanSidebarForCurrentTurn,
    planSidebarDismissedForTurnRef,
    planSidebarOpen,
    secondaryRightPanelSurface,
    shouldUsePlanSidebarSheet,
  ]);

  const closePlanSidebar = useCallback(() => {
    if (!activeThreadRef) return;
    useRightPanelStore.getState().close(activeThreadRef);
    dismissPlanSidebarForCurrentTurn();
  }, [activeThreadRef, dismissPlanSidebarForCurrentTurn]);

  const createBrowserSurface = useCallback(() => {
    if (!activeThreadRef) return;
    void addBrowserSurface({ threadRef: activeThreadRef, openPreview });
  }, [activeThreadRef, openPreview]);

  const addDiffSurface = useCallback(() => {
    if (!activeThreadRef || !isServerThread || !isGitRepo) return;
    if (planSidebarOpen) {
      dismissPlanSidebarForCurrentTurn();
    }
    useRightPanelStore.getState().open(activeThreadRef, "diff");
    onDiffPanelOpen?.();
  }, [
    activeThreadRef,
    dismissPlanSidebarForCurrentTurn,
    isGitRepo,
    isServerThread,
    onDiffPanelOpen,
    planSidebarOpen,
  ]);

  const addFilesSurface = useCallback(() => {
    if (!activeThreadRef || !activeProject) return;
    useRightPanelStore.getState().open(activeThreadRef, "files");
  }, [activeProject, activeThreadRef]);

  const addCodeSurface = useCallback(() => {
    if (!activeThreadRef || !activeProject) return;
    useRightPanelStore.getState().open(activeThreadRef, "code");
  }, [activeProject, activeThreadRef]);

  const addSimulatorSurface = useCallback(() => {
    if (!activeThreadRef || !isPreviewSupportedInRuntime()) return;
    useRightPanelStore.getState().openSimulator(activeThreadRef, null);
  }, [activeThreadRef]);

  const openFileInCodeSurface = useCallback(
    (relativePath: string, line?: number) => {
      if (!activeThreadRef || !activeProject) return;
      const targetThreadRef = activeThreadRef;
      const targetThreadKey = scopedThreadKey(targetThreadRef);
      const targetEnvId = activeProject.environmentId;
      const targetProjectRoot = activeWorkspaceRoot;
      void import("../code/codeIdeStore").then(
        async ({ isSameWorkspaceRoot, selectThreadCodeIdeState, useCodeIdeStore }) => {
          const store = useCodeIdeStore.getState();
          const currentIde = selectThreadCodeIdeState(store.byThreadKey, targetThreadRef);
          const isExternal =
            currentIde.customRootPath !== null &&
            !isSameWorkspaceRoot(currentIde.customRootPath, targetProjectRoot);
          if (isExternal) {
            const oldDirty = pendingCodePathsByThreadKeyRef.current.get(targetThreadKey);
            if (oldDirty && oldDirty.size > 0) {
              codeSurfaceSaveControlRef.current?.pauseAutoSave();
              const confirmed = await confirmInApp(
                "Code IDE has unsaved edits in an external folder. Switch back to the project folder and discard unsaved edits?",
                { confirmLabel: "Switch to project" },
              );
              if (!confirmed) {
                codeSurfaceSaveControlRef.current?.resumeAutoSave();
                return;
              }
              codeSurfaceSaveControlRef.current?.discard();
              if (currentIde.customRootPath) {
                const { clearProjectFileQueryData } =
                  await import("../files/projectFilesQueryState");
                for (const dirtyPath of oldDirty) {
                  clearProjectFileQueryData(targetEnvId, currentIde.customRootPath, dirtyPath);
                }
              }
              clearCodePendingForThread(targetThreadKey);
            }
            store.setCustomRootPath(targetThreadRef, targetEnvId, null, targetProjectRoot);
          }
          store.openFile(targetThreadRef, relativePath, line !== undefined ? { line } : undefined);
          useRightPanelStore.getState().open(targetThreadRef, "code");
        },
      );
    },
    [
      activeProject,
      activeThreadRef,
      activeWorkspaceRoot,
      clearCodePendingForThread,
      codeSurfaceSaveControlRef,
      pendingCodePathsByThreadKeyRef,
    ],
  );

  const syncArtifactRoute = useCallback(
    (surface: RightPanelSurface | null) => {
      if (routeKind !== "server" || embeddedSideChat || routeThreadRef === null) return;
      const artifactId = surface?.kind === "artifact" ? surface.resourceId : null;
      if (artifactId === requestedArtifactId) return;
      const target = resolveArtifactRouteNavigation({
        agentSurfaces,
        agentId,
        routeThreadRef,
        artifactId,
      });
      if (target === null) return;
      void navigate(target);
    },
    [
      agentId,
      agentSurfaces,
      embeddedSideChat,
      navigate,
      requestedArtifactId,
      routeKind,
      routeThreadRef,
    ],
  );

  const openArtifactSurface = useCallback(
    (target: { readonly summary: ThreadArtifactSummary }) => {
      if (!activeThreadRef) return;
      const artifactOwnerThreadId =
        activeThread?.isSideChat === true && activeThread.sideChatParentThreadId
          ? activeThread.sideChatParentThreadId
          : activeThreadRef.threadId;
      if (
        target.summary.artifact.threadId !== activeThreadRef.threadId &&
        target.summary.artifact.threadId !== artifactOwnerThreadId
      ) {
        return;
      }
      useRightPanelStore
        .getState()
        .openArtifact(
          activeThreadRef,
          target.summary.artifact.artifactId,
          target.summary.artifact.currentRevision,
          target.summary.artifact.title,
        );
      syncArtifactRoute({
        id: `artifact:${target.summary.artifact.artifactId}`,
        kind: "artifact",
        resourceId: target.summary.artifact.artifactId,
        revision: target.summary.artifact.currentRevision,
        title: target.summary.artifact.title,
      });
    },
    [
      activeThread?.isSideChat,
      activeThread?.sideChatParentThreadId,
      activeThreadRef,
      syncArtifactRoute,
    ],
  );

  const addSideChatSurface = useCallback(() => {
    if (!activeThreadRef || !sideChatAvailable) return;
    void forkThreadAction(activeThreadRef, { asSideChat: true, navigate: !agentSurfaces }).then(
      (result) => {
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Failed to open side chat",
              description: error instanceof Error ? error.message : "An error occurred.",
            }),
          );
        }
      },
    );
  }, [activeThreadRef, agentSurfaces, forkThreadAction, sideChatAvailable]);

  const openFileSurface = useCallback(
    (relativePath: string) => {
      if (!activeThreadRef || !activeProject) return;
      useRightPanelStore.getState().openFile(activeThreadRef, relativePath);
    },
    [activeProject, activeThreadRef],
  );

  const togglePreviewPanel = useCallback(() => {
    if (!activeThreadRef || !isPreviewSupportedInRuntime()) return;
    if (previewPanelOpen) {
      useRightPanelStore.getState().close(activeThreadRef);
      return;
    }
    const activeTabId = activePreviewState.activeTabId;
    const browserTabId =
      activeTabId && activePreviewState.sessions[activeTabId]?.simulator === undefined
        ? activeTabId
        : (Object.values(activePreviewState.sessions)
            .filter((session) => session.simulator === undefined)
            .toSorted((left, right) => left.updatedAt.localeCompare(right.updatedAt))
            .at(-1)?.tabId ?? null);
    if (browserTabId) {
      useRightPanelStore.getState().openBrowser(activeThreadRef, browserTabId);
    } else {
      createBrowserSurface();
    }
  }, [
    activePreviewState.activeTabId,
    activePreviewState.sessions,
    activeThreadRef,
    createBrowserSurface,
    previewPanelOpen,
  ]);

  const closePreviewPanel = useCallback(() => {
    if (activeThreadRef) {
      useRightPanelStore.getState().close(activeThreadRef);
    }
  }, [activeThreadRef]);

  const addTerminalSurface = useCallback(() => {
    if (!activeThreadRef || !activeThreadId || !activeProject) return;
    const cwd = gitCwd ?? activeProject.workspaceRoot;
    const terminalId = nextTerminalId([...activeKnownTerminalIds, ...panelTerminalIds]);
    // Every terminal shares one surface, so the rollback has to target that id.
    // Building `terminal:${terminalId}` here matched nothing, which left a dead
    // tab behind whenever opening the terminal failed.
    const surfaceId = THREAD_TERMINAL_SURFACE_ID;
    requestTerminalGeometryActivation(activeThreadRef, terminalId, "right-panel");
    useTerminalUiStateStore.getState().ensureTerminal(activeThreadRef, terminalId);
    useRightPanelStore.getState().openTerminal(activeThreadRef, terminalId);
    void persistLocalDraftThread();
    setTerminalFocusRequestId((value) => value + 1);
    void openTerminalWithRollback(
      activeThreadRef,
      terminalId,
      {
        threadId: activeThreadId,
        terminalId,
        cwd,
        ...(activeThreadWorktreePath != null ? { worktreePath: activeThreadWorktreePath } : {}),
        env: projectScriptRuntimeEnv({
          project: { cwd: activeProject.workspaceRoot },
          worktreePath: activeThreadWorktreePath,
        }),
      },
      () => useRightPanelStore.getState().closeTerminal(activeThreadRef, surfaceId, terminalId),
    );
  }, [
    activeKnownTerminalIds,
    activeProject,
    activeThreadId,
    activeThreadRef,
    activeThreadWorktreePath,
    gitCwd,
    openTerminalWithRollback,
    panelTerminalIds,
    persistLocalDraftThread,
    setTerminalFocusRequestId,
  ]);

  const activatePanelTerminal = useCallback(
    (terminalId: string) => {
      if (!activeThreadRef || !visibleRightPanelTerminalSurface) return;
      requestTerminalGeometryActivation(activeThreadRef, terminalId, "right-panel");
      useRightPanelStore
        .getState()
        .activateTerminal(activeThreadRef, visibleRightPanelTerminalSurface.id, terminalId);
      setTerminalFocusRequestId((value) => value + 1);
    },
    [activeThreadRef, setTerminalFocusRequestId, visibleRightPanelTerminalSurface],
  );

  const closePanelTerminal = useCallback(
    (terminalId: string) => {
      if (!activeThreadRef || !visibleRightPanelTerminalSurface) return;
      void closeTerminalMutation({
        environmentId: activeThreadRef.environmentId,
        input: { threadId: activeThreadRef.threadId, terminalId, deleteHistory: true },
      });
      storeCloseTerminal(activeThreadRef, terminalId);
      useRightPanelStore
        .getState()
        .closeTerminal(activeThreadRef, visibleRightPanelTerminalSurface.id, terminalId);
      setTerminalFocusRequestId((value) => value + 1);
    },
    [
      activeThreadRef,
      closeTerminalMutation,
      setTerminalFocusRequestId,
      storeCloseTerminal,
      visibleRightPanelTerminalSurface,
    ],
  );

  const notifySecondarySurfaceActivated = useCallback(
    (surface: RightPanelSurface | null | undefined) => {
      if (!activeThreadRef || !surface) return;
      if (surface.kind === "preview" && surface.resourceId) {
        setActivePreviewTab(activeThreadRef, surface.resourceId);
      }
      if (surface.kind === "diff" && !diffOpen) {
        onDiffPanelOpen?.();
      }
      if (surface.kind === "terminal") {
        requestTerminalGeometryActivation(activeThreadRef, surface.activeTerminalId, "right-panel");
      }
    },
    [activeThreadRef, diffOpen, onDiffPanelOpen],
  );

  const openRightPanelSurfaceInSplit = useCallback(
    (surface: RightPanelSurface) => {
      if (!activeThreadRef) return;
      useRightPanelStore.getState().openInSplit(activeThreadRef, surface.id);
      notifySecondarySurfaceActivated(surface);
    },
    [activeThreadRef, notifySecondarySurfaceActivated],
  );

  const toggleRightPanelSplit = useCallback(() => {
    if (!activeThreadRef) return;
    useRightPanelStore.getState().toggleSplit(activeThreadRef);
    const nextSecondary = selectSecondaryRightPanelSurface(
      useRightPanelStore.getState().byThreadKey,
      activeThreadRef,
    );
    notifySecondarySurfaceActivated(nextSecondary);
  }, [activeThreadRef, notifySecondarySurfaceActivated]);

  const toggleRightPanelSplitDirection = useCallback(() => {
    if (!activeThreadRef) return;
    useRightPanelStore
      .getState()
      .setSplitDirection(
        activeThreadRef,
        rightPanelSplitDirection === "horizontal" ? "vertical" : "horizontal",
      );
  }, [activeThreadRef, rightPanelSplitDirection]);

  const setRightPanelSplitRatio = useCallback(
    (ratio: number) => {
      if (!activeThreadRef) return;
      useRightPanelStore.getState().setSplitRatio(activeThreadRef, ratio);
    },
    [activeThreadRef],
  );

  const setRightPanelWidth = useCallback(
    (width: number) => {
      if (!activeThreadRef) return;
      useRightPanelStore.getState().setPanelWidth(activeThreadRef, width);
    },
    [activeThreadRef],
  );

  const swapRightPanelSplitPanes = useCallback(() => {
    if (!activeThreadRef) return;
    useRightPanelStore.getState().swapSplitPanes(activeThreadRef);
  }, [activeThreadRef]);

  const closeRightPanelSplit = useCallback(() => {
    if (!activeThreadRef) return;
    useRightPanelStore.getState().closeSplit(activeThreadRef);
  }, [activeThreadRef]);

  const selectSecondaryRightPanelSurfaceById = useCallback(
    (surfaceId: string) => {
      if (!activeThreadRef) return;
      useRightPanelStore.getState().activateSurfaceInPane(activeThreadRef, surfaceId, "secondary");
      const target = rightPanelSurfaces.find((surface) => surface.id === surfaceId);
      notifySecondarySurfaceActivated(target);
    },
    [activeThreadRef, notifySecondarySurfaceActivated, rightPanelSurfaces],
  );

  const openKindInRightPanelSplit = useCallback(
    (kind: "browser" | "simulator" | "code" | "diff" | "files" | "terminal" | "side-chat") => {
      if (!activeThreadRef) return;
      if (kind === "simulator") {
        useRightPanelStore.getState().openSimulatorInSplit(activeThreadRef, null);
        return;
      }
      if (kind === "browser") {
        void addBrowserSurface({
          threadRef: activeThreadRef,
          openPreview,
          openInSplit: true,
        }).then((result) => {
          if (result._tag === "Success") {
            const nextSecondary = selectSecondaryRightPanelSurface(
              useRightPanelStore.getState().byThreadKey,
              activeThreadRef,
            );
            notifySecondarySurfaceActivated(nextSecondary);
          }
        });
        return;
      }
      const store = useRightPanelStore.getState();
      const previousPrimaryId = selectActiveRightPanelSurface(
        store.byThreadKey,
        activeThreadRef,
      )?.id;
      const dockLatestAsSecondary = () => {
        if (!previousPrimaryId) return;
        const updated = selectThreadRightPanelState(
          useRightPanelStore.getState().byThreadKey,
          activeThreadRef,
        );
        const newlyOpenedId = updated.activeSurfaceId;
        if (newlyOpenedId && newlyOpenedId !== previousPrimaryId) {
          useRightPanelStore.getState().activateSurface(activeThreadRef, previousPrimaryId);
          useRightPanelStore.getState().openInSplit(activeThreadRef, newlyOpenedId);
          const nextSecondary = selectSecondaryRightPanelSurface(
            useRightPanelStore.getState().byThreadKey,
            activeThreadRef,
          );
          notifySecondarySurfaceActivated(nextSecondary);
        }
      };
      if (kind === "side-chat") {
        if (!sideChatAvailable) return;
        void forkThreadAction(activeThreadRef, { asSideChat: true, navigate: !agentSurfaces }).then(
          (result) => {
            if (result._tag === "Success") {
              dockLatestAsSecondary();
            } else if (!isAtomCommandInterrupted(result)) {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: "Failed to open side chat",
                  description: error instanceof Error ? error.message : "An error occurred.",
                }),
              );
            }
          },
        );
        return;
      }
      if (kind === "diff") {
        addDiffSurface();
      } else if (kind === "code") {
        addCodeSurface();
      } else if (kind === "files") {
        addFilesSurface();
      } else if (kind === "terminal") {
        addTerminalSurface();
      }
      dockLatestAsSecondary();
    },
    [
      activeThreadRef,
      addCodeSurface,
      addDiffSurface,
      addFilesSurface,
      addTerminalSurface,
      agentSurfaces,
      forkThreadAction,
      notifySecondarySurfaceActivated,
      openPreview,
      sideChatAvailable,
    ],
  );

  const activateRightPanelSurface = useCallback(
    (surface: RightPanelSurface) => {
      if (!activeThreadRef) return;
      if (surface.kind === "plan") {
        planSidebarDismissedForTurnRef.current = null;
      } else if (planSidebarOpen) {
        dismissPlanSidebarForCurrentTurn();
      }
      useRightPanelStore.getState().activateSurface(activeThreadRef, surface.id);
      if (surface.kind === "preview" && surface.resourceId) {
        setActivePreviewTab(activeThreadRef, surface.resourceId);
      }
      if (surface.kind === "terminal") {
        requestTerminalGeometryActivation(activeThreadRef, surface.activeTerminalId, "right-panel");
        setTerminalFocusRequestId((value) => value + 1);
      }
      if (surface.kind === "diff" && !diffOpen) {
        onDiffPanelOpen?.();
      }
      syncArtifactRoute(surface);
    },
    [
      activeThreadRef,
      diffOpen,
      dismissPlanSidebarForCurrentTurn,
      onDiffPanelOpen,
      planSidebarDismissedForTurnRef,
      planSidebarOpen,
      setTerminalFocusRequestId,
      syncArtifactRoute,
    ],
  );

  const openWorkingSideChat = useCallback(() => {
    if (!activeThreadRef) return;
    const targetThreadId = activeSideChatActivity?.threadIds[0];
    if (!targetThreadId) return;
    const thread = sideChatChildShells.find((entry) => entry.id === targetThreadId);
    if (!thread) return;
    useRightPanelStore
      .getState()
      .openSideChat(activeThreadRef, thread.id, sideChatDisplayTitle(thread.title));
  }, [activeSideChatActivity?.threadIds, activeThreadRef, sideChatChildShells]);

  const openWorkingTerminal = useCallback(() => {
    if (!routeThreadRef) return;
    const terminalId = activeTerminalActivity?.terminalIds[0];
    requestTerminalGeometryActivation(
      routeThreadRef,
      terminalId,
      agentSurfaces ? "right-panel" : "drawer",
    );
    setTerminalFocusRequestId((value) => value + 1);
    if (agentSurfaces) {
      if (terminalId) {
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
      }
      return;
    }
    storeSetMainSurface(routeThreadRef, "terminal");
    if (terminalId) {
      storeSetActiveTerminal(routeThreadRef, terminalId);
    }
  }, [
    activeTerminalActivity?.terminalIds,
    agentSurfaces,
    rightPanelSurfaces,
    routeThreadRef,
    setTerminalFocusRequestId,
    storeSetActiveTerminal,
    storeSetMainSurface,
  ]);

  const toggleRightPanel = useCallback(() => {
    if (!activeThreadRef) return;
    if (rightPanelOpen) {
      if (planSidebarOpen) {
        closePlanSidebar();
      } else {
        closePreviewPanel();
      }
      return;
    }
    useRightPanelStore.getState().toggleVisibility(activeThreadRef);
  }, [activeThreadRef, closePlanSidebar, closePreviewPanel, planSidebarOpen, rightPanelOpen]);

  const toggleRightPanelMaximized = useCallback(() => {
    if (!canMaximizeRightPanel || !activeThreadRef) return;
    useRightPanelStore.getState().setMaximized(activeThreadRef, !rightPanelMaximized);
  }, [activeThreadRef, canMaximizeRightPanel, rightPanelMaximized]);

  useEffect(
    () =>
      subscribePreviewAction((action) => {
        if (action === "toggle-panel") togglePreviewPanel();
      }),
    [togglePreviewPanel],
  );

  return {
    dismissPlanSidebarForCurrentTurn,
    togglePlanSidebar,
    closePlanSidebar,
    createBrowserSurface,
    addDiffSurface,
    addFilesSurface,
    addCodeSurface,
    addSimulatorSurface,
    openFileInCodeSurface,
    syncArtifactRoute,
    openArtifactSurface,
    addSideChatSurface,
    openFileSurface,
    togglePreviewPanel,
    closePreviewPanel,
    addTerminalSurface,
    activatePanelTerminal,
    closePanelTerminal,
    notifySecondarySurfaceActivated,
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
    toggleRightPanel,
    toggleRightPanelMaximized,
  };
}
