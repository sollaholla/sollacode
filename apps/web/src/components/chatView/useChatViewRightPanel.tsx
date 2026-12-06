import { isAgentsProjectId } from "@t3tools/shared/vmAgents";
import {
  type DiscoveredLocalServer,
  MessageId,
  type ThreadArtifactSummary,
  ThreadId,
  ProviderInteractionMode,
  RuntimeMode,
} from "@t3tools/contracts";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { projectScriptRuntimeEnv } from "@t3tools/shared/projectScripts";
import { nextTerminalId } from "@t3tools/shared/terminalLabels";
import { Debouncer } from "@tanstack/react-pacer";
import {
  type DragEvent as ReactDragEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  rememberTimelineThreadScroll,
  resolveTimelineScrollSnapshotFollowEnd,
  resolveTimelineSendScrollPlan,
  shouldResumeTimelineLiveFollow,
  type TimelineScrollMode,
} from "../chat/timelineScrollAnchoring";
import { useTimelineInitialScroll } from "../chat/useTimelineInitialScroll";
import { withTimelineScrollWriter } from "../chat/timelineScrollDiagnostics";
import { MAX_TERMINALS_PER_GROUP, type ThreadShell } from "../../types";
import {
  THREAD_TERMINAL_SURFACE_ID,
  selectActiveRightPanelSurface,
  selectSecondaryRightPanelSurface,
  selectThreadRightPanelState,
  type RightPanelSurface,
  useRightPanelStore,
} from "../../rightPanelStore";
import { useRightPanelOwnerRef } from "../../rightPanelOwner";
import {
  isPreviewSupportedInRuntime,
  setActivePreviewTab,
  useThreadPreviewState,
} from "../../previewStateStore";
import { addBrowserSurface } from "../preview/addBrowserSurface";
import { closePreviewSession } from "../preview/closePreviewSession";
import { openDiscoveredPort } from "../preview/openDiscoveredPort";
import { describeRightPanelCloseConfirmation } from "../rightPanelCloseConfirmation";
import { confirmInApp } from "../ui/appConfirm";
import { subscribePreviewAction } from "../preview/previewActionBus";

import { stackedThreadToast, toastManager } from "../ui/toast";
import { useChatProjectScripts } from "../chat/useChatProjectScripts";
import { isPreviewFocused } from "../../lib/previewFocus";
import { buildThreadRouteParams, resolveArtifactRouteNavigation } from "../../threadRoutes";
import { type DraftThreadEnvMode } from "../../composerDraftStore";
import { type TerminalContextSelection } from "../../lib/terminalContext";
import { useTerminalUiStateStore } from "../../terminalUiStateStore";
import { SIDE_CHAT_PROMOTION_CONFIRMATION, sideChatDisplayTitle } from "../../sideChat";
import { forEachWithConcurrency } from "../chat/chatViewHelpers";
import { type ChatOverviewTerminalEntry } from "../chat/ChatOverviewPanel";
import {
  resolveChatOverviewPanelWidth,
  shouldAllowChatOverviewPanel,
} from "../chat/ChatOverviewPanel.logic";
import { requestTerminalGeometryActivation } from "../../terminalGeometryActivation";
import {
  resolveEffectiveEnvMode,
  resolveLocalCheckoutBranchMismatch,
} from "../BranchToolbar.logic";
import {
  collectUserMessageBlobPreviewUrls,
  shouldAutoFocusComposerOnThreadOpen,
  shouldRestoreComposerFocus,
  resolveSendEnvMode,
  revokeUserMessagePreviewUrls,
} from "../ChatView.logic";
import {
  SIDE_CHAT_ARCHIVE_CONCURRENCY,
  timelineThreadScrollMemory,
  type ChatViewContentProps,
  type SideChatSurface,
} from "./chatViewTypes";
import type { ChatViewThreadState } from "./useChatViewThreadState";
import type { ChatViewTimelineState } from "./useChatViewTimelineState";

export function useChatViewRightPanel(
  props: ChatViewContentProps,
  threadState: ChatViewThreadState,
  timelineState: ChatViewTimelineState,
) {
  const {
    environmentId,
    threadId,
    routeKind,
    onDiffPanelOpen,
    embeddedSideChat,
    embeddedPanelMaximized,
    agentSurfaces,
    requestedArtifactId,
    agentId,
    draftId,
    routeThreadRef,
    routeServerThreadDetail,
    routeServerThreadStatus,
    routeThreadKey,
    writeTerminal,
    closeTerminalMutation,
    updateThreadMetadata,
    startThreadTurn,
    forkThreadAction,
    promoteSideChatAction,
    archiveThreadAction,
    openPreview,
    closePreview,
    composerDraftTarget,
    draftThread,
    setChatOverviewPanelCollapsed,
    chatMainPaneEl,
    setOverviewPanelWidth,
    primaryServerSettings,
    autoOpenPlanSidebar,
    navigate,
    setComposerDraftRuntimeMode,
    setComposerDraftInteractionMode,
    setDraftThreadContext,
    composerRef,
    setIsFileDragOverTimeline,
    setShowScrollToBottom,
    chatAuxDialogsRef,
    optimisticUserMessages,
    setOptimisticUserMessages,
    setIsRevertingCheckpoint,
    shouldUsePlanSidebarSheet,
    usesOnScreenKeyboard,
    planSidebarDismissedForTurnRef,
    planSidebarOpenOnNextThreadRef,
    setTerminalFocusRequestId,
    setPullRequestDialogState,
    setTerminalUiLaunchContext,
    pendingServerThreadEnvMode,
    pendingServerThreadBranch,
    setLastInvokedScriptByProjectId,
    legendListRef,
    isAtEndRef,
    sendInFlightRef,
    composerSendScopeRef,
    terminalUiState,
    storeSetMainSurface,
    terminalMainSurfaceActive,
    storeSplitTerminal,
    storeSplitTerminalVertical,
    storeNewTerminal,
    storeSetActiveTerminal,
    storeCloseTerminal,
    isServerThread,
    activeThread,
    activeThreadKey,
    activeEnvironment,
    runtimeMode,
    interactionMode,
    isLocalDraftThread,
    activeThreadId,
    runningTerminalIds,
    activeKnownTerminalIds,
    activeTerminalLabelsById,
    activeTerminalActivity,
    activeThreadRef,
    closingSideChatThreadIds,
    setClosingSideChatThreadIds,
    promotingSideChatThreadId,
    setPromotingSideChatThreadId,
    sideChatChildShells,
    sideChatChildren,
    activeSideChatActivity,
    rightPanelState,
    secondaryRightPanelSurface,
    diffOpen,
    rightPanelSplitDirection,
    visibleRightPanelTerminalSurface,
    activePreviewState,
    panelTerminalIds,
    previewPanelOpen,
    rightPanelOpen,
    visibleRightPanelOpen,
    canMaximizeRightPanel,
    rightPanelMaximized,
    sideChatAvailable,
    planSidebarOpen,
    activeLatestTurn,
    activeProject,
    openTerminalWithRollback,
    persistLocalDraftThread,
    handleMainSurfaceChange,
    pendingCodePathsByThreadKeyRef,
    codeSurfaceSaveControlRef,
    clearCodePendingForThread,
    primaryEnvironmentId,
    providerStatuses,
    pendingServerThreadStartFromOriginByThreadId,
  } = threadState;
  const {
    panelProposedPlan,
    taskList,
    resetLocalDispatch,
    handoffAttachmentPreviews,
    runningBackgroundTasks,
    backgroundInterruptionFor,
    isDraftHeroState,
    gitCwd,
    gitStatusQuery,
    activeThreadWorktreePath,
    activeWorkspaceRoot,
    isGitRepo,
    envLocked,
    activeTerminalGroup,
    setThreadError,
  } = timelineState;

  /**
   * Put the caret back in the composer after something settles.
   *
   * Every caller is an action finishing rather than the user asking to type:
   * a thread opening, a mode or model change, a branch picked, files dropped,
   * the terminal surface closing. On a device with a soft keyboard each of
   * those would slide a keyboard up over the conversation, so the whole family
   * is suppressed at once here rather than at each call site — which is what
   * left some of them still doing it.
   *
   * Focus the user asked for outright does not come through here: tapping the
   * composer, quoting a message, and typing a character to start a draft all
   * go straight to the editor handle.
   */
  const focusComposer = useCallback(() => {
    if (!shouldRestoreComposerFocus({ previewFocused: isPreviewFocused(), usesOnScreenKeyboard }))
      return;
    composerRef.current?.focusAtEnd();
  }, [composerRef, usesOnScreenKeyboard]);
  const scheduleComposerFocus = useCallback(() => {
    window.requestAnimationFrame(() => {
      focusComposer();
    });
  }, [focusComposer]);
  const onTimelineFileDragEnter = useCallback((event: ReactDragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    setIsFileDragOverTimeline(true);
  }, []);
  const onTimelineFileDragOver = useCallback((event: ReactDragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    setIsFileDragOverTimeline(true);
  }, []);
  const onTimelineFileDragLeave = useCallback((event: ReactDragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer.types.includes("Files")) return;
    const nextTarget = event.relatedTarget;
    if (nextTarget instanceof Node && event.currentTarget.contains(nextTarget)) return;
    setIsFileDragOverTimeline(false);
  }, []);
  const onTimelineFileDrop = useCallback(
    (event: ReactDragEvent<HTMLDivElement>) => {
      if (!event.dataTransfer.types.includes("Files")) return;
      event.preventDefault();
      event.stopPropagation();
      setIsFileDragOverTimeline(false);
      composerRef.current?.addFiles(Array.from(event.dataTransfer.files));
    },
    [composerRef],
  );
  const addTerminalContextToDraft = useCallback(
    (selection: TerminalContextSelection) => {
      composerRef.current?.addTerminalContext(selection);
    },
    [composerRef],
  );
  /**
   * Bring the terminal into view.
   *
   * This used to open a drawer split under the chat. There is no drawer any
   * more — the terminal is a main surface — so the actions that used to need
   * a terminal on screen (split, new, focus) switch to it instead. Callers
   * that already are in terminal mode get a no-op.
   */
  const showTerminalSurface = useCallback(() => {
    // Through handleMainSurfaceChange rather than the store directly: it also
    // launches the first terminal when the thread has none, without which
    // "split" or "new" would switch to an empty workspace.
    handleMainSurfaceChange("terminal");
  }, [handleMainSurfaceChange]);
  const splitTerminal = useCallback(
    (direction: "horizontal" | "vertical" = "horizontal", sourceTerminalId?: string) => {
      if (!activeThreadRef || !activeThreadId || !activeProject) {
        return;
      }
      const sourceId = sourceTerminalId ?? terminalUiState.activeTerminalId;
      const sourceGroup =
        terminalUiState.terminalGroups.find((group) => group.terminalIds.includes(sourceId)) ??
        activeTerminalGroup;
      if ((sourceGroup?.terminalIds.length ?? 0) >= MAX_TERMINALS_PER_GROUP) {
        return;
      }
      const cwdForOpen = gitCwd ?? activeProject.workspaceRoot;
      if (!cwdForOpen) {
        return;
      }
      if (sourceTerminalId && sourceTerminalId !== terminalUiState.activeTerminalId) {
        storeSetActiveTerminal(activeThreadRef, sourceTerminalId);
      }
      const terminalId = nextTerminalId([...activeKnownTerminalIds, ...panelTerminalIds]);
      requestTerminalGeometryActivation(activeThreadRef, terminalId);
      if (direction === "vertical") {
        storeSplitTerminalVertical(activeThreadRef, terminalId);
      } else {
        storeSplitTerminal(activeThreadRef, terminalId);
      }
      setTerminalFocusRequestId((value) => value + 1);
      void persistLocalDraftThread();
      void openTerminalWithRollback(activeThreadRef, terminalId, {
        threadId: activeThreadId,
        terminalId,
        cwd: cwdForOpen,
        ...(activeThreadWorktreePath != null ? { worktreePath: activeThreadWorktreePath } : {}),
        env: projectScriptRuntimeEnv({
          project: { cwd: activeProject.workspaceRoot },
          worktreePath: activeThreadWorktreePath,
        }),
      });
    },
    [
      activeProject,
      activeKnownTerminalIds,
      activeTerminalGroup,
      activeThreadId,
      activeThreadRef,
      openTerminalWithRollback,
      panelTerminalIds,
      persistLocalDraftThread,
      activeThreadWorktreePath,
      gitCwd,
      storeSetActiveTerminal,
      storeSplitTerminal,
      storeSplitTerminalVertical,
      terminalUiState.activeTerminalId,
      terminalUiState.terminalGroups,
    ],
  );
  const createNewTerminal = useCallback(() => {
    if (!activeThreadRef || !activeThreadId || !activeProject) {
      return;
    }
    const cwdForOpen = gitCwd ?? activeProject.workspaceRoot;
    if (!cwdForOpen) {
      return;
    }
    const terminalId = nextTerminalId([...activeKnownTerminalIds, ...panelTerminalIds]);
    requestTerminalGeometryActivation(activeThreadRef, terminalId);
    if (terminalUiState.terminalIds.length === 0) {
      storeNewTerminal(activeThreadRef, terminalId);
    } else {
      // Same rule as the drawer's plus: one layout per thread, never a new group.
      if ((activeTerminalGroup?.terminalIds.length ?? 0) >= MAX_TERMINALS_PER_GROUP) {
        return;
      }
      storeSplitTerminal(activeThreadRef, terminalId);
    }
    setTerminalFocusRequestId((value) => value + 1);
    void persistLocalDraftThread();
    void openTerminalWithRollback(activeThreadRef, terminalId, {
      threadId: activeThreadId,
      terminalId,
      cwd: cwdForOpen,
      ...(activeThreadWorktreePath != null ? { worktreePath: activeThreadWorktreePath } : {}),
      env: projectScriptRuntimeEnv({
        project: { cwd: activeProject.workspaceRoot },
        worktreePath: activeThreadWorktreePath,
      }),
    });
  }, [
    activeProject,
    activeKnownTerminalIds,
    activeThreadId,
    activeThreadRef,
    openTerminalWithRollback,
    panelTerminalIds,
    persistLocalDraftThread,
    activeThreadWorktreePath,
    activeTerminalGroup,
    gitCwd,
    storeNewTerminal,
    storeSplitTerminal,
    terminalUiState.terminalIds.length,
  ]);
  const closeTerminal = useCallback(
    (terminalId: string) => {
      if (!activeThreadId || !activeThreadRef) return;
      const fallbackExitWrite = () =>
        writeTerminal({
          environmentId,
          input: { threadId: activeThreadId, terminalId, data: "exit\n" },
        });
      void (async () => {
        const closeResult = await closeTerminalMutation({
          environmentId,
          input: {
            threadId: activeThreadId,
            terminalId,
            deleteHistory: true,
          },
        });
        if (closeResult._tag === "Failure" && !isAtomCommandInterrupted(closeResult)) {
          await fallbackExitWrite();
        }
      })();
      storeCloseTerminal(activeThreadRef, terminalId);
      setTerminalFocusRequestId((value) => value + 1);
    },
    [
      activeThreadId,
      activeThreadRef,
      closeTerminalMutation,
      environmentId,
      storeCloseTerminal,
      writeTerminal,
    ],
  );
  const {
    runProjectScript,
    saveProjectScript,
    updateProjectScript,
    deleteProjectScript,
    projectActionAgentRequest,
  } = useChatProjectScripts({
    environmentId,
    routeThreadKey,
    activeProject,
    activeThread,
    activeThreadId,
    activeThreadRef,
    isServerThread,
    gitCwd,
    liveThreadActivities:
      routeServerThreadStatus === "live" ? routeServerThreadDetail?.activities : undefined,
    rightPanelSurfaces: rightPanelState.surfaces,
    activeKnownTerminalIds,
    panelTerminalIds,
    runningTerminalIds,
    activeTerminalId: terminalUiState.activeTerminalId,
    terminalMainSurfaceActive,
    runtimeMode,
    interactionMode,
    providerStatuses,
    sideChatChildren,
    composerRef,
    setLastInvokedScriptByProjectId,
    setTerminalUiLaunchContext,
    setTerminalFocusRequestId,
    storeSetMainSurface,
    persistLocalDraftThread,
    openTerminalWithRollback,
    writeTerminal,
    setThreadError,
    backgroundInterruptionFor,
    startThreadTurn,
  });

  const handleRuntimeModeChange = useCallback(
    (mode: RuntimeMode) => {
      if (mode === runtimeMode) return;
      setComposerDraftRuntimeMode(composerDraftTarget, mode);
      if (isLocalDraftThread) {
        setDraftThreadContext(composerDraftTarget, { runtimeMode: mode });
      }
      scheduleComposerFocus();
    },
    [
      isLocalDraftThread,
      runtimeMode,
      scheduleComposerFocus,
      composerDraftTarget,
      setComposerDraftRuntimeMode,
      setDraftThreadContext,
    ],
  );

  const handleInteractionModeChange = useCallback(
    (mode: ProviderInteractionMode) => {
      if (mode === interactionMode) return;
      setComposerDraftInteractionMode(composerDraftTarget, mode);
      if (isLocalDraftThread) {
        setDraftThreadContext(composerDraftTarget, { interactionMode: mode });
      }
      scheduleComposerFocus();
    },
    [
      interactionMode,
      isLocalDraftThread,
      scheduleComposerFocus,
      composerDraftTarget,
      setComposerDraftInteractionMode,
      setDraftThreadContext,
    ],
  );
  const toggleInteractionMode = useCallback(() => {
    handleInteractionModeChange(interactionMode === "plan" ? "default" : "plan");
  }, [handleInteractionModeChange, interactionMode]);
  const dismissPlanSidebarForCurrentTurn = useCallback(() => {
    planSidebarDismissedForTurnRef.current =
      taskList?.turnId ?? panelProposedPlan?.plan.turnId ?? "__dismissed__";
  }, [taskList?.turnId, panelProposedPlan?.plan.turnId]);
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
    [activeProject, activeThreadRef, activeWorkspaceRoot, clearCodePendingForThread],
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
    [activeThreadRef, visibleRightPanelTerminalSurface],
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
    [activeThreadRef, closeTerminalMutation, storeCloseTerminal, visibleRightPanelTerminalSurface],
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
      const target = rightPanelState.surfaces.find((surface) => surface.id === surfaceId);
      notifySecondarySurfaceActivated(target);
    },
    [activeThreadRef, notifySecondarySurfaceActivated, rightPanelState.surfaces],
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
      planSidebarOpen,
      syncArtifactRoute,
    ],
  );
  const openWorkingSideChat = useCallback(() => {
    if (!activeThreadRef) return;
    const threadId = activeSideChatActivity?.threadIds[0];
    if (!threadId) return;
    const thread = sideChatChildShells.find((entry) => entry.id === threadId);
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
        const surface = rightPanelState.surfaces.find(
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
    rightPanelState.surfaces,
    routeThreadRef,
    storeSetActiveTerminal,
    storeSetMainSurface,
  ]);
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
  }, [chatMainPaneEl, overviewPanelAllowed]);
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
  }, [activeThreadRef]);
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
        const surface = rightPanelState.surfaces.find(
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
      rightPanelState.surfaces,
      routeThreadRef,
      storeSetActiveTerminal,
      storeSetMainSurface,
    ],
  );
  const openOverviewPort = useCallback(
    (port: DiscoveredLocalServer) => {
      if (!overviewPanelRef) return;
      void openDiscoveredPort({ threadRef: overviewPanelRef, port, openPreview });
    },
    [overviewPanelRef, openPreview],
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
  /**
   * Archives side chats the person already agreed to close, all at once.
   *
   * Closing used to queue one "Archive side chat?" dialog per tab, so "Close
   * all" over twenty side chats was twenty clicks and twenty toasts. The close
   * confirmation now covers them; here they archive a few at a time, the tabs
   * go as each one succeeds, and one toast sums up the result.
   */
  const archiveSideChatSurfaces = useCallback(
    (surfaces: readonly SideChatSurface[]) => {
      if (!activeThreadRef || surfaces.length === 0) return;
      const parentThreadRef = activeThreadRef;
      setClosingSideChatThreadIds((current) => {
        const next = new Set(current);
        for (const surface of surfaces) next.add(surface.resourceId);
        return next;
      });
      void (async () => {
        let archived = 0;
        const notArchived: string[] = [];
        const failures: { readonly title: string; readonly message: string }[] = [];
        await forEachWithConcurrency(surfaces, SIDE_CHAT_ARCHIVE_CONCURRENCY, async (surface) => {
          const sideChatThreadRef = scopeThreadRef(
            parentThreadRef.environmentId,
            ThreadId.make(surface.resourceId),
          );
          // One chat may offer to stop its running servers; a batch does not
          // ask once per chat.
          const result = await archiveThreadAction(sideChatThreadRef, {
            quiet: surfaces.length > 1,
            knownSideChat: true,
          }).catch((error: unknown) => ({ _tag: "Thrown" as const, error }));
          if (result._tag === "Success") {
            archived += 1;
            useRightPanelStore.getState().closeSurface(parentThreadRef, surface.id);
            return;
          }
          notArchived.push(surface.resourceId);
          if (result._tag === "Thrown") {
            failures.push({
              title: surface.title,
              message: result.error instanceof Error ? result.error.message : "An error occurred.",
            });
            return;
          }
          if (isAtomCommandInterrupted(result)) return;
          const error = squashAtomCommandFailure(result);
          failures.push({
            title: surface.title,
            message: error instanceof Error ? error.message : "An error occurred.",
          });
        });

        if (notArchived.length > 0) {
          setClosingSideChatThreadIds((current) => {
            const next = new Set(current);
            for (const id of notArchived) next.delete(id);
            return next;
          });
        }
        const nextSurface = selectActiveRightPanelSurface(
          useRightPanelStore.getState().byThreadKey,
          parentThreadRef,
        );
        if (nextSurface?.kind === "preview" && nextSurface.resourceId) {
          setActivePreviewTab(parentThreadRef, nextSurface.resourceId);
        }
        if (archived > 0) {
          toastManager.add({
            id: "side-chat-archive-result",
            type: "success",
            title: archived === 1 ? "Side chat archived" : `${archived} side chats archived`,
          });
        }
        const firstFailure = failures[0];
        if (firstFailure !== undefined) {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title:
                failures.length === 1
                  ? `Failed to archive “${firstFailure.title}”`
                  : `Failed to archive ${failures.length} of ${surfaces.length} side chats`,
              description: firstFailure.message,
            }),
          );
        }
      })();
    },
    [activeThreadRef, archiveThreadAction],
  );
  const promoteSideChatSurface = useCallback(
    async (surface: Extract<RightPanelSurface, { kind: "side-chat" }>) => {
      if (
        !activeThreadRef ||
        !activeProject ||
        isAgentsProjectId(activeProject.id) ||
        promotingSideChatThreadId !== null
      )
        return;
      // Promotion is one-way: a promoted thread cannot become a side chat
      // again, so a misclick on the header button must not commit it.
      const confirmed = await confirmInApp(SIDE_CHAT_PROMOTION_CONFIRMATION, {
        confirmLabel: "Promote",
      });
      if (!confirmed) return;
      const sideChatThreadRef = scopeThreadRef(
        activeThreadRef.environmentId,
        ThreadId.make(surface.resourceId),
      );
      setPromotingSideChatThreadId(surface.resourceId);
      const result = await promoteSideChatAction(sideChatThreadRef);
      setPromotingSideChatThreadId(null);
      if (result._tag === "Failure") {
        if (!isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Failed to promote side chat",
              description: error instanceof Error ? error.message : "An error occurred.",
            }),
          );
        }
        return;
      }
      useRightPanelStore.getState().closeSurface(activeThreadRef, surface.id);
      toastManager.add({ type: "success", title: "Side chat promoted to a thread" });
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(sideChatThreadRef),
      });
    },
    [activeThreadRef, activeProject, navigate, promoteSideChatAction, promotingSideChatThreadId],
  );
  const cleanupRightPanelSurfaces = useCallback(
    (surfaces: readonly RightPanelSurface[]) => {
      if (!activeThreadRef) return;
      if (surfaces.some((surface) => surface.kind === "plan")) {
        dismissPlanSidebarForCurrentTurn();
      }

      const sideChats: SideChatSurface[] = [];
      for (const surface of surfaces) {
        if ((surface.kind === "preview" || surface.kind === "simulator") && surface.resourceId) {
          void closePreviewSession({
            closePreview,
            snapshot: activePreviewState.sessions[surface.resourceId] ?? null,
            tabId: surface.resourceId,
            threadRef: activeThreadRef,
          });
        }
        if (surface.kind === "terminal") {
          for (const terminalId of surface.terminalIds) {
            storeCloseTerminal(activeThreadRef, terminalId);
            void closeTerminalMutation({
              environmentId: activeThreadRef.environmentId,
              input: { threadId: activeThreadRef.threadId, terminalId, deleteHistory: true },
            });
          }
        }
        if (surface.kind === "side-chat") {
          sideChats.push(surface);
          continue;
        }
        useRightPanelStore.getState().closeSurface(activeThreadRef, surface.id);
      }
      archiveSideChatSurfaces(sideChats);
    },
    [
      activeThreadRef,
      activePreviewState.sessions,
      closePreview,
      closeTerminalMutation,
      dismissPlanSidebarForCurrentTurn,
      archiveSideChatSurfaces,
      storeCloseTerminal,
    ],
  );
  const syncActivePreviewSurface = useCallback(() => {
    if (!activeThreadRef) return;
    const nextActiveSurface = selectActiveRightPanelSurface(
      useRightPanelStore.getState().byThreadKey,
      activeThreadRef,
    );
    if (nextActiveSurface?.kind === "preview" && nextActiveSurface.resourceId) {
      setActivePreviewTab(activeThreadRef, nextActiveSurface.resourceId);
    }
  }, [activeThreadRef]);
  const syncActiveArtifactRoute = useCallback(() => {
    if (!activeThreadRef) return;
    syncArtifactRoute(
      selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, activeThreadRef),
    );
  }, [activeThreadRef, syncArtifactRoute]);
  /**
   * Asks before a person closes tabs that hold live state, and answers with
   * the subset still open afterwards. Only the tab strip's own close actions
   * come through here: an agent's `preview_close` and an expiring tab close on
   * other paths and never ask. The list is re-read after the answer because an
   * agent may have closed one of them while the dialog was open.
   */
  const confirmUserClose = useCallback(
    async (
      surfaces: readonly RightPanelSurface[],
    ): Promise<readonly RightPanelSurface[] | null> => {
      if (!activeThreadRef) return null;
      const confirmation = describeRightPanelCloseConfirmation(surfaces);
      if (
        confirmation !== null &&
        !(await confirmInApp(confirmation.message, { confirmLabel: confirmation.confirmLabel }))
      ) {
        return null;
      }
      const stillOpen = new Set(
        selectThreadRightPanelState(
          useRightPanelStore.getState().byThreadKey,
          activeThreadRef,
        ).surfaces.map((entry) => entry.id),
      );
      return surfaces.filter((surface) => stillOpen.has(surface.id));
    },
    [activeThreadRef],
  );
  const closeRightPanelSurface = useCallback(
    async (surface: RightPanelSurface) => {
      if (!activeThreadRef) return;
      const surfaces = await confirmUserClose([surface]);
      if (surfaces === null) return;
      cleanupRightPanelSurfaces(surfaces);
      syncActivePreviewSurface();
      syncActiveArtifactRoute();
    },
    [
      activeThreadRef,
      cleanupRightPanelSurfaces,
      confirmUserClose,
      syncActiveArtifactRoute,
      syncActivePreviewSurface,
    ],
  );
  const closeOtherRightPanelSurfaces = useCallback(
    async (surface: RightPanelSurface) => {
      if (!activeThreadRef) return;
      const surfaces = await confirmUserClose(
        rightPanelState.surfaces.filter((entry) => entry.id !== surface.id),
      );
      if (surfaces === null) return;
      cleanupRightPanelSurfaces(surfaces);
      const nextActive = selectActiveRightPanelSurface(
        useRightPanelStore.getState().byThreadKey,
        activeThreadRef,
      );
      syncActivePreviewSurface();
      syncArtifactRoute(nextActive);
    },
    [
      activeThreadRef,
      cleanupRightPanelSurfaces,
      confirmUserClose,
      rightPanelState.surfaces,
      syncArtifactRoute,
      syncActivePreviewSurface,
    ],
  );
  const closeRightPanelSurfacesToRight = useCallback(
    async (surface: RightPanelSurface) => {
      if (!activeThreadRef) return;
      const surfaceIndex = rightPanelState.surfaces.findIndex((entry) => entry.id === surface.id);
      if (surfaceIndex < 0) return;
      const surfaces = await confirmUserClose(rightPanelState.surfaces.slice(surfaceIndex + 1));
      if (surfaces === null) return;
      cleanupRightPanelSurfaces(surfaces);
      const nextActive = selectActiveRightPanelSurface(
        useRightPanelStore.getState().byThreadKey,
        activeThreadRef,
      );
      syncActivePreviewSurface();
      syncArtifactRoute(nextActive);
    },
    [
      activeThreadRef,
      cleanupRightPanelSurfaces,
      confirmUserClose,
      rightPanelState.surfaces,
      syncArtifactRoute,
      syncActivePreviewSurface,
    ],
  );
  const closeAllRightPanelSurfaces = useCallback(async () => {
    if (!activeThreadRef) return;
    const surfaces = await confirmUserClose(rightPanelState.surfaces);
    if (surfaces === null) return;
    cleanupRightPanelSurfaces(surfaces);
    syncActiveArtifactRoute();
  }, [
    activeThreadRef,
    cleanupRightPanelSurfaces,
    confirmUserClose,
    rightPanelState.surfaces,
    syncActiveArtifactRoute,
  ]);
  const reorderRightPanelSurface = useCallback(
    (surface: RightPanelSurface, overSurfaceId: string) => {
      if (!activeThreadRef) return;
      useRightPanelStore.getState().reorderSurface(activeThreadRef, surface.id, overSurfaceId);
    },
    [activeThreadRef],
  );
  const renameRightPanelSurface = useCallback(
    (surface: RightPanelSurface, title: string) => {
      if (!activeThreadRef) return;
      if (surface.kind !== "side-chat") {
        useRightPanelStore.getState().renameSurface(activeThreadRef, surface.id, title);
        return;
      }
      const trimmed = title.trim();
      if (trimmed.length === 0) {
        toastManager.add({
          type: "warning",
          title: "Chat title cannot be empty",
        });
        return;
      }
      const previousTitle = surface.title;
      if (trimmed === previousTitle && surface.customTitle === undefined) {
        return;
      }
      // Update the local tab immediately and persist to the server so remote
      // connected devices, overview panels, and agent tools stay in sync.
      useRightPanelStore.getState().renameSurface(activeThreadRef, surface.id, trimmed);
      void updateThreadMetadata({
        environmentId: activeThreadRef.environmentId,
        input: {
          threadId: ThreadId.make(surface.resourceId),
          title: trimmed,
        },
      }).then((result) => {
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          useRightPanelStore.getState().renameSurface(activeThreadRef, surface.id, previousTitle);
          const error = squashAtomCommandFailure(result);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Failed to rename side chat",
              description: error instanceof Error ? error.message : "An error occurred.",
            }),
          );
        }
      });
    },
    [activeThreadRef, updateThreadMetadata],
  );
  const copyRightPanelFilePath = useCallback((relativePath: string) => {
    if (typeof window === "undefined" || !navigator.clipboard?.writeText) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Failed to copy path",
          description: "Clipboard API unavailable.",
        }),
      );
      return;
    }

    void navigator.clipboard.writeText(relativePath).then(
      () => {
        toastManager.add({
          type: "success",
          title: "Path copied",
          description: relativePath,
        });
      },
      (error) => {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Failed to copy path",
            description: error instanceof Error ? error.message : "An error occurred.",
          }),
        );
      },
    );
  }, []);
  const copySideChatId = useCallback((threadId: string) => {
    if (typeof window === "undefined" || !navigator.clipboard?.writeText) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Failed to copy chat ID",
          description: "Clipboard API unavailable.",
        }),
      );
      return;
    }

    void navigator.clipboard.writeText(threadId).then(
      () => {
        toastManager.add({
          type: "success",
          title: "Chat ID copied",
          description: threadId,
        });
      },
      (error) => {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Failed to copy chat ID",
            description: error instanceof Error ? error.message : "An error occurred.",
          }),
        );
      },
    );
  }, []);
  useEffect(
    () =>
      subscribePreviewAction((action) => {
        if (action === "toggle-panel") togglePreviewPanel();
      }),
    [togglePreviewPanel],
  );
  // Debounce *showing* the scroll-to-bottom pill so it doesn't flash during
  // thread switches. LegendList fires scroll events with isAtEnd=false while
  // initialScrollAtEnd is settling; hiding is always immediate.
  const showScrollDebouncer = useRef(
    new Debouncer(() => setShowScrollToBottom(true), { wait: 150 }),
  );
  const restoredTimelineScroll = useTimelineInitialScroll(
    timelineThreadScrollMemory,
    routeThreadKey,
  );
  const [timelineLiveFollowByThreadKey, setTimelineLiveFollowByThreadKey] = useState<
    Record<string, boolean>
  >({});
  const timelineLiveFollowEnabled =
    timelineLiveFollowByThreadKey[routeThreadKey] ?? restoredTimelineScroll?.followEnd ?? true;
  const setTimelineLiveFollowEnabled = useCallback(
    (enabled: boolean) => {
      setTimelineLiveFollowByThreadKey((existing) =>
        existing[routeThreadKey] === enabled
          ? existing
          : { ...existing, [routeThreadKey]: enabled },
      );
    },
    [routeThreadKey],
  );
  const timelineScrollModeRef = useRef<TimelineScrollMode>("following-end");
  const anchorUserScrollGenerationRef = useRef(0);
  const liveFollowUserScrollGenerationRef = useRef<number | null>(0);
  const timelineManualNavigationActiveRef = useRef(false);
  const timelineManualNavigationTowardEndRef = useRef(false);
  const cancelTimelineLiveFollowForUserNavigation = useCallback(
    (towardEnd = false) => {
      const alreadyOwnsViewport =
        timelineManualNavigationActiveRef.current &&
        timelineManualNavigationTowardEndRef.current === towardEnd;
      // Persist ownership only when the navigation direction changes.
      if (alreadyOwnsViewport) return;
      if (!timelineManualNavigationActiveRef.current) {
        anchorUserScrollGenerationRef.current += 1;
      }
      timelineManualNavigationActiveRef.current = true;
      timelineManualNavigationTowardEndRef.current = towardEnd;
      setTimelineLiveFollowEnabled(false);
      timelineScrollModeRef.current = "free-scrolling";
      liveFollowUserScrollGenerationRef.current = null;
      showScrollDebouncer.current.maybeExecute();
      const scrollOffset = legendListRef.current?.getState?.().scroll;
      if (typeof scrollOffset === "number" && Number.isFinite(scrollOffset)) {
        rememberTimelineThreadScroll(timelineThreadScrollMemory, routeThreadKey, {
          scrollOffset,
          followEnd: false,
        });
      }
    },
    [routeThreadKey, setTimelineLiveFollowEnabled],
  );
  // Live-follow stays active after send/thread-open until an actual list scroll
  // gesture opts out.
  const scrollToEnd = useCallback(
    (animated = false) => {
      isAtEndRef.current = true;
      timelineManualNavigationActiveRef.current = false;
      timelineManualNavigationTowardEndRef.current = false;
      setTimelineLiveFollowEnabled(true);
      timelineScrollModeRef.current = "following-end";
      liveFollowUserScrollGenerationRef.current = anchorUserScrollGenerationRef.current;
      showScrollDebouncer.current.cancel();
      setShowScrollToBottom(false);
      rememberTimelineThreadScroll(timelineThreadScrollMemory, routeThreadKey, {
        scrollOffset: 0,
        followEnd: true,
      });
      withTimelineScrollWriter("chatScrollToEnd", () => {
        void legendListRef.current?.scrollToEnd?.({ animated });
      });
    },
    [routeThreadKey, setTimelineLiveFollowEnabled],
  );
  const prepareTimelineForSend = useCallback(
    (messageId: MessageId) => {
      const plan = resolveTimelineSendScrollPlan({
        messageId,
      });
      timelineManualNavigationActiveRef.current = false;
      timelineManualNavigationTowardEndRef.current = false;
      timelineScrollModeRef.current = plan.mode;
      scrollToEnd(false);
    },
    [scrollToEnd],
  );

  const onIsAtEndChange = useCallback(
    (isAtEnd: boolean) => {
      const manualNavigationActive = timelineManualNavigationActiveRef.current;
      const shouldResumeLiveFollow = shouldResumeTimelineLiveFollow({
        isAtEnd,
        manualNavigationActive,
        manualNavigationTowardEnd: timelineManualNavigationTowardEndRef.current,
      });
      if (isAtEnd && !shouldResumeLiveFollow) {
        return;
      }
      if (
        !isAtEnd &&
        liveFollowUserScrollGenerationRef.current === anchorUserScrollGenerationRef.current
      ) {
        showScrollDebouncer.current.cancel();
        setShowScrollToBottom(false);
        return;
      }
      const isExplicitManualReturn = isAtEnd && manualNavigationActive && shouldResumeLiveFollow;
      if (isAtEndRef.current === isAtEnd && !isExplicitManualReturn) return;
      isAtEndRef.current = isAtEnd;
      if (isAtEnd) {
        timelineManualNavigationActiveRef.current = false;
        timelineManualNavigationTowardEndRef.current = false;
        setTimelineLiveFollowEnabled(true);
        timelineScrollModeRef.current = "following-end";
        liveFollowUserScrollGenerationRef.current = anchorUserScrollGenerationRef.current;
        showScrollDebouncer.current.cancel();
        setShowScrollToBottom(false);
        rememberTimelineThreadScroll(timelineThreadScrollMemory, routeThreadKey, {
          scrollOffset: 0,
          followEnd: true,
        });
      } else {
        setTimelineLiveFollowEnabled(false);
        timelineScrollModeRef.current = "free-scrolling";
        liveFollowUserScrollGenerationRef.current = null;
        const scrollOffset = legendListRef.current?.getState?.().scroll;
        if (typeof scrollOffset === "number" && Number.isFinite(scrollOffset)) {
          rememberTimelineThreadScroll(timelineThreadScrollMemory, routeThreadKey, {
            scrollOffset,
            followEnd: false,
          });
        }
        showScrollDebouncer.current.maybeExecute();
      }
    },
    [routeThreadKey, setTimelineLiveFollowEnabled],
  );
  const onTimelineScrollStateChange = useCallback(
    ({
      scrollOffset,
      isAtEnd,
    }: {
      readonly scrollOffset: number;
      readonly isAtEnd: boolean | undefined;
    }) => {
      rememberTimelineThreadScroll(timelineThreadScrollMemory, routeThreadKey, {
        scrollOffset,
        followEnd: resolveTimelineScrollSnapshotFollowEnd({
          isAtEnd,
          scrollMode: timelineScrollModeRef.current,
        }),
      });
    },
    [routeThreadKey],
  );

  useLayoutEffect(() => {
    const threadKey = routeThreadKey;
    const restored = timelineThreadScrollMemory.get(threadKey) ?? null;
    const shouldFollowEnd = restored?.followEnd ?? true;
    isAtEndRef.current = shouldFollowEnd;
    setTimelineLiveFollowEnabled(shouldFollowEnd);
    timelineScrollModeRef.current = shouldFollowEnd ? "following-end" : "free-scrolling";
    liveFollowUserScrollGenerationRef.current = shouldFollowEnd
      ? anchorUserScrollGenerationRef.current
      : null;
    timelineManualNavigationActiveRef.current = !shouldFollowEnd;
    timelineManualNavigationTowardEndRef.current = false;
    showScrollDebouncer.current.cancel();
    setShowScrollToBottom(!shouldFollowEnd);

    return () => {
      showScrollDebouncer.current.cancel();
    };
  }, [routeThreadKey, setTimelineLiveFollowEnabled]);

  useEffect(() => {
    setPullRequestDialogState(null);
    if (planSidebarOpenOnNextThreadRef.current) {
      planSidebarOpenOnNextThreadRef.current = false;
      if (activeThreadRef) {
        useRightPanelStore.getState().open(activeThreadRef, "plan");
      }
    }
    planSidebarDismissedForTurnRef.current = null;
    // activeThreadRef resets transitively with the active thread.
  }, [activeThread?.id]);

  // Auto-open the plan sidebar when task steps arrive for the current turn.
  // Don't auto-open for tasks carried over from a previous turn (the user can open manually).
  useEffect(() => {
    if (!autoOpenPlanSidebar) return;
    if (!taskList) return;
    if (planSidebarOpen) return;
    const latestTurnId = activeLatestTurn?.turnId ?? null;
    if (latestTurnId && taskList.turnId !== latestTurnId) return;
    const turnKey = taskList.turnId ?? panelProposedPlan?.plan.turnId ?? "__dismissed__";
    if (planSidebarDismissedForTurnRef.current === turnKey) return;
    if (activeThreadRef) {
      useRightPanelStore.getState().open(activeThreadRef, "plan");
    }
  }, [
    taskList,
    activeLatestTurn?.turnId,
    activeThreadRef,
    autoOpenPlanSidebar,
    planSidebarOpen,
    panelProposedPlan?.plan.turnId,
  ]);

  useEffect(() => {
    setIsRevertingCheckpoint(false);
  }, [activeThread?.id]);

  useEffect(() => {
    if (
      !shouldAutoFocusComposerOnThreadOpen({
        hasThread: Boolean(activeThread?.id),
        terminalSurfaceActive: terminalMainSurfaceActive,
        previewFocused: isPreviewFocused(),
        usesOnScreenKeyboard,
      })
    ) {
      return;
    }
    const frame = window.requestAnimationFrame(() => {
      focusComposer();
    });
    return () => {
      window.cancelAnimationFrame(frame);
    };
  }, [activeThread?.id, focusComposer, terminalMainSurfaceActive, usesOnScreenKeyboard]);

  useEffect(() => {
    if (!activeThread?.id) return;
    if (activeThread.messages.length === 0) {
      return;
    }
    const serverIds = new Set(activeThread.messages.map((message) => message.id));
    const removedMessages = optimisticUserMessages.filter((message) => serverIds.has(message.id));
    if (removedMessages.length === 0) {
      return;
    }
    const timer = window.setTimeout(() => {
      setOptimisticUserMessages((existing) =>
        existing.filter((message) => !serverIds.has(message.id)),
      );
    }, 0);
    for (const removedMessage of removedMessages) {
      const previewUrls = collectUserMessageBlobPreviewUrls(removedMessage);
      if (previewUrls.length > 0) {
        handoffAttachmentPreviews(removedMessage.id, previewUrls);
        continue;
      }
      revokeUserMessagePreviewUrls(removedMessage);
    }
    return () => {
      window.clearTimeout(timer);
    };
  }, [activeThread?.id, activeThread?.messages, handoffAttachmentPreviews, optimisticUserMessages]);

  useEffect(() => {
    composerSendScopeRef.current += 1;
    sendInFlightRef.current = false;
    setOptimisticUserMessages((existing) => {
      for (const message of existing) {
        revokeUserMessagePreviewUrls(message);
      }
      return [];
    });
    resetLocalDispatch();
    chatAuxDialogsRef.current?.closeExpandedImage();
  }, [activeThreadKey, draftId, resetLocalDispatch, threadId]);

  const activeWorktreePath = activeThread?.worktreePath ?? null;
  const derivedEnvMode: DraftThreadEnvMode = resolveEffectiveEnvMode({
    activeWorktreePath,
    hasServerThread: isServerThread,
    draftThreadEnvMode: isLocalDraftThread ? draftThread?.envMode : undefined,
  });
  const canOverrideServerThreadEnvMode = Boolean(
    isServerThread &&
    activeThread &&
    activeThread.messages.length === 0 &&
    activeThread.worktreePath === null &&
    !envLocked,
  );
  const envMode: DraftThreadEnvMode = canOverrideServerThreadEnvMode
    ? (pendingServerThreadEnvMode ?? draftThread?.envMode ?? derivedEnvMode)
    : derivedEnvMode;
  const activeThreadBranch =
    canOverrideServerThreadEnvMode && pendingServerThreadBranch !== undefined
      ? pendingServerThreadBranch
      : (activeThread?.branch ?? null);
  const startFromOrigin = isLocalDraftThread
    ? (draftThread?.startFromOrigin ?? false)
    : canOverrideServerThreadEnvMode
      ? (pendingServerThreadStartFromOriginByThreadId[activeThread?.id ?? ""] ??
        primaryServerSettings.newWorktreesStartFromOrigin)
      : false;
  const sendEnvMode = resolveSendEnvMode({
    requestedEnvMode: envMode,
    isGitRepo,
  });
  const localCheckoutBranchMismatch = useMemo(
    () =>
      isServerThread
        ? resolveLocalCheckoutBranchMismatch({
            effectiveEnvMode: envMode,
            activeWorktreePath,
            activeThreadBranch,
            currentGitBranch: gitStatusQuery.data?.refName ?? null,
          })
        : null,
    [activeThreadBranch, activeWorktreePath, envMode, gitStatusQuery.data?.refName, isServerThread],
  );
  const openBranchRestoreConfirm = useCallback(() => {
    chatAuxDialogsRef.current?.openBranchRestoreConfirm();
  }, []);

  return {
    focusComposer,
    scheduleComposerFocus,
    onTimelineFileDragEnter,
    onTimelineFileDragOver,
    onTimelineFileDragLeave,
    onTimelineFileDrop,
    addTerminalContextToDraft,
    showTerminalSurface,
    splitTerminal,
    createNewTerminal,
    closeTerminal,
    runProjectScript,
    saveProjectScript,
    updateProjectScript,
    deleteProjectScript,
    projectActionAgentRequest,
    handleRuntimeModeChange,
    handleInteractionModeChange,
    toggleInteractionMode,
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
    toggleRightPanel,
    toggleRightPanelMaximized,
    archiveSideChatSurfaces,
    promoteSideChatSurface,
    cleanupRightPanelSurfaces,
    syncActivePreviewSurface,
    syncActiveArtifactRoute,
    confirmUserClose,
    closeRightPanelSurface,
    closeOtherRightPanelSurfaces,
    closeRightPanelSurfacesToRight,
    closeAllRightPanelSurfaces,
    reorderRightPanelSurface,
    renameRightPanelSurface,
    copyRightPanelFilePath,
    copySideChatId,
    showScrollDebouncer,
    restoredTimelineScroll,
    timelineLiveFollowByThreadKey,
    setTimelineLiveFollowByThreadKey,
    timelineLiveFollowEnabled,
    setTimelineLiveFollowEnabled,
    timelineScrollModeRef,
    anchorUserScrollGenerationRef,
    liveFollowUserScrollGenerationRef,
    timelineManualNavigationActiveRef,
    timelineManualNavigationTowardEndRef,
    cancelTimelineLiveFollowForUserNavigation,
    scrollToEnd,
    prepareTimelineForSend,
    onIsAtEndChange,
    onTimelineScrollStateChange,
    activeWorktreePath,
    derivedEnvMode,
    canOverrideServerThreadEnvMode,
    envMode,
    activeThreadBranch,
    startFromOrigin,
    sendEnvMode,
    localCheckoutBranchMismatch,
    openBranchRestoreConfirm,
  };
}

export type ChatViewRightPanel = ReturnType<typeof useChatViewRightPanel>;
