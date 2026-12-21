import { isVibeItemChat } from "../../vibeItemChats";
import { ThreadId } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { isAgentsProjectId } from "@t3tools/shared/vmAgents";
import { useCallback } from "react";

import { writeTextToClipboard } from "../../hooks/useCopyToClipboard";
import { setActivePreviewTab } from "../../previewStateStore";
import {
  selectActiveRightPanelSurface,
  selectThreadRightPanelState,
  type RightPanelSurface,
  useRightPanelStore,
} from "../../rightPanelStore";
import { SIDE_CHAT_PROMOTION_CONFIRMATION } from "../../sideChat";
import { buildThreadRouteParams } from "../../threadRoutes";
import { forEachWithConcurrency } from "../chat/chatViewHelpers";
import { closePreviewSession } from "../preview/closePreviewSession";
import { describeRightPanelCloseConfirmation } from "../rightPanelCloseConfirmation";
import { confirmInApp } from "../ui/appConfirm";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { SIDE_CHAT_ARCHIVE_CONCURRENCY, type SideChatSurface } from "./chatViewTypes";
import type { ChatViewThreadState } from "./useChatViewThreadState";

export interface UseChatViewRightPanelSurfaceManagementOptions {
  readonly dismissPlanSidebarForCurrentTurn: () => void;
  readonly syncArtifactRoute: (surface: RightPanelSurface | null) => void;
}

/**
 * Handles right-panel tab closing, confirmation, surface cleanup, side-chat
 * batch archiving & promotion, tab reordering/renaming, and clipboard helpers.
 */
export function useChatViewRightPanelSurfaceManagement(
  threadState: ChatViewThreadState,
  options: UseChatViewRightPanelSurfaceManagementOptions,
) {
  const { dismissPlanSidebarForCurrentTurn, syncArtifactRoute } = options;
  const {
    closeTerminalMutation,
    updateThreadMetadata,
    setThreadPinnedAction,
    promoteSideChatAction,
    archiveThreadAction,
    closePreview,
    navigate,
    storeCloseTerminal,
    activeThreadRef,
    sideChatChildShells,
    setClosingSideChatThreadIds,
    promotingSideChatThreadId,
    setPromotingSideChatThreadId,
    rightPanelSurfaces,
    activePreviewState,
    activeProject,
  } = threadState;

  /**
   * Archives side chats the person already agreed to close, all at once.
   *
   * Closing used to queue one "Archive side chat?" dialog per tab, so "Close
   * all" over twenty side chats was twenty clicks and twenty toasts. The close
   * confirmation now covers them; here they archive a few at a time, the tabs
   * go as each one succeeds, and one toast sums up the result.
   */
  const archiveSideChatSurfaces = useCallback(
    (targets: readonly SideChatSurface[]) => {
      if (!activeThreadRef) return;
      // Shared Vibe histories belong to every associated item. Closing a tab
      // must never archive the underlying workflow.
      const surfaces = targets.filter((surface) => !isVibeItemChat(surface.resourceId));
      for (const surface of targets)
        if (isVibeItemChat(surface.resourceId))
          useRightPanelStore.getState().closeSurface(activeThreadRef, surface.id);
      if (!surfaces.length) return;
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
    [activeThreadRef, archiveThreadAction, setClosingSideChatThreadIds],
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
    [
      activeProject,
      activeThreadRef,
      navigate,
      promoteSideChatAction,
      promotingSideChatThreadId,
      setPromotingSideChatThreadId,
    ],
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
      const confirmation = describeRightPanelCloseConfirmation(
        surfaces.filter(
          (surface) => surface.kind !== "side-chat" || !isVibeItemChat(surface.resourceId),
        ),
      );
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
        rightPanelSurfaces.filter((entry) => entry.id !== surface.id),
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
      rightPanelSurfaces,
      syncArtifactRoute,
      syncActivePreviewSurface,
    ],
  );

  const closeRightPanelSurfacesToRight = useCallback(
    async (surface: RightPanelSurface) => {
      if (!activeThreadRef) return;
      const surfaceIndex = rightPanelSurfaces.findIndex((entry) => entry.id === surface.id);
      if (surfaceIndex < 0) return;
      const surfaces = await confirmUserClose(rightPanelSurfaces.slice(surfaceIndex + 1));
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
      rightPanelSurfaces,
      syncArtifactRoute,
      syncActivePreviewSurface,
    ],
  );

  const closeAllRightPanelSurfaces = useCallback(async () => {
    if (!activeThreadRef) return;
    const surfaces = await confirmUserClose(rightPanelSurfaces);
    if (surfaces === null) return;
    cleanupRightPanelSurfaces(surfaces);
    syncActiveArtifactRoute();
  }, [
    activeThreadRef,
    cleanupRightPanelSurfaces,
    confirmUserClose,
    rightPanelSurfaces,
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
    void writeTextToClipboard(relativePath, "path").then(
      (didCopy) => {
        if (!didCopy) return;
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

  const copySideChatId = useCallback((sideChatThreadId: string) => {
    void writeTextToClipboard(sideChatThreadId, "chat ID").then(
      (didCopy) => {
        if (!didCopy) return;
        toastManager.add({
          type: "success",
          title: "Chat ID copied",
          description: sideChatThreadId,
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

  const togglePinSideChatSurface = useCallback(
    async (surface: Extract<RightPanelSurface, { kind: "side-chat" }>) => {
      if (!activeThreadRef || isVibeItemChat(surface.resourceId)) return;
      const sideChatShell = sideChatChildShells.find((entry) => entry.id === surface.resourceId);
      const nextPinned = sideChatShell?.pinnedAt == null;
      const sideChatThreadRef = scopeThreadRef(
        activeThreadRef.environmentId,
        ThreadId.make(surface.resourceId),
      );
      const result = await setThreadPinnedAction(sideChatThreadRef, nextPinned);
      if (result._tag === "Failure") {
        if (!isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: nextPinned ? "Failed to pin side chat" : "Failed to unpin side chat",
              description: error instanceof Error ? error.message : "An error occurred.",
            }),
          );
        }
        return;
      }
      toastManager.add({
        type: "success",
        title: nextPinned ? "Side chat pinned" : "Side chat unpinned",
        description: nextPinned
          ? "Pinned side chats stay visible across scheduled runs."
          : undefined,
      });
    },
    [activeThreadRef, setThreadPinnedAction, sideChatChildShells],
  );

  return {
    archiveSideChatSurfaces,
    togglePinSideChatSurface,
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
  };
}
