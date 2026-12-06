import { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import { projectScriptRuntimeEnv } from "@t3tools/shared/projectScripts";
import { nextTerminalId } from "@t3tools/shared/terminalLabels";
import { type DragEvent as ReactDragEvent, useCallback, useMemo } from "react";

import { type DraftThreadEnvMode } from "../../composerDraftStore";
import { isPreviewFocused } from "../../lib/previewFocus";
import { type TerminalContextSelection } from "../../lib/terminalContext";
import { requestTerminalGeometryActivation } from "../../terminalGeometryActivation";
import { MAX_TERMINALS_PER_GROUP } from "../../types";
import {
  resolveEffectiveEnvMode,
  resolveLocalCheckoutBranchMismatch,
} from "../BranchToolbar.logic";
import { useChatProjectScripts } from "../chat/useChatProjectScripts";
import { resolveSendEnvMode, shouldRestoreComposerFocus } from "../ChatView.logic";
import { type ChatViewContentProps } from "./chatViewTypes";
import { useChatViewOverviewPanel } from "./useChatViewOverviewPanel";
import { useChatViewRightPanelSurfaceManagement } from "./useChatViewRightPanelSurfaceManagement";
import { useChatViewRightPanelSurfaces } from "./useChatViewRightPanelSurfaces";
import type { ChatViewThreadState } from "./useChatViewThreadState";
import { useChatViewTimelineScrollAndReset } from "./useChatViewTimelineScrollAndReset";
import type { ChatViewTimelineState } from "./useChatViewTimelineState";

export function useChatViewRightPanel(
  _props: ChatViewContentProps,
  threadState: ChatViewThreadState,
  timelineState: ChatViewTimelineState,
) {
  const {
    environmentId,
    routeServerThreadDetail,
    routeServerThreadStatus,
    routeThreadKey,
    writeTerminal,
    closeTerminalMutation,
    startThreadTurn,
    composerDraftTarget,
    draftThread,
    primaryServerSettings,
    setComposerDraftRuntimeMode,
    setComposerDraftInteractionMode,
    setDraftThreadContext,
    composerRef,
    setIsFileDragOverTimeline,
    chatAuxDialogsRef,
    usesOnScreenKeyboard,
    setTerminalFocusRequestId,
    setTerminalUiLaunchContext,
    pendingServerThreadEnvMode,
    pendingServerThreadBranch,
    setLastInvokedScriptByProjectId,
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
    runtimeMode,
    interactionMode,
    isLocalDraftThread,
    activeThreadId,
    runningTerminalIds,
    activeKnownTerminalIds,
    activeThreadRef,
    sideChatChildren,
    rightPanelSurfaces,
    panelTerminalIds,
    activeProject,
    openTerminalWithRollback,
    persistLocalDraftThread,
    handleMainSurfaceChange,
    providerStatuses,
    pendingServerThreadStartFromOriginByThreadId,
  } = threadState;
  const {
    backgroundInterruptionFor,
    gitCwd,
    gitStatusQuery,
    activeThreadWorktreePath,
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

  const onTimelineFileDragEnter = useCallback(
    (event: ReactDragEvent<HTMLDivElement>) => {
      if (!event.dataTransfer.types.includes("Files")) return;
      event.preventDefault();
      setIsFileDragOverTimeline(true);
    },
    [setIsFileDragOverTimeline],
  );
  const onTimelineFileDragOver = useCallback(
    (event: ReactDragEvent<HTMLDivElement>) => {
      if (!event.dataTransfer.types.includes("Files")) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
      setIsFileDragOverTimeline(true);
    },
    [setIsFileDragOverTimeline],
  );
  const onTimelineFileDragLeave = useCallback(
    (event: ReactDragEvent<HTMLDivElement>) => {
      if (!event.dataTransfer.types.includes("Files")) return;
      const nextTarget = event.relatedTarget;
      if (nextTarget instanceof Node && event.currentTarget.contains(nextTarget)) return;
      setIsFileDragOverTimeline(false);
    },
    [setIsFileDragOverTimeline],
  );
  const onTimelineFileDrop = useCallback(
    (event: ReactDragEvent<HTMLDivElement>) => {
      if (!event.dataTransfer.types.includes("Files")) return;
      event.preventDefault();
      event.stopPropagation();
      setIsFileDragOverTimeline(false);
      composerRef.current?.addFiles(Array.from(event.dataTransfer.files));
    },
    [composerRef, setIsFileDragOverTimeline],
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
      setTerminalFocusRequestId,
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
    setTerminalFocusRequestId,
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
      setTerminalFocusRequestId,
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
    rightPanelSurfaces,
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

  const surfaces = useChatViewRightPanelSurfaces(threadState, timelineState);
  const surfaceManagement = useChatViewRightPanelSurfaceManagement(threadState, {
    dismissPlanSidebarForCurrentTurn: surfaces.dismissPlanSidebarForCurrentTurn,
    syncArtifactRoute: surfaces.syncArtifactRoute,
  });
  const overviewPanel = useChatViewOverviewPanel(threadState, timelineState);
  const timelineScroll = useChatViewTimelineScrollAndReset(threadState, timelineState, {
    focusComposer,
  });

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
  }, [chatAuxDialogsRef]);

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
    ...surfaces,
    ...overviewPanel,
    ...surfaceManagement,
    ...timelineScroll,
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
