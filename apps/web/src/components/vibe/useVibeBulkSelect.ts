import { isVibeUsagePaused } from "@t3tools/client-runtime/state/vibe-model-switch";
import {
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId, VibeItem, VibeItemId, VibeTag } from "@t3tools/contracts";
import { redactSensitiveTextInline } from "@t3tools/shared/sensitiveTextRedaction";
import { describeVibeSpaceCameBack } from "@t3tools/shared/vibe";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useLatestRef } from "../../hooks/useLatestRef";
import { useAtomCommand } from "../../state/use-atom-command";
import { vibeEnvironment } from "../../state/vibe";
import { toastManager } from "../ui/toast";
import type { VibeLaneSearchView } from "./VibeLaneSearch";
import {
  planVibeBulkMove,
  runVibeBulk,
  ticketCount,
  toggleVibeBulkSelection,
  vibeBulkConcurrency,
  vibeBulkDoneLabel,
  vibeBulkRefusal,
  vibeBulkUpdate,
  type VibeBulkAction,
  type VibeBulkActionKind,
  type VibeBulkFailure,
  type VibeBulkLane,
} from "./vibeBulkSelection";

const NOTHING_SELECTED: ReadonlySet<VibeItemId> = new Set();
const NO_FAILURES: ReadonlyArray<VibeBulkFailure> = [];
const NO_ITEMS: ReadonlyArray<VibeItem> = [];

/** Popups that answer Escape themselves. */
const OPEN_POPUP_SELECTOR = ["dialog", "alertdialog", "menu", "listbox"]
  .map((role) => `[role="${role}"]:not([data-closed]):not([hidden])`)
  .join(", ");
const TEXT_ENTRY_SELECTOR =
  "input, textarea, select, [contenteditable]:not([contenteditable=false])";

export interface VibeBulkProgress {
  readonly kind: VibeBulkActionKind;
  readonly settled: number;
  readonly total: number;
}

interface Session {
  /** The board this selection belongs to. */
  readonly board: string;
  readonly lane: VibeBulkLane | null;
  readonly selected: ReadonlySet<VibeItemId>;
  /** Where a Shift-click range starts. */
  readonly anchorId: VibeItemId | null;
  readonly failures: ReadonlyArray<VibeBulkFailure>;
}

const closedSession = (board: string): Session => ({
  board,
  lane: null,
  selected: NOTHING_SELECTED,
  anchorId: null,
  failures: NO_FAILURES,
});

/** Id of a lane's Select button, which takes the focus when its selection ends. */
export const vibeBulkToggleId = (lane: VibeBulkLane) => `vibe-bulk-toggle-${lane}`;

/** Why a command failed, or `null` when it worked. */
export function vibeCommandFailure(
  result: AtomCommandResult<unknown, unknown>,
  fallback: string,
): string | null {
  if (result._tag !== "Failure") return null;
  const failure = squashAtomCommandFailure(result);
  return failure instanceof Error && failure.message.trim() ? failure.message : fallback;
}

/**
 * Selecting several tickets in one lane and changing them together. One lane at a time: selecting
 * in another lane, showing another lane on a phone, or opening another board starts over.
 */
export function useVibeBulkSelect({
  environmentId,
  projectId,
  items,
  lanes,
  shownLane,
  allowedTags,
  heldDeployItemIds,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  /** Every ticket on the board, also those a filter hides. */
  readonly items: ReadonlyArray<VibeItem> | undefined;
  /** The tickets each lane shows, in order. Only these can be selected. */
  readonly lanes: Readonly<Record<VibeBulkLane, ReadonlyArray<VibeItem>>>;
  /** The one lane on screen, or `null` when all of them are. */
  readonly shownLane: string | null;
  readonly allowedTags: ReadonlyArray<VibeTag> | null | undefined;
  readonly heldDeployItemIds: ReadonlySet<VibeItemId>;
}) {
  const updateItem = useAtomCommand(vibeEnvironment.updateItem, { reportFailure: false });
  const moveItem = useAtomCommand(vibeEnvironment.moveItem, { reportFailure: false });
  const switchPausedModel = useAtomCommand(vibeEnvironment.switchPausedModel, {
    reportFailure: false,
  });
  const requeueItem = useAtomCommand(vibeEnvironment.requeueItem, { reportFailure: false });
  const resetItem = useAtomCommand(vibeEnvironment.resetItem, { reportFailure: false });
  const deleteItem = useAtomCommand(vibeEnvironment.deleteItem, { reportFailure: false });

  const board = `${environmentId}:${projectId}`;
  const [stored, setSession] = useState<Session>(() => closedSession(board));
  const [progress, setProgress] = useState<VibeBulkProgress | null>(null);
  const session = stored.board === board ? stored : closedSession(board);
  if (session !== stored) setSession(session);

  const lane = session.lane;
  const laneItems = lane === null ? NO_ITEMS : lanes[lane];
  // Read through the lane, so a ticket that left it or got filtered out never counts as selected.
  const selectedItems = useMemo(
    () => laneItems.filter((item) => session.selected.has(item.itemId)),
    [laneItems, session.selected],
  );
  const laneGone =
    lane !== null &&
    ((shownLane !== null && shownLane !== lane) || (laneItems.length === 0 && progress === null));

  const runningRef = useRef(false);
  const latest = useLatestRef({ session, laneItems, items: items ?? NO_ITEMS });
  // What a search leaves of the lane, or `null`. A ref, so that typing does not redraw the board.
  const searchRef = useRef<VibeLaneSearchView>(null);

  const exit = useCallback(() => {
    setSession((current) => (current.lane === null ? current : closedSession(current.board)));
  }, []);

  /** Forgets the others for good: one that comes back later is not selected again by surprise. */
  const keepSelected = useCallback(
    (visible: ReadonlyArray<VibeItemId>) => {
      const keep = new Set(visible);
      if ([...latest.current.session.selected].every((itemId) => keep.has(itemId))) return;
      setSession((current) => ({
        ...current,
        selected: new Set([...current.selected].filter((itemId) => keep.has(itemId))),
      }));
    },
    [latest],
  );

  useEffect(() => {
    if (laneGone) return exit();
    const shown = searchRef.current && new Set(searchRef.current.shown);
    keepSelected(
      selectedItems.map((item) => item.itemId).filter((itemId) => shown?.has(itemId) ?? true),
    );
  }, [exit, keepSelected, laneGone, selectedItems]);

  /** Tells what the lane's search shows. Tickets it hides are no longer selected. */
  const setSearchView = useCallback(
    (view: VibeLaneSearchView | null) => {
      searchRef.current = view;
      if (view !== null) keepSelected(view.shown);
    },
    [keepSelected],
  );

  const enter = useCallback(
    (next: VibeBulkLane) => setSession({ ...closedSession(board), lane: next }),
    [board],
  );

  const toggle = useCallback(
    (itemId: VibeItemId, range: boolean) => {
      if (runningRef.current) return;
      const order = searchRef.current?.shown ?? latest.current.laneItems.map((item) => item.itemId);
      setSession((current) => ({
        ...current,
        selected: toggleVibeBulkSelection({
          order,
          selected: current.selected,
          itemId,
          anchorId: current.anchorId,
          range,
        }),
        anchorId: itemId,
      }));
    },
    [latest],
  );

  const selectAll = () =>
    setSession((current) => ({
      ...current,
      selected: new Set([
        ...current.selected,
        ...(searchRef.current?.found ?? laneItems.map((item) => item.itemId)),
      ]),
    }));
  const clear = () =>
    setSession((current) => ({ ...current, selected: NOTHING_SELECTED, anchorId: null }));
  const dismissFailures = () => setSession((current) => ({ ...current, failures: NO_FAILURES }));

  useEffect(() => {
    if (lane === null) return;
    // Capturing, so an open popup is still there to be seen and keeps its own Escape.
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || runningRef.current) return;
      if (event.target instanceof Element && event.target.closest(TEXT_ENTRY_SELECTOR)) return;
      if (document.querySelector(OPEN_POPUP_SELECTOR)) return;
      event.preventDefault();
      if (document.activeElement?.closest("[data-vibe-bulk-bar]")) {
        document.getElementById(vibeBulkToggleId(lane))?.focus();
      }
      exit();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [exit, lane]);

  /** The selected tickets an action applies to. */
  const eligible = (kind: VibeBulkActionKind) =>
    selectedItems.filter((item) => vibeBulkRefusal(kind, item, heldDeployItemIds) === null);

  /**
   * Applies `action` to the selected tickets it fits, or to `only` when a confirmation already
   * settled which. Tickets that fail stay selected with the reason, ready for another try.
   */
  const run = async (action: VibeBulkAction, only?: ReadonlyArray<VibeItem>) => {
    const targets = only ?? eligible(action.kind);
    if (runningRef.current || targets.length === 0) return;
    runningRef.current = true;
    const startedIn = { board, lane };
    const leftAlone = selectedItems.length - targets.length;
    let keptWorktrees = 0;
    let freedBytes = 0;

    const queue = (items ?? NO_ITEMS)
      .filter((item) => item.status === "queued")
      .toSorted((a, b) => a.position - b.position)
      .map((item) => item.itemId);
    const byId = new Map(targets.map((item) => [item.itemId, item]));
    const move =
      action.kind === "move" ? planVibeBulkMove(queue, new Set(byId.keys()), action.to) : null;
    // Moves follow the queue's own order, and tickets already in place need no command.
    const work = move === null ? targets : move.itemIds.map((itemId) => byId.get(itemId)!);

    const runOne = async (target: VibeItem): Promise<string | null> => {
      const { itemId, title } = target;
      const fallback = `Could not change "${title}". Check your connection and try again.`;
      switch (action.kind) {
        case "move":
          return vibeCommandFailure(
            await moveItem({
              environmentId,
              input: { itemId, beforeItemId: move?.beforeItemId ?? null },
            }),
            fallback,
          );
        case "switch-model":
          if (!isVibeUsagePaused(target)) return null;
          return vibeCommandFailure(
            await switchPausedModel({
              environmentId,
              input: {
                itemId,
                attentionAt: target.attention.at,
                modelSelection: action.modelSelection,
              },
            }),
            fallback,
          );
        case "requeue":
          return vibeCommandFailure(
            await requeueItem({ environmentId, input: { itemId } }),
            fallback,
          );
        case "delete":
          return vibeCommandFailure(
            await deleteItem({ environmentId, input: { itemId } }),
            fallback,
          );
        case "reset": {
          const result = await resetItem({ environmentId, input: { itemId } });
          if (result._tag === "Success") {
            if (!result.value.worktreeRemoved) keptWorktrees += 1;
            freedBytes += result.value.freedBytes ?? 0;
          }
          return vibeCommandFailure(result, fallback);
        }
        default: {
          const item = latest.current.items.find((entry) => entry.itemId === itemId);
          if (!item) return "This ticket is no longer on the board.";
          const update = vibeBulkUpdate(action, item, allowedTags);
          if (update === null) return null;
          if ("error" in update) return update.error;
          if (update.patch === null) return null;
          return vibeCommandFailure(
            await updateItem({ environmentId, input: { itemId, ...update.patch } }),
            fallback,
          );
        }
      }
    };

    setSession((current) => ({ ...current, failures: NO_FAILURES }));
    setProgress({ kind: action.kind, settled: 0, total: work.length });
    const failures = await runVibeBulk({
      items: work,
      concurrency: vibeBulkConcurrency(action.kind),
      // Every switched ticket goes to the front of the queue, so the first one has to go last.
      lastFirst: action.kind === "switch-model",
      run: runOne,
      onSettled: (settled) => setProgress({ kind: action.kind, settled, total: work.length }),
    });
    runningRef.current = false;
    setProgress(null);

    const now = latest.current.session;
    const stillOpen = now.lane !== null && now.lane === startedIn.lane && now.board === board;
    const finished =
      action.kind === "delete" || action.kind === "requeue" || action.kind === "switch-model";
    if (stillOpen) {
      if (failures.length > 0) {
        setSession((current) => ({
          ...current,
          selected: new Set(failures.map(({ item }) => item.itemId)),
          failures: failures.map(({ item, message }) => ({
            itemId: item.itemId,
            title: item.title,
            message,
          })),
        }));
      } else if (finished || action.kind === "reset") {
        document.getElementById(vibeBulkToggleId(now.lane))?.focus();
        exit();
      }
    }

    const done = targets.length - failures.length;
    const notes = [
      freedBytes > 0 ? describeVibeSpaceCameBack(freedBytes) : null,
      leftAlone > 0
        ? `${ticketCount(leftAlone)} left as ${leftAlone === 1 ? "it was" : "they were"}.`
        : null,
      keptWorktrees > 0
        ? `${keptWorktrees} old ${keptWorktrees === 1 ? "worktree is" : "worktrees are"} still on disk. Vibe tries again later; Storage lists what is left.`
        : null,
    ].filter((note) => note !== null);
    if (failures.length === 0) {
      toastManager.add({
        type: keptWorktrees > 0 ? "warning" : "success",
        title: vibeBulkDoneLabel(action, done),
        ...(notes.length > 0 ? { description: notes.join(" ") } : {}),
      });
      return;
    }
    const [first] = failures;
    toastManager.add({
      type: "error",
      title: `${failures.length} of ${ticketCount(targets.length)} failed`,
      description: redactSensitiveTextInline(
        [
          `"${first!.item.title}": ${first!.message}`,
          failures.length > 1 ? `And ${failures.length - 1} more.` : null,
          done > 0 ? `${vibeBulkDoneLabel(action, done)}.` : null,
          ...notes,
        ]
          .filter((part) => part !== null)
          .join(" "),
      ),
    });
  };

  return {
    lane,
    laneItems,
    selectedItems,
    /** Whether a card is selected, or `undefined` for cards outside the lane being selected in. */
    selectedIn: (of: VibeBulkLane, itemId: VibeItemId): boolean | undefined =>
      lane === of ? session.selected.has(itemId) : undefined,
    failures: session.failures,
    progress,
    enter,
    exit,
    toggle,
    selectAll,
    setSearchView,
    clear,
    dismissFailures,
    eligible,
    run,
  };
}

export type VibeBulkSelect = ReturnType<typeof useVibeBulkSelect>;
