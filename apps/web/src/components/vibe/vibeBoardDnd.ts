import {
  closestCenter,
  pointerWithin,
  type Collision,
  type CollisionDetection,
} from "@dnd-kit/core";
import type { VibeItem, VibeItemId } from "@t3tools/contracts";

export const QUEUE_DROPPABLE_ID = "vibe-column-queue";
export const IN_PROGRESS_DROPPABLE_ID = "vibe-column-in-progress";
export const DONE_DROPPABLE_ID = "vibe-column-done";

export type VibeDragItemKind = "queued" | "active" | "needs-you";

export interface VibeDragItemData {
  readonly kind: VibeDragItemKind;
  /** Set on queued cards while a search decides which of them show, and in what order. */
  readonly reorderLocked?: boolean;
}

/** Whether a dragged card, or the card it is over, is in a queue that a search has reordered. */
export function isQueueReorderLocked(data: Record<string, unknown> | undefined): boolean {
  return data?.reorderLocked === true;
}

export interface OptimisticQueueOrder {
  /** Desired queued item IDs in display order. */
  readonly orderedIds: ReadonlyArray<VibeItemId>;
  /** Monotonic generation counter so superseded requests never clear newer optimistic order. */
  readonly generation: number;
  /** Number of in-flight moveItem mutations contributing to this order. */
  readonly inFlight: number;
  /** Settled server item timestamp to match against the coalesced board stream snapshot. */
  readonly settledItem: { readonly itemId: VibeItemId; readonly updatedAt: string } | null;
}

/**
 * Returns true when an active item can be atomically swapped back to the queue
 * so a queued item can take its agent slot.
 */
export function isVibeItemSwappable(item: VibeItem): boolean {
  return (
    (item.status === "working" || item.status === "reviewing") &&
    !item.mergePriority &&
    item.deployRecovery == null &&
    item.releaseApprovedAt == null
  );
}

/**
 * Computes the next queued item ID order after moving `activeId` before `beforeItemId`
 * (or to the end when `beforeItemId` is `null`). Returns `null` when order is unchanged.
 */
export function reorderQueuedIds(
  currentIds: ReadonlyArray<VibeItemId>,
  activeId: VibeItemId,
  beforeItemId: VibeItemId | null,
): ReadonlyArray<VibeItemId> | null {
  const fromIndex = currentIds.indexOf(activeId);
  if (fromIndex === -1) return null;
  if (beforeItemId === activeId) return null;

  const remaining = currentIds.filter((id) => id !== activeId);
  const insertIndex = beforeItemId === null ? remaining.length : remaining.indexOf(beforeItemId);
  if (beforeItemId !== null && insertIndex === -1) return null;

  const next = [...remaining.slice(0, insertIndex), activeId, ...remaining.slice(insertIndex)];
  if (next.length === currentIds.length && next.every((id, index) => id === currentIds[index])) {
    return null;
  }
  return next;
}

/**
 * Projects an optimistic queue ordering onto the latest server-provided queued items
 * while preserving the relative slot positions of any unseen or newly arrived items.
 */
export function applyOptimisticQueueOrder<T extends { readonly itemId: VibeItemId }>(
  serverQueued: ReadonlyArray<T>,
  orderedIds: ReadonlyArray<VibeItemId> | null,
): Array<T> {
  if (orderedIds === null || serverQueued.length <= 1) {
    return [...serverQueued];
  }
  const byId = new Map<VibeItemId, T>();
  for (const item of serverQueued) {
    byId.set(item.itemId, item);
  }
  const trackedSet = new Set<VibeItemId>();
  const orderedTracked: Array<T> = [];
  for (const id of orderedIds) {
    const item = byId.get(id);
    if (item && !trackedSet.has(id)) {
      trackedSet.add(id);
      orderedTracked.push(item);
    }
  }
  if (orderedTracked.length <= 1) {
    return [...serverQueued];
  }
  let trackedCursor = 0;
  return serverQueued.map((item) =>
    trackedSet.has(item.itemId) ? orderedTracked[trackedCursor++]! : item,
  );
}

/**
 * Determines when the coalesced server snapshot has caught up with a settled optimistic
 * queue reorder so the temporary client overlay can be cleared without a snap-back.
 */
export function shouldClearOptimisticQueueOrder(
  serverQueued: ReadonlyArray<Pick<VibeItem, "itemId" | "updatedAt">>,
  optimistic: OptimisticQueueOrder | null,
  allSnapshotItems: ReadonlyArray<Pick<VibeItem, "itemId" | "status" | "updatedAt">>,
): boolean {
  if (optimistic === null || optimistic.inFlight > 0) return false;

  const serverQueuedSet = new Set(serverQueued.map((item) => item.itemId));
  const expectedPresent = optimistic.orderedIds.filter((id) => serverQueuedSet.has(id));
  if (expectedPresent.length <= 1) return true;

  const expectedSet = new Set(expectedPresent);
  const actualProjected = serverQueued
    .map((item) => item.itemId)
    .filter((id) => expectedSet.has(id));
  if (
    actualProjected.length === expectedPresent.length &&
    actualProjected.every((id, index) => id === expectedPresent[index])
  ) {
    return true;
  }

  if (optimistic.settledItem !== null) {
    const latest = allSnapshotItems.find((item) => item.itemId === optimistic.settledItem?.itemId);
    if (
      !latest ||
      latest.status !== "queued" ||
      latest.updatedAt >= optimistic.settledItem.updatedAt
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Deterministic collision detection for the Vibe board:
 * - Queued cards check pointerWithin on In progress first (when allowed), then match
 *   exclusively against sortable queued card containers so column wrappers never hijack
 *   mid-drag collisions and cause flicker.
 * - Active cards only match Queue (preferring a specific queued card under the pointer)
 *   or Done via pointerWithin so releasing in place never snaps to an adjacent column.
 * - Needs-you cards only match Done via pointerWithin.
 */
export function resolveVibeBoardCollision(
  args: Parameters<CollisionDetection>[0],
  options: {
    readonly queuedItemIds: ReadonlySet<string>;
    readonly canDropToInProgress: boolean;
    readonly fallbackKind?: VibeDragItemKind | null;
  },
): Array<Collision> {
  const activeData = args.active.data.current as VibeDragItemData | undefined;
  const kind = activeData?.kind ?? options.fallbackKind ?? null;

  if (kind === "queued") {
    if (options.canDropToInProgress) {
      const inProgressContainers = args.droppableContainers.filter(
        (container) => String(container.id) === IN_PROGRESS_DROPPABLE_ID,
      );
      if (inProgressContainers.length > 0) {
        const insideInProgress = pointerWithin({
          ...args,
          droppableContainers: inProgressContainers,
        });
        if (insideInProgress.length > 0) return insideInProgress;
      }
    }

    const queuedContainers = args.droppableContainers.filter((container) =>
      options.queuedItemIds.has(String(container.id)),
    );
    if (queuedContainers.length > 0) {
      return closestCenter({
        ...args,
        droppableContainers: queuedContainers,
      });
    }

    const queueColumnContainers = args.droppableContainers.filter(
      (container) => String(container.id) === QUEUE_DROPPABLE_ID,
    );
    return queueColumnContainers.length > 0
      ? pointerWithin({ ...args, droppableContainers: queueColumnContainers })
      : [];
  }

  if (kind === "active") {
    const doneContainers = args.droppableContainers.filter(
      (container) => String(container.id) === DONE_DROPPABLE_ID,
    );
    if (doneContainers.length > 0) {
      const insideDone = pointerWithin({ ...args, droppableContainers: doneContainers });
      if (insideDone.length > 0) return insideDone;
    }

    const queuedCardContainers = args.droppableContainers.filter((container) =>
      options.queuedItemIds.has(String(container.id)),
    );
    if (queuedCardContainers.length > 0) {
      const insideQueuedCard = pointerWithin({
        ...args,
        droppableContainers: queuedCardContainers,
      });
      if (insideQueuedCard.length > 0) return insideQueuedCard;
    }

    const queueColumnContainers = args.droppableContainers.filter(
      (container) => String(container.id) === QUEUE_DROPPABLE_ID,
    );
    if (queueColumnContainers.length > 0) {
      return pointerWithin({ ...args, droppableContainers: queueColumnContainers });
    }
    return [];
  }

  if (kind === "needs-you") {
    const doneContainers = args.droppableContainers.filter(
      (container) => String(container.id) === DONE_DROPPABLE_ID,
    );
    return doneContainers.length > 0
      ? pointerWithin({ ...args, droppableContainers: doneContainers })
      : [];
  }

  return [];
}
