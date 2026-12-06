import { useAtomValue } from "@effect/atom-react";
import {
  parseScopedThreadKey,
  scopedProjectKey,
  scopedThreadKey,
  scopeProjectRef,
} from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import React, { startTransition, useCallback, useRef, useState } from "react";

import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useLatestRef } from "~/hooks/useLatestRef";
import { useClientSettings } from "~/hooks/useSettings";
import type { useNewThreadHandler } from "../../../hooks/useHandleNewThread";
import type { RowPressActivationEvent } from "../../../hooks/useScrollResilientRowPress";
import type { useThreadActions } from "../../../hooks/useThreadActions";
import { useOpenPrLink } from "../../../lib/openPullRequestLink";
import { isMacPlatform } from "../../../lib/utils";
import { readLocalApi } from "../../../localApi";
import type { selectProjectGroupingSettings } from "../../../logicalProject";
import { deriveWorkingSideChatsByParent } from "../../../sideChat";
import type {
  SidebarProjectGroupMember,
  SidebarProjectSnapshot,
} from "../../../sidebarProjectGrouping";
import { useStartupResumeStore } from "../../../startupResumeStore";
import { readThreadShell, readThreadShells } from "../../../state/entities";
import { environmentServerConfigsAtom } from "../../../state/server";
import { threadEnvironment } from "../../../state/threads";
import { useAtomCommand } from "../../../state/use-atom-command";
import { exportThreadJson } from "../../../threadExportAction";
import { buildThreadRouteParams } from "../../../threadRoutes";
import { useThreadSelectionStore } from "../../../threadSelectionStore";
import type { SidebarThreadSummary } from "../../../types";
import { useUiStateStore } from "../../../uiStateStore";
import {
  archiveSelectedThreadEntries,
  buildMultiSelectThreadContextMenuItems,
  isTrailingDoubleClick,
  joinContextMenuGroups,
} from "../../Sidebar.logic";
import {
  buildSingleThreadReadMenuItems,
  collectCompletedCheckmarkTargets,
  resolveThreadReadVisitedAt,
} from "../../sidebarReadState";
import { useSidebar } from "../../ui/sidebar";
import { navigateAfterMobileSidebarClose } from "../../ui/sidebarState";
import { stackedThreadToast, toastManager } from "../../ui/toast";
import { useSidebarProjectManagementActions } from "./useSidebarProjectManagementActions";

export interface UseSidebarProjectActionsInput {
  readonly project: SidebarProjectSnapshot;
  readonly sidebarThreadByKey: ReadonlyMap<string, SidebarThreadSummary>;
  readonly memberProjectByScopedKey: ReadonlyMap<string, SidebarProjectGroupMember>;
  readonly memberThreadCountByPhysicalKey: ReadonlyMap<string, number>;
  readonly handleNewThread: ReturnType<typeof useNewThreadHandler>;
  readonly archiveThread: ReturnType<typeof useThreadActions>["archiveThread"];
  readonly forkThread: ReturnType<typeof useThreadActions>["forkThread"];
  readonly deleteThread: ReturnType<typeof useThreadActions>["deleteThread"];
  readonly suppressProjectClickForContextMenuRef: React.RefObject<boolean>;
  readonly projectGroupingSettings: ReturnType<typeof selectProjectGroupingSettings>;
  readonly appSettingsConfirmThreadDelete: boolean;
  readonly appSettingsConfirmThreadArchive: boolean;
}

export function useSidebarProjectActions(input: UseSidebarProjectActionsInput) {
  const {
    appSettingsConfirmThreadArchive,
    appSettingsConfirmThreadDelete,
    archiveThread,
    deleteThread,
    forkThread,
    handleNewThread,
    memberProjectByScopedKey,
    memberThreadCountByPhysicalKey,
    project,
    projectGroupingSettings,
    sidebarThreadByKey,
    suppressProjectClickForContextMenuRef,
  } = input;

  const serverConfigs = useAtomValue(environmentServerConfigsAtom);
  const updateThreadMetadata = useAtomCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const router = useRouter();
  const { isMobile, setOpenMobile } = useSidebar();
  const markThreadVisited = useUiStateStore((state) => state.markThreadVisited);
  const markThreadsVisited = useUiStateStore((state) => state.markThreadsVisited);
  const markThreadUnread = useUiStateStore((state) => state.markThreadUnread);
  const agentStackEnabled = useClientSettings((settings) => settings.agentStackEnabled);

  const collectAllCompletedCheckmarkTargets = useCallback(() => {
    const allThreads = readThreadShells();
    const startupResumePendingByThreadKey =
      useStartupResumeStore.getState().pendingStartedAtByThreadKey;
    return collectCompletedCheckmarkTargets({
      threads: allThreads,
      threadLastVisitedAtById: useUiStateStore.getState().threadLastVisitedAtById,
      workingSideChatsByParent: deriveWorkingSideChatsByParent(
        allThreads,
        startupResumePendingByThreadKey,
      ),
      startupResumePendingByThreadKey,
      sidebarV2Enabled: false,
      includeAgents: agentStackEnabled,
    });
  }, [agentStackEnabled]);

  const toggleThreadSelection = useThreadSelectionStore((state) => state.toggleThread);
  const rangeSelectTo = useThreadSelectionStore((state) => state.rangeSelectTo);
  const clearSelection = useThreadSelectionStore((state) => state.clearSelection);
  const removeFromSelection = useThreadSelectionStore((state) => state.removeFromSelection);
  const setSelectionAnchor = useThreadSelectionStore((state) => state.setAnchor);

  const { copyToClipboard: copyThreadIdToClipboard } = useCopyToClipboard<{
    threadId: ThreadId;
  }>({
    onCopy: (ctx) => {
      toastManager.add({
        type: "success",
        title: "Thread ID copied",
        description: ctx.threadId,
      });
    },
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Failed to copy thread ID",
          description: error instanceof Error ? error.message : "An error occurred.",
        }),
      );
    },
  });
  const { copyToClipboard: copyPathToClipboard } = useCopyToClipboard<{
    path: string;
  }>({
    onCopy: (ctx) => {
      toastManager.add({
        type: "success",
        title: "Path copied",
        description: ctx.path,
      });
    },
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Failed to copy path",
          description: error instanceof Error ? error.message : "An error occurred.",
        }),
      );
    },
  });
  const openPrLink = useOpenPrLink();

  // Keep a ref so callbacks can read the latest map without appearing in
  // dependency arrays (avoids invalidating every thread-row memo on each
  // thread-list change).
  const sidebarThreadByKeyRef = useLatestRef(sidebarThreadByKey);

  const [renamingThreadKey, setRenamingThreadKey] = useState<string | null>(null);
  const [renamingTitle, setRenamingTitle] = useState("");
  const [confirmingArchiveThreadKey, setConfirmingArchiveThreadKey] = useState<string | null>(null);
  const renamingCommittedRef = useRef(false);
  const renamingInputRef = useRef<HTMLInputElement | null>(null);
  const confirmArchiveButtonRefs = useRef(new Map<string, HTMLButtonElement>());

  const {
    projectRenameTarget,
    projectRenameTitle,
    setProjectRenameTitle,
    closeProjectRenameDialog,
    submitProjectRename,
    projectGroupingTarget,
    projectGroupingSelection,
    setProjectGroupingSelection,
    closeProjectGroupingDialog,
    saveProjectGroupingPreference,
    handleProjectButtonContextMenu,
    handleCreateThreadClick,
  } = useSidebarProjectManagementActions({
    project,
    memberThreadCountByPhysicalKey,
    sidebarThreadByKeyRef,
    handleNewThread,
    suppressProjectClickForContextMenuRef,
    projectGroupingSettings,
    copyPathToClipboard,
    router,
    isMobile,
    setOpenMobile,
  });

  const navigateToThread = useCallback(
    (threadRef: ScopedThreadRef) => {
      if (useThreadSelectionStore.getState().selectedThreadKeys.size > 0) {
        clearSelection();
      }
      setSelectionAnchor(scopedThreadKey(threadRef));
      navigateAfterMobileSidebarClose({
        isMobile,
        closeMobileSidebar: () => setOpenMobile(false),
        startTransition,
        navigate: () => {
          void router.navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(threadRef),
          });
        },
      });
    },
    [clearSelection, isMobile, router, setOpenMobile, setSelectionAnchor],
  );

  const handleThreadClick = useCallback(
    (
      event: RowPressActivationEvent,
      threadRef: ScopedThreadRef,
      orderedProjectThreadKeys: readonly string[],
    ) => {
      const isMac = isMacPlatform(navigator.platform);
      const isModClick = isMac ? event.metaKey : event.ctrlKey;
      const isShiftClick = event.shiftKey;
      const threadKey = scopedThreadKey(threadRef);
      const currentSelectionCount = useThreadSelectionStore.getState().selectedThreadKeys.size;

      if (isModClick) {
        event.preventDefault();
        toggleThreadSelection(threadKey);
        return;
      }

      if (isShiftClick) {
        event.preventDefault();
        rangeSelectTo(threadKey, orderedProjectThreadKeys);
        return;
      }

      // Ignore the trailing click of a plain double-click so it doesn't navigate
      // while a double-click is starting an inline rename. Placed after the
      // modifier branches so cmd/shift selection still processes every click.
      if (isTrailingDoubleClick(event.detail)) {
        return;
      }

      if (currentSelectionCount > 0) {
        clearSelection();
      }
      setSelectionAnchor(threadKey);
      navigateAfterMobileSidebarClose({
        isMobile,
        closeMobileSidebar: () => setOpenMobile(false),
        startTransition,
        navigate: () => {
          void router.navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(threadRef),
          });
        },
      });
    },
    [
      clearSelection,
      isMobile,
      rangeSelectTo,
      router,
      setOpenMobile,
      setSelectionAnchor,
      toggleThreadSelection,
    ],
  );

  const handleMultiSelectContextMenu = useCallback(
    async (position: { x: number; y: number }) => {
      const api = readLocalApi();
      if (!api) return;
      const threadKeys = [...useThreadSelectionStore.getState().selectedThreadKeys];
      if (threadKeys.length === 0) return;
      const count = threadKeys.length;
      const selectedThreadEntries = threadKeys.flatMap((threadKey) => {
        const threadRef = parseScopedThreadKey(threadKey);
        const thread = threadRef ? readThreadShell(threadRef) : null;
        return threadRef && thread ? [{ threadKey, threadRef, thread }] : [];
      });
      const hasRunningThread = selectedThreadEntries.some(
        ({ thread }) => thread.session?.status === "running" && thread.session.activeTurnId != null,
      );

      const allCompletedTargets = collectAllCompletedCheckmarkTargets();
      const selectedKeySet = new Set(threadKeys);
      const selectedCompletedEntries = allCompletedTargets.filter((entry) =>
        selectedKeySet.has(entry.threadId),
      );

      const clicked = await api.contextMenu.show(
        buildMultiSelectThreadContextMenuItems({
          count,
          hasRunningThread,
          unreadCompletedCount: selectedCompletedEntries.length,
          hasAnyCompleted: allCompletedTargets.length > 0,
        }),
        position,
      );

      if (clicked === "mark-read") {
        markThreadsVisited(selectedCompletedEntries);
        clearSelection();
        return;
      }

      if (clicked === "mark-all-read") {
        markThreadsVisited(allCompletedTargets);
        clearSelection();
        return;
      }

      if (clicked === "mark-unread") {
        for (const { threadKey, thread } of selectedThreadEntries) {
          markThreadUnread(threadKey, thread.latestTurn?.completedAt);
        }
        clearSelection();
        return;
      }

      if (clicked === "archive") {
        if (appSettingsConfirmThreadArchive) {
          const confirmed = await api.dialogs.confirm(
            `Archive ${count} thread${count === 1 ? "" : "s"}?`,
          );
          if (!confirmed) return;
        }

        const archiveOutcome = await archiveSelectedThreadEntries({
          entries: selectedThreadEntries,
          archive: ({ threadRef }, onArchived) => archiveThread(threadRef, { onArchived }),
        });
        for (const failure of archiveOutcome.followupFailures) {
          if (isAtomCommandInterrupted(failure)) continue;
          const error = squashAtomCommandFailure(failure);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Thread archived, but navigation failed",
              description: error instanceof Error ? error.message : "An error occurred.",
            }),
          );
        }
        if (archiveOutcome.mutationFailure) {
          removeFromSelection(archiveOutcome.archivedThreadKeys);
          if (!isAtomCommandInterrupted(archiveOutcome.mutationFailure)) {
            const error = squashAtomCommandFailure(archiveOutcome.mutationFailure);
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title: "Failed to archive threads",
                description: error instanceof Error ? error.message : "An error occurred.",
              }),
            );
          }
          return;
        }
        removeFromSelection(threadKeys);
        return;
      }

      if (clicked !== "delete") return;

      if (appSettingsConfirmThreadDelete) {
        const confirmed = await api.dialogs.confirm(
          [
            `Delete ${count} thread${count === 1 ? "" : "s"}?`,
            "This permanently clears conversation history for these threads.",
          ].join("\n"),
        );
        if (!confirmed) return;
      }

      const deletedThreadKeys = new Set(threadKeys);
      for (const { threadRef } of selectedThreadEntries) {
        const result = await deleteThread(threadRef, {
          deletedThreadKeys,
        });
        if (result._tag === "Failure") {
          if (!isAtomCommandInterrupted(result)) {
            const error = squashAtomCommandFailure(result);
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title: "Failed to delete threads",
                description: error instanceof Error ? error.message : "An error occurred.",
              }),
            );
          }
          return;
        }
      }
      removeFromSelection(threadKeys);
    },
    [
      appSettingsConfirmThreadArchive,
      appSettingsConfirmThreadDelete,
      archiveThread,
      clearSelection,
      collectAllCompletedCheckmarkTargets,
      deleteThread,
      markThreadsVisited,
      markThreadUnread,
      removeFromSelection,
    ],
  );

  const attemptArchiveThread = useCallback(
    async (threadRef: ScopedThreadRef) => {
      const result = await archiveThread(threadRef);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Failed to archive thread",
            description: error instanceof Error ? error.message : "An error occurred.",
          }),
        );
      }
    },
    [archiveThread],
  );

  const cancelRename = useCallback(() => {
    setRenamingThreadKey(null);
    renamingInputRef.current = null;
  }, []);

  const startThreadRename = useCallback((threadKey: string, title: string) => {
    setRenamingThreadKey(threadKey);
    setRenamingTitle(title);
    renamingCommittedRef.current = false;
  }, []);

  const commitRename = useCallback(
    async (threadRef: ScopedThreadRef, newTitle: string, originalTitle: string) => {
      const threadKey = scopedThreadKey(threadRef);
      const finishRename = () => {
        setRenamingThreadKey((current) => {
          if (current !== threadKey) return current;
          renamingInputRef.current = null;
          return null;
        });
      };

      const trimmed = newTitle.trim();
      if (trimmed.length === 0) {
        toastManager.add({
          type: "warning",
          title: "Thread title cannot be empty",
        });
        finishRename();
        return;
      }
      if (trimmed === originalTitle) {
        finishRename();
        return;
      }
      const result = await updateThreadMetadata({
        environmentId: threadRef.environmentId,
        input: {
          threadId: threadRef.threadId,
          title: trimmed,
        },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Failed to rename thread",
            description: error instanceof Error ? error.message : "An error occurred.",
          }),
        );
      }
      finishRename();
    },
    [updateThreadMetadata],
  );

  const handleThreadContextMenu = useCallback(
    async (
      threadRef: ScopedThreadRef,
      position: { x: number; y: number },
      hasCompletedCheckmark: boolean,
    ) => {
      const api = readLocalApi();
      if (!api) return;
      const threadKey = scopedThreadKey(threadRef);
      const thread = sidebarThreadByKeyRef.current.get(threadKey) ?? null;
      if (!thread) return;
      const threadProject = memberProjectByScopedKey.get(
        scopedProjectKey(scopeProjectRef(thread.environmentId, thread.projectId)),
      );
      const threadWorkspacePath =
        thread.worktreePath ?? threadProject?.workspaceRoot ?? project.workspaceRoot ?? null;
      const supportsSideChats =
        serverConfigs.get(thread.environmentId)?.environment.capabilities.threadSideChats === true;
      const allCompletedTargets = collectAllCompletedCheckmarkTargets();
      const readMenuItems = buildSingleThreadReadMenuItems({
        isTargetCompleted: hasCompletedCheckmark,
        hasAnyCompleted: hasCompletedCheckmark || allCompletedTargets.length > 0,
        includeMarkUnread: true,
      });
      const clicked = await api.contextMenu.show(
        joinContextMenuGroups([
          readMenuItems,
          [
            { id: "rename", label: "Rename thread" },
            ...(supportsSideChats ? [{ id: "side-chat", label: "Open side chat" }] : []),
            { id: "fork", label: "Fork conversation" },
            ...(thread.branch
              ? [{ id: "new-thread-on-branch", label: `New thread on ${thread.branch}` }]
              : []),
          ],
          [
            { id: "copy-path", label: "Copy path" },
            { id: "copy-thread-id", label: "Copy thread ID" },
            { id: "export-json", label: "Export conversation as JSON" },
          ],
          [{ id: "delete", label: "Delete", destructive: true, icon: "trash" }],
        ]),
        position,
      );

      if (clicked === "new-thread-on-branch") {
        // Explicit branch carry-over: reuse the thread's worktree when it
        // has one, otherwise its branch on the local checkout.
        const result = await settlePromise(() =>
          handleNewThread(scopeProjectRef(thread.environmentId, thread.projectId), {
            branch: thread.branch,
            worktreePath: thread.worktreePath,
            envMode: thread.worktreePath ? "worktree" : "local",
            startFromOrigin: false,
          }),
        );
        if (result._tag === "Failure") {
          const error = squashAtomCommandFailure(result);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Could not create thread",
              description: error instanceof Error ? error.message : "An error occurred.",
            }),
          );
        }
        return;
      }

      if (clicked === "rename") {
        startThreadRename(threadKey, thread.title);
        return;
      }

      if (clicked === "fork") {
        const result = await forkThread(threadRef);
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Failed to fork conversation",
              description: error instanceof Error ? error.message : "An error occurred.",
            }),
          );
        }
        return;
      }

      if (clicked === "side-chat") {
        const result = await forkThread(threadRef, { asSideChat: true });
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
        return;
      }

      if (clicked === "mark-read") {
        markThreadVisited(threadKey, resolveThreadReadVisitedAt(thread));
        return;
      }
      if (clicked === "mark-all-read") {
        const entries =
          hasCompletedCheckmark &&
          !allCompletedTargets.some((entry) => entry.threadId === threadKey)
            ? [
                ...allCompletedTargets,
                { threadId: threadKey, visitedAt: resolveThreadReadVisitedAt(thread) },
              ]
            : allCompletedTargets;
        markThreadsVisited(entries);
        return;
      }
      if (clicked === "mark-unread") {
        markThreadUnread(threadKey, thread.latestTurn?.completedAt);
        return;
      }
      if (clicked === "copy-path") {
        if (!threadWorkspacePath) {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Path unavailable",
              description: "This thread does not have a workspace path to copy.",
            }),
          );
          return;
        }
        copyPathToClipboard(threadWorkspacePath, { path: threadWorkspacePath });
        return;
      }
      if (clicked === "copy-thread-id") {
        copyThreadIdToClipboard(thread.id, { threadId: thread.id });
        return;
      }
      if (clicked === "export-json") {
        try {
          await exportThreadJson(threadRef);
        } catch (error) {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Could not export conversation",
              description: error instanceof Error ? error.message : "An error occurred.",
            }),
          );
        }
        return;
      }
      if (clicked !== "delete") return;
      if (appSettingsConfirmThreadDelete) {
        const confirmed = await api.dialogs.confirm(
          [
            `Delete thread "${thread.title}"?`,
            "This permanently clears conversation history for this thread.",
          ].join("\n"),
        );
        if (!confirmed) {
          return;
        }
      }
      const result = await deleteThread(threadRef);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Failed to delete thread",
            description: error instanceof Error ? error.message : "An error occurred.",
          }),
        );
      }
    },
    [
      appSettingsConfirmThreadDelete,
      collectAllCompletedCheckmarkTargets,
      copyPathToClipboard,
      copyThreadIdToClipboard,
      deleteThread,
      forkThread,
      handleNewThread,
      markThreadsVisited,
      markThreadUnread,
      markThreadVisited,
      memberProjectByScopedKey,
      project.workspaceRoot,
      serverConfigs,
      sidebarThreadByKeyRef,
      startThreadRename,
    ],
  );

  return {
    clearSelection,
    openPrLink,
    renamingThreadKey,
    renamingTitle,
    setRenamingTitle,
    renamingInputRef,
    renamingCommittedRef,
    confirmingArchiveThreadKey,
    setConfirmingArchiveThreadKey,
    confirmArchiveButtonRefs,
    projectRenameTarget,
    projectRenameTitle,
    setProjectRenameTitle,
    closeProjectRenameDialog,
    submitProjectRename,
    projectGroupingTarget,
    projectGroupingSelection,
    setProjectGroupingSelection,
    closeProjectGroupingDialog,
    saveProjectGroupingPreference,
    handleProjectButtonContextMenu,
    handleCreateThreadClick,
    navigateToThread,
    handleThreadClick,
    handleMultiSelectContextMenu,
    handleThreadContextMenu,
    attemptArchiveThread,
    startThreadRename,
    commitRename,
    cancelRename,
  };
}
