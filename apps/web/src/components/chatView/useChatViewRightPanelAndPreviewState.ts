import { useVibeItemChats } from "../../state/vibeItemChats";
import { projectVibeChat } from "../../vibeItemChats";
import {
  type EnvironmentId,
  type PreviewSessionSnapshot,
  type ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { takenOverPreviewTabs } from "@t3tools/client-runtime/preview/tab-control";
import { scopeThreadShell } from "@t3tools/client-runtime/state/models";
import type { AtomCommand, AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import {
  selectThreadPreviewMiniPlayer,
  usePreviewMiniPlayerStore,
} from "../../previewMiniPlayerStore";
import {
  isPreviewSupportedInRuntime,
  setActivePreviewTab,
  useThreadPreviewState,
  type DesktopPreviewOverlay,
} from "../../previewStateStore";
import {
  clampRightPanelSplitRatio,
  resolveRightPanelThreadFocus,
  selectActiveRightPanel,
  selectActiveRightPanelSurface,
  selectSecondaryRightPanelSurface,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "../../rightPanelStore";
import {
  deriveWorkingSideChatsByParent,
  sideChatDisplayTitle,
  sideChatParentActivityKey,
} from "../../sideChat";
import { readEnvironmentSupportsSideChats } from "../../state/entities";
import { previewEnvironment } from "../../state/preview";
import { useEnvironmentQuery } from "../../state/query";
import { environmentShell } from "../../state/shell";
import { useStartupResumeStore } from "../../startupResumeStore";
import type { Thread } from "../../types";
import { previewControllerFromAgentControl } from "../preview/previewTabAgentIndicator";
import { reconcileHydratedBrowserSurfaces } from "../preview/reconcileHydratedBrowserSurfaces";
import {
  resolveNewSimulatorSessions,
  type SimulatorSessionsSeen,
} from "../simulator/simulatorAutoFocus";
import { retainClosingSideChatThreadIds } from "../ChatView.logic";

type AtomCommandRunner<T> =
  T extends AtomCommand<infer W, infer A, infer E>
    ? (value: W) => Promise<AtomCommandResult<A, E>>
    : never;

export interface UseChatViewRightPanelAndPreviewStateOptions {
  readonly environmentId: EnvironmentId;
  readonly embeddedSideChat: boolean;
  readonly hideWorkspaceHeader: boolean;
  readonly shouldUsePlanSidebarSheet: boolean;
  readonly terminalMainSurfaceActive: boolean;
  readonly isServerThread: boolean;
  readonly activeThread: Thread | undefined;
  readonly activeThreadRef: ScopedThreadRef | null;
  readonly activeThreadKey: string | null;
  readonly reportPreviewActivity: AtomCommandRunner<typeof previewEnvironment.reportActivity>;
}

/**
 * Owns narrow per-field right-panel subscriptions, side-chat child discovery &
 * reconciliation, preview/simulator surface state, taken-over tab handback,
 * and responsive sheet-entry suppression.
 */
export function useChatViewRightPanelAndPreviewState(
  options: UseChatViewRightPanelAndPreviewStateOptions,
) {
  const {
    environmentId,
    embeddedSideChat,
    hideWorkspaceHeader,
    shouldUsePlanSidebarSheet,
    terminalMainSurfaceActive,
    isServerThread,
    activeThread,
    activeThreadRef,
    activeThreadKey,
    reportPreviewActivity,
  } = options;

  const startupResumePendingByThreadKey = useStartupResumeStore(
    (state) => state.pendingStartedAtByThreadKey,
  );
  const [closingSideChatThreadIds, setClosingSideChatThreadIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [promotingSideChatThreadId, setPromotingSideChatThreadId] = useState<string | null>(null);
  const activeEnvironmentShell = useEnvironmentQuery(
    activeThreadRef ? environmentShell.stateAtom(activeThreadRef.environmentId) : null,
  );
  const sideChatShellSnapshot =
    activeEnvironmentShell.data?.snapshot._tag === "Some"
      ? activeEnvironmentShell.data.snapshot.value
      : null;
  const { groups: vibeGroups, ready: vibeLinksReady } = useVibeItemChats(
    activeThreadRef?.environmentId,
  );
  const sideChatShellThreads = sideChatShellSnapshot?.threads;
  const sideChatChildShells = useMemo(
    () =>
      activeThreadRef && sideChatShellThreads
        ? sideChatShellThreads
            .map((thread) => projectVibeChat(thread, vibeGroups, activeThreadRef.threadId))
            .filter(
              (thread) =>
                thread.isSideChat === true &&
                thread.sideChatParentThreadId === activeThreadRef.threadId &&
                thread.archivedAt === null,
            )
            .map((thread) => scopeThreadShell(activeThreadRef.environmentId, thread))
        : [],
    [activeThreadRef, sideChatShellThreads, vibeGroups],
  );
  const allSideChatChildren = useMemo(
    () =>
      sideChatChildShells.map((thread) => ({
        threadId: thread.id,
        title: sideChatDisplayTitle(thread.title),
      })),
    [sideChatChildShells],
  );
  const sideChatChildren = useMemo(
    () => allSideChatChildren.filter((thread) => !closingSideChatThreadIds.has(thread.threadId)),
    [allSideChatChildren, closingSideChatThreadIds],
  );
  const activeSideChatActivity = useMemo(() => {
    if (!activeThreadRef) return null;
    return (
      deriveWorkingSideChatsByParent(
        sideChatChildShells.filter((thread) => !closingSideChatThreadIds.has(thread.id)),
        startupResumePendingByThreadKey,
      ).get(sideChatParentActivityKey(activeThreadRef.environmentId, activeThreadRef.threadId)) ??
      null
    );
  }, [
    activeThreadRef,
    closingSideChatThreadIds,
    sideChatChildShells,
    startupResumePendingByThreadKey,
  ]);

  // Narrow per-field subscriptions keep unrelated right-panel mutations (such
  // as scroll/split updates) from triggering broad re-renders across the chat.
  const activeRightPanelKind = useRightPanelStore((state) =>
    selectActiveRightPanel(state.byThreadKey, activeThreadRef),
  );
  const rightPanelOpen = useRightPanelStore(
    (state) => selectThreadRightPanelState(state.byThreadKey, activeThreadRef).isOpen,
  );
  const rightPanelMaximizedSetting = useRightPanelStore(
    (state) => selectThreadRightPanelState(state.byThreadKey, activeThreadRef).maximized === true,
  );
  const rightPanelWidth = useRightPanelStore(
    (state) => selectThreadRightPanelState(state.byThreadKey, activeThreadRef).panelWidth,
  );
  const rightPanelSurfaces = useRightPanelStore(
    (state) => selectThreadRightPanelState(state.byThreadKey, activeThreadRef).surfaces,
  );
  const rightPanelSplitDirection = useRightPanelStore((state) =>
    selectThreadRightPanelState(state.byThreadKey, activeThreadRef).splitDirection === "vertical"
      ? ("vertical" as const)
      : ("horizontal" as const),
  );
  const rightPanelSplitRatio = useRightPanelStore((state) =>
    clampRightPanelSplitRatio(
      selectThreadRightPanelState(state.byThreadKey, activeThreadRef).splitRatio,
    ),
  );
  const activeRightPanelSurface = useRightPanelStore((state) =>
    selectActiveRightPanelSurface(state.byThreadKey, activeThreadRef),
  );
  const secondaryRightPanelSurface = useRightPanelStore((state) =>
    selectSecondaryRightPanelSurface(state.byThreadKey, activeThreadRef),
  );
  // Sheet/mobile layouts render only the primary surface; never treat a
  // hidden secondary surface as visible, open, or owning a browser/terminal.
  const visibleSecondaryRightPanelSurface = shouldUsePlanSidebarSheet
    ? null
    : secondaryRightPanelSurface;
  const diffOpen =
    activeRightPanelKind === "diff" || visibleSecondaryRightPanelSurface?.kind === "diff";
  const visibleRightPanelPreviewSurface =
    activeRightPanelSurface?.kind === "preview"
      ? activeRightPanelSurface
      : visibleSecondaryRightPanelSurface?.kind === "preview"
        ? visibleSecondaryRightPanelSurface
        : null;
  const visibleRightPanelTerminalSurface =
    activeRightPanelSurface?.kind === "terminal"
      ? activeRightPanelSurface
      : visibleSecondaryRightPanelSurface?.kind === "terminal"
        ? visibleSecondaryRightPanelSurface
        : null;

  const activePreviewState = useThreadPreviewState(activeThreadRef);
  const previewOwnerThreadRef = useMemo<ScopedThreadRef | null>(() => {
    if (!activeThreadRef) return null;
    if (activeThread?.isSideChat === true && activeThread.sideChatParentThreadId) {
      return {
        environmentId: activeThreadRef.environmentId,
        threadId: activeThread.sideChatParentThreadId,
      };
    }
    return activeThreadRef;
  }, [activeThread?.isSideChat, activeThread?.sideChatParentThreadId, activeThreadRef]);
  const ownerPreviewState = useThreadPreviewState(previewOwnerThreadRef);
  const serverTakenOverPreviewTabs = useMemo(
    () => takenOverPreviewTabs(Object.values(ownerPreviewState.sessions)),
    [ownerPreviewState.sessions],
  );
  const serverTakenOverPreviewKey = useMemo(
    () => serverTakenOverPreviewTabs.map((tab) => `${tab.threadId}:${tab.tabId}`).join(","),
    [serverTakenOverPreviewTabs],
  );
  const [optimisticallyHandedBackTabIds, setOptimisticallyHandedBackTabIds] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [isHandingBackPreviewTabs, setIsHandingBackPreviewTabs] = useState(false);
  useEffect(() => {
    setOptimisticallyHandedBackTabIds((current) => (current.size === 0 ? current : new Set()));
  }, [activeThreadKey, serverTakenOverPreviewKey]);
  const visibleTakenOverPreviewTabs = useMemo(
    () =>
      serverTakenOverPreviewTabs.filter((tab) => !optimisticallyHandedBackTabIds.has(tab.tabId)),
    [optimisticallyHandedBackTabIds, serverTakenOverPreviewTabs],
  );
  const handBackTakenOverPreviewTabs = useCallback(() => {
    if (
      !previewOwnerThreadRef ||
      visibleTakenOverPreviewTabs.length === 0 ||
      isHandingBackPreviewTabs
    ) {
      return;
    }
    const targets = [...visibleTakenOverPreviewTabs];
    setIsHandingBackPreviewTabs(true);
    setOptimisticallyHandedBackTabIds((current) => {
      const next = new Set(current);
      for (const tab of targets) next.add(tab.tabId);
      return next;
    });
    void Promise.all(
      targets.map((tab) =>
        reportPreviewActivity({
          environmentId: previewOwnerThreadRef.environmentId,
          input: {
            threadId: ThreadId.make(tab.threadId),
            tabId: tab.tabId,
            interacted: true,
            requestControl: "agent",
          },
        }),
      ),
    )
      .then((results) => {
        const failedIds = targets
          .filter((_, index) => results[index]?._tag === "Failure")
          .map((tab) => tab.tabId);
        if (failedIds.length > 0) {
          setOptimisticallyHandedBackTabIds((current) => {
            const next = new Set(current);
            for (const id of failedIds) next.delete(id);
            return next;
          });
        }
      })
      .finally(() => {
        setIsHandingBackPreviewTabs(false);
      });
  }, [
    isHandingBackPreviewTabs,
    previewOwnerThreadRef,
    reportPreviewActivity,
    visibleTakenOverPreviewTabs,
  ]);
  const focusTakenOverPreviewTab = useCallback(
    (tab: PreviewSessionSnapshot) => {
      if (!previewOwnerThreadRef) return;
      if (tab.simulator) {
        useRightPanelStore
          .getState()
          .openSimulator(previewOwnerThreadRef, { tabId: tab.tabId, simulator: tab.simulator });
      } else {
        useRightPanelStore.getState().openBrowser(previewOwnerThreadRef, tab.tabId);
      }
      setActivePreviewTab(previewOwnerThreadRef, tab.tabId);
    },
    [previewOwnerThreadRef],
  );
  // Flattened to a plain controller-per-tab map so the tab strip re-renders on
  // a controller change alone, not on every navigation or zoom the overlay
  // also carries.
  const pendingPreviewDownloadApprovals = useMemo(() => {
    const pending: DesktopPreviewOverlay["pendingDownloadApprovals"][number][] = [];
    for (const overlay of Object.values(activePreviewState.desktopByTabId)) {
      pending.push(...overlay.pendingDownloadApprovals);
    }
    return pending;
  }, [activePreviewState.desktopByTabId]);
  // A client with no desktop overlay (a phone) reads who drives each tab from
  // what the rendering desktop reported on it. Recomputed when that report
  // changes, not on every navigation that also replaces the tab's snapshot.
  const reportedPreviewControlKey = Object.values(activePreviewState.sessions)
    .map((session) => `${session.tabId}:${session.agentControl ?? "none"}`)
    .join(",");
  const previewControllerByTabId = useMemo(() => {
    const entries: Record<string, Pick<DesktopPreviewOverlay, "controller" | "agentActive">> = {};
    for (const session of Object.values(activePreviewState.sessions)) {
      if (session.agentControl === undefined || session.agentControl === "none") continue;
      entries[session.tabId] = previewControllerFromAgentControl(session.agentControl);
    }
    for (const [tabId, overlay] of Object.entries(activePreviewState.desktopByTabId)) {
      entries[tabId] = { controller: overlay.controller, agentActive: overlay.agentActive };
    }
    return entries;
  }, [activePreviewState.desktopByTabId, reportedPreviewControlKey]);
  const activePreviewMiniPlayer = usePreviewMiniPlayerStore((state) =>
    selectThreadPreviewMiniPlayer(state.byThreadKey, activeThreadRef),
  );
  const floatingPreviewTabIds = useMemo(() => {
    const tabIds = new Set<string>();
    if (activePreviewMiniPlayer) tabIds.add(activePreviewMiniPlayer.tabId);
    for (const [tabId, desktop] of Object.entries(activePreviewState.desktopByTabId)) {
      if (desktop.pictureInPicture) tabIds.add(tabId);
    }
    return tabIds;
  }, [activePreviewMiniPlayer, activePreviewState.desktopByTabId]);
  const panelTerminalIds = useMemo(
    () =>
      new Set(
        rightPanelSurfaces.flatMap((surface) =>
          surface.kind === "terminal" ? surface.terminalIds : [],
        ),
      ),
    [rightPanelSurfaces],
  );
  const previewPanelOpen =
    visibleRightPanelPreviewSurface !== null && isPreviewSupportedInRuntime();
  // When crossing from desktop inline panel into narrow sheet mode while the
  // panel is open, suppress mounting RightPanelSheet open on the transition
  // frame so Base UI never enters a 0->0 opacity close transition that strands
  // an invisible backdrop over the viewport.
  const [sheetEntryTransition, setSheetEntryTransition] = useState<{
    readonly prevSheetMode: boolean;
    readonly suppressOpen: boolean;
  }>(() => ({
    prevSheetMode: shouldUsePlanSidebarSheet,
    suppressOpen: false,
  }));
  let suppressSheetOpen = sheetEntryTransition.suppressOpen;
  if (sheetEntryTransition.prevSheetMode !== shouldUsePlanSidebarSheet) {
    const entering = !sheetEntryTransition.prevSheetMode && shouldUsePlanSidebarSheet;
    suppressSheetOpen = entering && rightPanelOpen;
    setSheetEntryTransition({
      prevSheetMode: shouldUsePlanSidebarSheet,
      suppressOpen: suppressSheetOpen,
    });
  } else if (sheetEntryTransition.suppressOpen && !rightPanelOpen) {
    suppressSheetOpen = false;
    setSheetEntryTransition({
      prevSheetMode: shouldUsePlanSidebarSheet,
      suppressOpen: false,
    });
  }
  useLayoutEffect(() => {
    if (suppressSheetOpen && rightPanelOpen && activeThreadRef) {
      useRightPanelStore.getState().close(activeThreadRef);
    }
  }, [activeThreadRef, rightPanelOpen, suppressSheetOpen]);
  const visibleRightPanelOpen =
    !embeddedSideChat && rightPanelOpen && !suppressSheetOpen && !terminalMainSurfaceActive;
  const canMaximizeRightPanel = visibleRightPanelOpen && !shouldUsePlanSidebarSheet;
  const rightPanelMaximized = canMaximizeRightPanel && rightPanelMaximizedSetting;
  const inlineRightPanelOwnsTitleBar = visibleRightPanelOpen && !shouldUsePlanSidebarSheet;
  const showWorkspaceHeader = !embeddedSideChat && !hideWorkspaceHeader;
  const focusedRightPanelThreadKeyRef = useRef<string | null>(null);

  // A side chat opened full-screen can open another, as its agent already can:
  // the server files the new one under the same main thread, and the fork
  // action opens it in that thread's panel.
  const sideChatAvailable =
    !embeddedSideChat && isServerThread && readEnvironmentSupportsSideChats(environmentId);

  const liveSideChatShellSequence =
    vibeLinksReady && activeEnvironmentShell.data?.status === "live" && sideChatShellSnapshot
      ? sideChatShellSnapshot.snapshotSequence
      : null;
  useEffect(() => {
    if (!activeThreadRef) return;
    useRightPanelStore
      .getState()
      .reconcileSideChatSurfaces(activeThreadRef, sideChatChildren, liveSideChatShellSequence);
  }, [activeThreadRef, liveSideChatShellSequence, sideChatChildren]);

  useLayoutEffect(() => {
    const focus = resolveRightPanelThreadFocus(
      focusedRightPanelThreadKeyRef.current,
      activeThreadKey,
    );
    focusedRightPanelThreadKeyRef.current = focus.focusedThreadKey;
    // Arriving at a chat whose panel is open with nothing in it folds the
    // panel away; one opened empty while here stays (see rightPanelStore).
    if (activeThreadRef && focus.shouldCloseEmptyPanel) {
      useRightPanelStore.getState().closeEmptyOnFocus(activeThreadRef);
    }
  }, [activeThreadKey, activeThreadRef]);

  useEffect(() => {
    const presentThreadIds = new Set(allSideChatChildren.map((thread) => thread.threadId));
    setClosingSideChatThreadIds((current) =>
      retainClosingSideChatThreadIds(current, presentThreadIds),
    );
  }, [allSideChatChildren]);

  const simulatorSessionsSeenRef = useRef<SimulatorSessionsSeen | null>(null);
  useEffect(() => {
    if (!activeThreadRef) return;
    reconcileHydratedBrowserSurfaces(activeThreadRef, {
      serverEpoch: activePreviewState.serverEpoch,
      sessions: activePreviewState.sessions,
    });
    if (activePreviewState.serverEpoch === null) return;
    // A device an agent just booted opens here on the server; show it.
    const { seen, appeared } = resolveNewSimulatorSessions(simulatorSessionsSeenRef.current, {
      threadKey: scopedThreadKey(activeThreadRef),
      serverEpoch: activePreviewState.serverEpoch,
      sessions: Object.values(activePreviewState.sessions),
    });
    simulatorSessionsSeenRef.current = seen;
    const newest = appeared.at(-1);
    if (newest !== undefined) {
      useRightPanelStore.getState().openSimulator(activeThreadRef, newest);
    }
  }, [activePreviewState.serverEpoch, activePreviewState.sessions, activeThreadRef]);

  useEffect(() => {
    if (!activeThreadRef || !activePreviewMiniPlayer) return;
    const miniTabStillExists = Boolean(activePreviewState.sessions[activePreviewMiniPlayer.tabId]);
    const sameTabOpenInPanel =
      previewPanelOpen &&
      ((activeRightPanelSurface?.kind === "preview" &&
        activeRightPanelSurface.resourceId === activePreviewMiniPlayer.tabId) ||
        (visibleSecondaryRightPanelSurface?.kind === "preview" &&
          visibleSecondaryRightPanelSurface.resourceId === activePreviewMiniPlayer.tabId));
    if (!miniTabStillExists || sameTabOpenInPanel) {
      usePreviewMiniPlayerStore.getState().close(activeThreadRef);
    }
  }, [
    activePreviewMiniPlayer,
    activePreviewState.sessions,
    activeRightPanelSurface,
    activeThreadRef,
    previewPanelOpen,
    visibleSecondaryRightPanelSurface,
  ]);

  const planSidebarOpen =
    activeRightPanelKind === "plan" || visibleSecondaryRightPanelSurface?.kind === "plan";

  const activeEnvironmentBootstrapComplete = activeEnvironmentShell.data?.snapshot._tag === "Some";

  return {
    startupResumePendingByThreadKey,
    closingSideChatThreadIds,
    setClosingSideChatThreadIds,
    promotingSideChatThreadId,
    setPromotingSideChatThreadId,
    activeEnvironmentShell,
    sideChatShellSnapshot,
    sideChatShellThreads,
    sideChatChildShells,
    allSideChatChildren,
    sideChatChildren,
    activeSideChatActivity,
    activeRightPanelKind,
    rightPanelSurfaces,
    rightPanelWidth,
    activeRightPanelSurface,
    secondaryRightPanelSurface,
    visibleSecondaryRightPanelSurface,
    diffOpen,
    rightPanelSplitDirection,
    rightPanelSplitRatio,
    visibleRightPanelPreviewSurface,
    visibleRightPanelTerminalSurface,
    activePreviewState,
    previewOwnerThreadRef,
    ownerPreviewState,
    serverTakenOverPreviewTabs,
    serverTakenOverPreviewKey,
    optimisticallyHandedBackTabIds,
    setOptimisticallyHandedBackTabIds,
    isHandingBackPreviewTabs,
    setIsHandingBackPreviewTabs,
    visibleTakenOverPreviewTabs,
    handBackTakenOverPreviewTabs,
    focusTakenOverPreviewTab,
    pendingPreviewDownloadApprovals,
    reportedPreviewControlKey,
    previewControllerByTabId,
    activePreviewMiniPlayer,
    floatingPreviewTabIds,
    panelTerminalIds,
    previewPanelOpen,
    rightPanelOpen,
    sheetEntryTransition,
    setSheetEntryTransition,
    suppressSheetOpen,
    visibleRightPanelOpen,
    canMaximizeRightPanel,
    rightPanelMaximized,
    inlineRightPanelOwnsTitleBar,
    showWorkspaceHeader,
    focusedRightPanelThreadKeyRef,
    sideChatAvailable,
    liveSideChatShellSequence,
    simulatorSessionsSeenRef,
    planSidebarOpen,
    activeEnvironmentBootstrapComplete,
  };
}
