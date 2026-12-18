import { canSnooze } from "@t3tools/client-runtime/state/thread-settled";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { startTransition, useCallback, useRef, useState } from "react";
import { useRouter } from "@tanstack/react-router";

import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { useLatestRef } from "~/hooks/useLatestRef";
import { isMacPlatform } from "~/lib/utils";
import type { useHandleNewThread } from "../../../hooks/useHandleNewThread";
import type { RowPressActivationEvent } from "../../../hooks/useScrollResilientRowPress";
import { useThreadActions } from "../../../hooks/useThreadActions";
import { readLocalApi } from "../../../localApi";
import type { WorkingSideChatActivity } from "../../../sideChat";
import type { SidebarEnvironmentServerMeta } from "../../../state/server";
import { threadEnvironment } from "../../../state/threads";
import { useAtomCommand } from "../../../state/use-atom-command";
import { exportThreadJson } from "../../../threadExportAction";
import { buildThreadRouteParams } from "../../../threadRoutes";
import { useThreadSelectionStore } from "../../../threadSelectionStore";
import { useUiStateStore } from "../../../uiStateStore";
import {
  buildSettleThreadsConfirmationMessage,
  isTrailingDoubleClick,
  joinContextMenuGroups,
} from "../../Sidebar.logic";
import {
  resolveSnoozePresets,
  snoozeWakeDescription,
  type SnoozePreset,
} from "../../Sidebar.snooze";
import {
  buildSingleThreadReadMenuItems,
  collectCompletedCheckmarkTargets,
  resolveThreadReadVisitedAt,
} from "../../sidebarReadState";
import { navigateAfterMobileSidebarClose } from "../../ui/sidebarState";
import { stackedThreadToast, toastManager } from "../../ui/toast";

export interface UseSidebarV2ThreadActionsInput {
  readonly allThreads: readonly EnvironmentThreadShell[];
  readonly orderedThreadKeys: readonly string[];
  readonly threadByKey: ReadonlyMap<string, EnvironmentThreadShell>;
  readonly settledThreads: readonly EnvironmentThreadShell[];
  readonly settledThreadKeys: ReadonlySet<string>;
  readonly snoozedThreadKeys: ReadonlySet<string>;
  readonly rawFinishedKeys: ReadonlySet<string>;
  readonly setHeldFinishedThreadKey: (threadKey: string | null) => void;
  readonly routeThreadKey: string | null;
  readonly workingSideChatsByParent: ReadonlyMap<string, WorkingSideChatActivity>;
  readonly startupResumePendingByThreadKey: Readonly<Record<string, string>>;
  readonly serverConfigs: ReadonlyMap<EnvironmentId, SidebarEnvironmentServerMeta>;
  readonly agentStackEnabled: boolean;
  readonly autoSettleAfterDays: number | null;
  readonly confirmThreadDelete: boolean;
  readonly handleNewThread: ReturnType<typeof useHandleNewThread>["handleNewThread"];
  readonly isMobile: boolean;
  readonly setOpenMobile: (open: boolean) => void;
}

export function useSidebarV2ThreadActions(input: UseSidebarV2ThreadActionsInput) {
  const {
    agentStackEnabled,
    allThreads,
    autoSettleAfterDays,
    confirmThreadDelete,
    handleNewThread,
    isMobile,
    orderedThreadKeys,
    rawFinishedKeys,
    routeThreadKey,
    serverConfigs,
    setHeldFinishedThreadKey,
    setOpenMobile,
    settledThreadKeys,
    settledThreads,
    snoozedThreadKeys,
    startupResumePendingByThreadKey,
    threadByKey,
    workingSideChatsByParent,
  } = input;

  const router = useRouter();
  const {
    settleThread,
    unsettleThread,
    snoozeThread,
    unsnoozeThread,
    forkThread,
    deleteThread,
    archiveThread,
  } = useThreadActions();
  const updateThreadMetadata = useAtomCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });

  const clearSelection = useThreadSelectionStore((s) => s.clearSelection);
  const setSelectionAnchor = useThreadSelectionStore((s) => s.setAnchor);
  const toggleThreadSelection = useThreadSelectionStore((s) => s.toggleThread);
  const rangeSelectTo = useThreadSelectionStore((s) => s.rangeSelectTo);
  const removeFromSelection = useThreadSelectionStore((s) => s.removeFromSelection);
  const markThreadVisited = useUiStateStore((s) => s.markThreadVisited);
  const markThreadsVisited = useUiStateStore((s) => s.markThreadsVisited);
  const markThreadUnread = useUiStateStore((s) => s.markThreadUnread);

  // Post-settle navigation validates against the CURRENT route, not the one
  // captured when the settle started: if the user navigated elsewhere while
  // the command was in flight, completing it must not yank them away.
  const routeThreadKeyRef = useLatestRef(routeThreadKey);
  // Rows call back into the click handler without carrying the ordered list as
  // a prop — a fresh array identity per shell update would defeat every row's
  // memoization. The ref keeps shift-range-select working against the list as
  // rendered at click time.
  const orderedThreadKeysRef = useLatestRef(orderedThreadKeys);
  // Handlers read these through refs: depending on per-update Map/Set
  // identities would give every row a fresh callback prop on each shell
  // event and defeat row memoization during streaming.
  const threadByKeyRef = useLatestRef(threadByKey);
  // handleNewThread is inherently unstable (depends on the projects list);
  // a ref keeps it out of attemptSettle's dependency array.
  const handleNewThreadRef = useLatestRef(handleNewThread);
  const settledThreadKeysRef = useLatestRef(settledThreadKeys);
  const snoozedThreadKeysRef = useLatestRef(snoozedThreadKeys);
  const rawFinishedKeysRef = useLatestRef(rawFinishedKeys);
  const allThreadsRef = useLatestRef(allThreads);
  const workingSideChatsByParentRef = useLatestRef(workingSideChatsByParent);
  const startupResumePendingByThreadKeyRef = useLatestRef(startupResumePendingByThreadKey);
  const serverConfigsRef = useLatestRef(serverConfigs);
  const agentStackEnabledRef = useLatestRef(agentStackEnabled);
  const autoSettleAfterDaysRef = useLatestRef(autoSettleAfterDays);

  const collectAllCompletedCheckmarkTargets = useCallback(() => {
    const hiddenSidebarV2Keys = new Set<string>([
      ...settledThreadKeysRef.current,
      ...snoozedThreadKeysRef.current,
    ]);
    return collectCompletedCheckmarkTargets({
      threads: allThreadsRef.current,
      threadLastVisitedAtById: useUiStateStore.getState().threadLastVisitedAtById,
      workingSideChatsByParent: workingSideChatsByParentRef.current,
      startupResumePendingByThreadKey: startupResumePendingByThreadKeyRef.current,
      sidebarV2Enabled: true,
      includeAgents: agentStackEnabledRef.current,
      serverConfigs: serverConfigsRef.current,
      autoSettleAfterDays: autoSettleAfterDaysRef.current,
      hiddenSidebarV2Keys,
    });
  }, []);

  // Settled threads are live shells, so opening one is plain navigation:
  // history stays readable without un-settling, and sending a message or
  // starting a session un-settles server-side.
  const navigateToThread = useCallback(
    (threadRef: ScopedThreadRef) => {
      const targetThreadKey = scopedThreadKey(threadRef);
      if (rawFinishedKeysRef.current.has(targetThreadKey)) {
        setHeldFinishedThreadKey(targetThreadKey);
      }
      if (useThreadSelectionStore.getState().selectedThreadKeys.size > 0) {
        clearSelection();
      }
      setSelectionAnchor(targetThreadKey);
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
    [clearSelection, isMobile, router, setHeldFinishedThreadKey, setOpenMobile, setSelectionAnchor],
  );

  const [renamingThreadKey, setRenamingThreadKey] = useState<string | null>(null);
  const [renamingTitle, setRenamingTitle] = useState("");
  const startThreadRename = useCallback((threadRef: ScopedThreadRef, title: string) => {
    setRenamingThreadKey(scopedThreadKey(threadRef));
    setRenamingTitle(title);
  }, []);
  const cancelThreadRename = useCallback(() => setRenamingThreadKey(null), []);
  const commitThreadRename = useCallback(
    (threadRef: ScopedThreadRef, title: string, originalTitle: string) => {
      void (async () => {
        const trimmed = title.trim();
        setRenamingThreadKey(null);
        if (trimmed.length === 0) {
          toastManager.add({ type: "warning", title: "Thread title cannot be empty" });
          return;
        }
        if (trimmed === originalTitle) return;
        const result = await updateThreadMetadata({
          environmentId: threadRef.environmentId,
          input: { threadId: threadRef.threadId, title: trimmed },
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
      })();
    },
    [updateThreadMetadata],
  );

  const handleThreadClick = useCallback(
    (event: RowPressActivationEvent, threadRef: ScopedThreadRef) => {
      const isMac = isMacPlatform(navigator.platform);
      const isModClick = isMac ? event.metaKey : event.ctrlKey;
      const threadKey = scopedThreadKey(threadRef);
      if (isModClick) {
        event.preventDefault();
        toggleThreadSelection(threadKey);
        return;
      }
      if (event.shiftKey) {
        event.preventDefault();
        rangeSelectTo(threadKey, orderedThreadKeysRef.current);
        return;
      }
      if (isTrailingDoubleClick(event.detail)) {
        return;
      }
      navigateToThread(threadRef);
    },
    [navigateToThread, rangeSelectTo, toggleThreadSelection],
  );

  // A settle per thread at a time: double clicks and repeated menu picks
  // must not dispatch a second settle that fails and toasts a false error.
  const settlingThreadKeysRef = useRef(new Set<string>());
  const settleConfirmationThreadKeysRef = useRef(new Set<string>());
  const confirmSettleThreadRefs = useCallback(async (threadRefs: readonly ScopedThreadRef[]) => {
    const api = readLocalApi();
    if (!api || threadRefs.length === 0) return false;
    const threadKeys = threadRefs.map(scopedThreadKey);
    if (threadKeys.some((threadKey) => settleConfirmationThreadKeysRef.current.has(threadKey))) {
      return false;
    }
    for (const threadKey of threadKeys) {
      settleConfirmationThreadKeysRef.current.add(threadKey);
    }
    try {
      const titles = threadRefs.flatMap((threadRef) => {
        const thread = threadByKeyRef.current.get(scopedThreadKey(threadRef));
        return thread ? [thread.title] : [];
      });
      if (titles.length === 0) return false;
      const confirmed = await settlePromise(() =>
        api.dialogs.confirm(buildSettleThreadsConfirmationMessage(titles)),
      );
      return confirmed._tag === "Success" && confirmed.value;
    } finally {
      for (const threadKey of threadKeys) {
        settleConfirmationThreadKeysRef.current.delete(threadKey);
      }
    }
  }, []);
  // Parking the thread you're looking at (settle or snooze) moves you
  // forward: the next remaining card (never a settled or snoozed row, never
  // one leaving in the same batch), or a fresh draft in this project when it
  // was the last active one. Callers snapshot the plan BEFORE the command
  // mutates the partition; background parks never navigate (null plan).
  const planForwardNavigation = useCallback(
    (threadKey: string, coParkingKeys?: ReadonlySet<string>): (() => void) | null => {
      if (routeThreadKeyRef.current !== threadKey) return null;
      const shell = threadByKeyRef.current.get(threadKey);
      const orderedKeys = orderedThreadKeysRef.current;
      const settledKeys = settledThreadKeysRef.current;
      const snoozedKeys = snoozedThreadKeysRef.current;
      const currentIndex = orderedKeys.indexOf(threadKey);
      const nextCardKey =
        currentIndex === -1
          ? null
          : ([...orderedKeys.slice(currentIndex + 1), ...orderedKeys.slice(0, currentIndex)].find(
              (key) => !settledKeys.has(key) && !snoozedKeys.has(key) && !coParkingKeys?.has(key),
            ) ?? null);
      const nextThread = nextCardKey ? threadByKeyRef.current.get(nextCardKey) : null;
      return nextThread
        ? () => navigateToThread(scopeThreadRef(nextThread.environmentId, nextThread.id))
        : shell
          ? () =>
              void handleNewThreadRef.current(scopeProjectRef(shell.environmentId, shell.projectId))
          : () => void router.navigate({ to: "/" });
    },
    [navigateToThread, router],
  );

  const attemptSettle = useCallback(
    (
      threadRef: ScopedThreadRef,
      opts: { coSettlingKeys?: ReadonlySet<string>; confirmationGranted?: boolean } = {},
    ) => {
      void (async () => {
        const threadKey = scopedThreadKey(threadRef);
        if (settlingThreadKeysRef.current.has(threadKey)) return;
        if (!opts.confirmationGranted && !(await confirmSettleThreadRefs([threadRef]))) return;
        settlingThreadKeysRef.current.add(threadKey);
        try {
          const navigateAfterSettle = planForwardNavigation(threadKey, opts.coSettlingKeys);
          const result = await settleThread(threadRef);
          if (result._tag === "Failure") {
            // Never navigate away from a thread that did not settle.
            if (!isAtomCommandInterrupted(result)) {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: "Failed to settle thread",
                  description: error instanceof Error ? error.message : "An error occurred.",
                }),
              );
            }
            return;
          }
          // Only move forward if the user is still on the settled thread —
          // a navigation made during the await wins over ours.
          if (routeThreadKeyRef.current === threadKey) {
            navigateAfterSettle?.();
          }
        } finally {
          settlingThreadKeysRef.current.delete(threadKey);
        }
      })();
    },
    [confirmSettleThreadRefs, planForwardNavigation, settleThread],
  );
  const attemptUnsettle = useCallback(
    (threadRef: ScopedThreadRef) => {
      void (async () => {
        const result = await unsettleThread(threadRef);
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Failed to un-settle thread",
              description: error instanceof Error ? error.message : "An error occurred.",
            }),
          );
        }
      })();
    },
    [unsettleThread],
  );
  // "Clear" on the settled shelf archives the whole tail in one go. Archive
  // rather than delete: "remove from the sidebar" is already what archive
  // means here, and it is recoverable — settled threads are finished work, not
  // disposable work, and a bulk action is the wrong place to be irreversible.
  const [clearingSettled, setClearingSettled] = useState(false);
  const clearSettledThreads = useCallback(() => {
    if (clearingSettled || settledThreads.length === 0) return;
    void (async () => {
      const api = readLocalApi();
      if (api) {
        const confirmed = await settlePromise(() =>
          api.dialogs.confirm(
            settledThreads.length === 1
              ? "Archive this settled thread? You can restore it from Archived."
              : `Archive all ${settledThreads.length} settled threads? You can restore them from Archived.`,
          ),
        );
        if (confirmed._tag !== "Success" || !confirmed.value) return;
      }
      setClearingSettled(true);
      let failed = 0;
      try {
        // Sequential on purpose: archiveThread navigates away when it archives
        // the thread you are currently looking at, and racing that against the
        // next archive leaves the router pointing at a thread already gone.
        for (const thread of settledThreads) {
          const result = await archiveThread(scopeThreadRef(thread.environmentId, thread.id), {
            quiet: true,
          });
          if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) failed += 1;
        }
      } finally {
        setClearingSettled(false);
      }
      if (failed > 0) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title:
              failed === 1
                ? "1 thread could not be archived"
                : `${failed} threads could not be archived`,
            description: "Threads with a turn still running stay in the list.",
          }),
        );
      }
    })();
  }, [archiveThread, clearingSettled, settledThreads]);
  const attemptUnsnooze = useCallback(
    (threadRef: ScopedThreadRef) => {
      void (async () => {
        const result = await unsnoozeThread(threadRef);
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Failed to wake thread",
              description: error instanceof Error ? error.message : "An error occurred.",
            }),
          );
        }
      })();
    },
    [unsnoozeThread],
  );
  // One snooze per thread at a time — same double-dispatch guard as settle.
  const snoozingThreadKeysRef = useRef(new Set<string>());
  const attemptSnooze = useCallback(
    (
      threadRef: ScopedThreadRef,
      preset: SnoozePreset,
      opts: { coSnoozingKeys?: ReadonlySet<string> } = {},
    ) => {
      void (async () => {
        const threadKey = scopedThreadKey(threadRef);
        if (snoozingThreadKeysRef.current.has(threadKey)) return;
        snoozingThreadKeysRef.current.add(threadKey);
        try {
          // Snoozing the open thread moves you forward, same as settle —
          // both park the thread you're done with for now.
          const navigateAfterSnooze = planForwardNavigation(threadKey, opts.coSnoozingKeys);
          const result = await snoozeThread(threadRef, preset.snoozedUntil);
          if (result._tag === "Failure") {
            // Never navigate away from a thread that did not snooze.
            if (!isAtomCommandInterrupted(result)) {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: "Failed to snooze thread",
                  description: error instanceof Error ? error.message : "An error occurred.",
                }),
              );
            }
            return;
          }
          // Snooze hides the row, so the toast is the only confirmation —
          // and the Undo is the escape hatch for a mis-click.
          toastManager.add(
            stackedThreadToast({
              type: "success",
              title: `Snoozed until ${snoozeWakeDescription(preset.snoozedUntil, new Date())}`,
              timeout: 5_000,
              actionProps: {
                children: "Undo",
                onClick: () => attemptUnsnooze(threadRef),
              },
            }),
          );
          // Only move forward if the user is still on the snoozed thread —
          // a navigation made during the await wins over ours.
          if (routeThreadKeyRef.current === threadKey) {
            navigateAfterSnooze?.();
          }
        } finally {
          snoozingThreadKeysRef.current.delete(threadKey);
        }
      })();
    },
    [attemptUnsnooze, planForwardNavigation, snoozeThread],
  );

  const handleMultiSelectContextMenu = useCallback(
    async (position: { x: number; y: number }) => {
      const api = readLocalApi();
      if (!api) return;
      // One exact actionable set: keys whose rows are actually rendered
      // right now. Selections can outlive their rows (settled-tail paging,
      // thread deletion elsewhere) and the menu labels must count only what
      // the actions will touch.
      const threadKeys = [...useThreadSelectionStore.getState().selectedThreadKeys].filter(
        (threadKey) => threadByKeyRef.current.has(threadKey),
      );
      if (threadKeys.length === 0) return;
      const count = threadKeys.length;
      // Snooze (N) is offered when every selected thread can actually take
      // it — a mixed selection with blocked-on-you work would half-apply.
      const selectionNow = new Date().toISOString();
      const snoozableThreads = threadKeys.flatMap((threadKey) => {
        const thread = threadByKeyRef.current.get(threadKey);
        return thread ? [thread] : [];
      });
      const canSnoozeSelection = snoozableThreads.every(
        (thread) =>
          serverConfigs.get(thread.environmentId)?.environment.capabilities.threadSnooze === true &&
          canSnooze(thread, { now: selectionNow }),
      );
      const snoozePresets = resolveSnoozePresets(new Date());
      const allCompletedTargets = collectAllCompletedCheckmarkTargets();
      const selectedKeySet = new Set(threadKeys);
      const selectedCompletedEntries = allCompletedTargets.filter((entry) =>
        selectedKeySet.has(entry.threadId),
      );
      const clicked = await settlePromise(() =>
        api.contextMenu.show(
          [
            { id: "settle", label: `Settle (${count})` },
            ...(canSnoozeSelection
              ? [
                  {
                    id: "snooze",
                    label: `Snooze (${count})`,
                    children: snoozePresets.map((preset) => ({
                      id: `snooze:${preset.id}`,
                      label: `${preset.label} (${preset.whenLabel})`,
                    })),
                  },
                ]
              : []),
            ...(selectedCompletedEntries.length > 0
              ? [
                  {
                    id: "mark-read",
                    label: `Mark as read (${selectedCompletedEntries.length})`,
                  },
                ]
              : []),
            ...(allCompletedTargets.length > 0
              ? [{ id: "mark-all-read", label: "Mark all as read" }]
              : []),
            { id: "mark-unread", label: `Mark unread (${count})` },
            { id: "delete", label: `Delete (${count})`, destructive: true },
          ],
          position,
        ),
      );
      if (clicked._tag === "Failure") return;
      if (clicked.value?.startsWith("snooze:")) {
        const preset = snoozePresets.find(
          (candidate) => `snooze:${candidate.id}` === clicked.value,
        );
        if (preset) {
          // Post-snooze navigation must skip threads snoozing in this same
          // batch — they are all leaving the card block together.
          const coSnoozingKeys = new Set(threadKeys);
          for (const thread of snoozableThreads) {
            attemptSnooze(scopeThreadRef(thread.environmentId, thread.id), preset, {
              coSnoozingKeys,
            });
          }
          clearSelection();
        }
        return;
      }
      if (clicked.value === "settle") {
        // Post-settle navigation must skip threads settling in this same
        // batch — they are all leaving the card block together. Rows that
        // are already explicitly settled are skipped: nothing to do on a
        // valid mixed selection.
        const settleTargets = threadKeys.flatMap((threadKey) => {
          const thread = threadByKeyRef.current.get(threadKey);
          return !thread || thread.settledOverride === "settled"
            ? []
            : [scopeThreadRef(thread.environmentId, thread.id)];
        });
        if (!(await confirmSettleThreadRefs(settleTargets))) return;
        const coSettlingKeys = new Set(settleTargets.map(scopedThreadKey));
        for (const threadRef of settleTargets) {
          attemptSettle(threadRef, { coSettlingKeys, confirmationGranted: true });
        }
        clearSelection();
        return;
      }
      if (clicked.value === "mark-read") {
        markThreadsVisited(selectedCompletedEntries);
        clearSelection();
        return;
      }
      if (clicked.value === "mark-all-read") {
        markThreadsVisited(allCompletedTargets);
        clearSelection();
        return;
      }
      if (clicked.value === "mark-unread") {
        for (const threadKey of threadKeys) {
          const thread = threadByKeyRef.current.get(threadKey);
          markThreadUnread(threadKey, thread?.latestTurn?.completedAt);
        }
        clearSelection();
        return;
      }
      if (clicked.value !== "delete") return;
      if (confirmThreadDelete) {
        const confirmed = await settlePromise(() =>
          api.dialogs.confirm(
            [
              `Delete ${count} thread${count === 1 ? "" : "s"}?`,
              "This permanently clears conversation history for these threads.",
            ].join("\n"),
          ),
        );
        if (confirmed._tag === "Failure" || !confirmed.value) return;
      }
      // Grown as deletions actually land, never seeded with the whole batch:
      // orphaned-worktree detection must only discount threads that are
      // really gone, or the first delete would treat still-alive batch mates
      // as deleted and remove a worktree they still point at.
      const deletedThreadKeys = new Set<string>();
      for (const threadKey of threadKeys) {
        const thread = threadByKeyRef.current.get(threadKey);
        if (!thread) continue;
        const result = await deleteThread(scopeThreadRef(thread.environmentId, thread.id), {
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
        deletedThreadKeys.add(threadKey);
      }
      removeFromSelection(threadKeys);
    },
    [
      attemptSettle,
      attemptSnooze,
      clearSelection,
      collectAllCompletedCheckmarkTargets,
      confirmSettleThreadRefs,
      confirmThreadDelete,
      deleteThread,
      markThreadsVisited,
      markThreadUnread,
      removeFromSelection,
      serverConfigs,
    ],
  );

  const handleThreadContextMenu = useCallback(
    (
      threadRef: ScopedThreadRef,
      position: { x: number; y: number },
      hasCompletedCheckmark: boolean,
    ) => {
      void (async () => {
        const api = readLocalApi();
        if (!api) return;
        const threadKey = scopedThreadKey(threadRef);
        const selectionState = useThreadSelectionStore.getState();
        if (selectionState.hasSelection() && selectionState.selectedThreadKeys.has(threadKey)) {
          await handleMultiSelectContextMenu(position);
          return;
        }
        const thread = threadByKeyRef.current.get(threadKey);
        if (!thread) return;
        // Un-settle works on every settled row: for explicit settles it
        // clears the override, for auto-settled rows it pins the thread
        // active until real activity clears the pin. Environments without
        // the settlement capability get no lifecycle items at all.
        const supportsSettlement =
          serverConfigs.get(thread.environmentId)?.environment.capabilities.threadSettlement ===
          true;
        const supportsSnooze =
          serverConfigs.get(thread.environmentId)?.environment.capabilities.threadSnooze === true;
        const supportsSideChats =
          serverConfigs.get(thread.environmentId)?.environment.capabilities.threadSideChats ===
          true;
        const isSettled = settledThreadKeysRef.current.has(threadKey);
        const isSnoozed = snoozedThreadKeysRef.current.has(threadKey);
        // Presets resolve at menu-open time (same as the popover).
        const snoozePresets = resolveSnoozePresets(new Date());
        const allCompletedTargets = collectAllCompletedCheckmarkTargets();
        const readMenuItems = buildSingleThreadReadMenuItems({
          isTargetCompleted: hasCompletedCheckmark,
          hasAnyCompleted: hasCompletedCheckmark || allCompletedTargets.length > 0,
          includeMarkUnread: true,
        });
        const clicked = await settlePromise(() =>
          api.contextMenu.show(
            joinContextMenuGroups([
              // 1. Triage / inbox lifecycle
              [
                ...(supportsSettlement
                  ? [
                      isSettled
                        ? { id: "unsettle", label: "Un-settle thread" }
                        : { id: "settle", label: "Settle thread" },
                    ]
                  : []),
                ...(supportsSnooze
                  ? [
                      isSnoozed
                        ? { id: "unsnooze", label: "Wake thread" }
                        : {
                            id: "snooze",
                            label: "Snooze",
                            disabled: !canSnooze(thread, { now: new Date().toISOString() }),
                            children: snoozePresets.map((preset) => ({
                              id: `snooze:${preset.id}`,
                              label: `${preset.label} (${preset.whenLabel})`,
                            })),
                          },
                    ]
                  : []),
              ],
              // 2. Read status
              readMenuItems,
              // 3. Thread actions
              [
                { id: "rename", label: "Rename thread" },
                ...(supportsSideChats ? [{ id: "side-chat", label: "Open side chat" }] : []),
                { id: "fork", label: "Fork conversation" },
                ...(thread.branch
                  ? [
                      {
                        id: "new-thread-on-branch",
                        label: `New thread on ${thread.branch}`,
                      },
                    ]
                  : []),
              ],
              // 4. Copy & export
              [
                { id: "copy-thread-id", label: "Copy thread ID" },
                { id: "export-json", label: "Export conversation as JSON" },
              ],
              // 5. Destructive
              [{ id: "delete", label: "Delete", destructive: true, icon: "trash" }],
            ]),
            position,
          ),
        );
        if (clicked._tag === "Failure") return;
        if (clicked.value?.startsWith("snooze:")) {
          const preset = snoozePresets.find(
            (candidate) => `snooze:${candidate.id}` === clicked.value,
          );
          if (preset) attemptSnooze(threadRef, preset);
          return;
        }
        switch (clicked.value) {
          case "new-thread-on-branch": {
            // Explicit branch carry-over: reuse the thread's worktree when it
            // has one, otherwise its branch on the local checkout.
            const result = await settlePromise(() =>
              handleNewThreadRef.current(scopeProjectRef(thread.environmentId, thread.projectId), {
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
          // Lets a thread be referenced by id from another chat, which is the
          // only handle the agent tooling can resolve a thread by.
          case "copy-thread-id": {
            const threadId = String(threadRef.threadId);
            void writeTextToClipboard(threadId, "thread ID").then(
              () => {
                toastManager.add({
                  type: "success",
                  title: "Thread ID copied",
                  description: threadId,
                });
              },
              (error) => {
                toastManager.add(
                  stackedThreadToast({
                    type: "error",
                    title: "Could not copy thread ID",
                    description: error instanceof Error ? error.message : "An error occurred.",
                  }),
                );
              },
            );
            return;
          }
          case "settle":
            attemptSettle(threadRef);
            return;
          case "unsettle":
            attemptUnsettle(threadRef);
            return;
          case "unsnooze":
            attemptUnsnooze(threadRef);
            return;
          case "rename":
            startThreadRename(threadRef, thread.title);
            return;
          case "fork": {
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
          case "side-chat": {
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
          case "mark-read":
            markThreadVisited(threadKey, resolveThreadReadVisitedAt(thread));
            return;
          case "mark-all-read": {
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
          case "mark-unread":
            markThreadUnread(threadKey, thread.latestTurn?.completedAt);
            return;
          case "export-json": {
            const result = await settlePromise(() => exportThreadJson(threadRef));
            if (result._tag === "Failure") {
              const error = squashAtomCommandFailure(result);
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
          case "delete": {
            if (confirmThreadDelete) {
              const confirmed = await settlePromise(() =>
                api.dialogs.confirm(
                  [
                    `Delete thread "${thread.title}"?`,
                    "This permanently clears conversation history for this thread.",
                  ].join("\n"),
                ),
              );
              if (confirmed._tag === "Failure" || !confirmed.value) return;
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
              return;
            }
            return;
          }
          default:
            return;
        }
      })();
    },
    [
      attemptSettle,
      attemptSnooze,
      attemptUnsettle,
      attemptUnsnooze,
      collectAllCompletedCheckmarkTargets,
      confirmThreadDelete,
      deleteThread,
      forkThread,
      handleMultiSelectContextMenu,
      markThreadsVisited,
      markThreadUnread,
      markThreadVisited,
      serverConfigs,
      startThreadRename,
    ],
  );

  return {
    navigateToThread,
    renamingThreadKey,
    renamingTitle,
    setRenamingTitle,
    startThreadRename,
    cancelThreadRename,
    commitThreadRename,
    handleThreadClick,
    attemptSettle,
    attemptUnsettle,
    clearingSettled,
    clearSettledThreads,
    attemptUnsnooze,
    attemptSnooze,
    handleThreadContextMenu,
  };
}
