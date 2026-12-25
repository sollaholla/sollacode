import type { ClientRect, CollisionDetection, DroppableContainer } from "@dnd-kit/core";
import type { ProjectId, VibeItem, VibeItemId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  applyOptimisticQueueOrder,
  DONE_DROPPABLE_ID,
  IN_PROGRESS_DROPPABLE_ID,
  isQueueReorderLocked,
  isVibeItemSwappable,
  QUEUE_DROPPABLE_ID,
  reorderQueuedIds,
  resolveVibeBoardCollision,
  shouldClearOptimisticQueueOrder,
  type OptimisticQueueOrder,
  type VibeDragItemData,
} from "./vibeBoardDnd";

const asId = (id: string) => id as VibeItemId;

function makeRect(left: number, top: number, width: number, height: number): ClientRect {
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
  };
}

function makeContainer(id: string, rect: ClientRect): DroppableContainer {
  return {
    id,
    key: id,
    disabled: false,
    node: { current: null },
    rect: { current: rect },
    data: { current: {} },
  };
}

function makeCollisionArgs({
  activeId,
  activeKind,
  pointer,
  collisionRect,
  containers,
}: {
  readonly activeId: string;
  readonly activeKind: VibeDragItemData["kind"];
  readonly pointer: { readonly x: number; readonly y: number };
  readonly collisionRect: ClientRect;
  readonly containers: ReadonlyArray<DroppableContainer>;
}): Parameters<CollisionDetection>[0] {
  const droppableRects = new Map<string | number, ClientRect>();
  for (const container of containers) {
    if (container.rect.current) {
      droppableRects.set(container.id, container.rect.current);
    }
  }
  return {
    active: {
      id: activeId,
      data: { current: { kind: activeKind } satisfies VibeDragItemData },
      rect: { current: { initial: collisionRect, translated: collisionRect } },
    },
    collisionRect,
    droppableRects,
    droppableContainers: [...containers],
    pointerCoordinates: pointer,
  };
}

function makeBoardItem(
  overrides: Omit<Partial<VibeItem>, "itemId"> & { readonly itemId: string },
): VibeItem {
  return {
    projectId: "proj-1" as ProjectId,
    title: `Item ${overrides.itemId}`,
    description: "",
    status: "working",
    position: 0,
    workerThreadId: null,
    advisorThreadId: null,
    workspaceKind: "worktree",
    branch: null,
    baseBranch: null,
    worktreePath: null,
    reviewRound: 0,
    reviewRoundLimit: 6,
    submittedSummary: null,
    attention: null,
    mergedCommit: null,
    releaseApprovedAt: null,
    releaseThreadId: null,
    releaseDecision: null,
    releaseSummary: null,
    releaseVersion: null,
    mergePriority: false,
    itemType: null,
    priority: null,
    tags: [],
    attachments: [],
    createdAt: "2026-12-10T10:00:00.000Z",
    updatedAt: "2026-12-10T10:00:00.000Z",
    startedAt: null,
    completedAt: null,
    ...overrides,
    itemId: asId(overrides.itemId),
  };
}

describe("isQueueReorderLocked", () => {
  it("locks only cards of a searched queue", () => {
    expect(isQueueReorderLocked({ kind: "queued", reorderLocked: true })).toBe(true);
    expect(isQueueReorderLocked({ kind: "queued" })).toBe(false);
    // A lane itself carries no card data.
    expect(isQueueReorderLocked(undefined)).toBe(false);
  });
});

describe("vibeBoardDnd", () => {
  describe("optimistic queue ordering", () => {
    it("computes reordered IDs and returns null for no-op moves", () => {
      const ids = [asId("a"), asId("b"), asId("c")];
      expect(reorderQueuedIds(ids, asId("c"), asId("a"))).toEqual([
        asId("c"),
        asId("a"),
        asId("b"),
      ]);
      expect(reorderQueuedIds(ids, asId("a"), null)).toEqual([asId("b"), asId("c"), asId("a")]);
      expect(reorderQueuedIds(ids, asId("a"), asId("b"))).toBeNull();
      expect(reorderQueuedIds(ids, asId("c"), null)).toBeNull();
      expect(reorderQueuedIds(ids, asId("a"), asId("a"))).toBeNull();
    });

    it("projects optimistic order onto filtered and newly updated server queues without dropping items", () => {
      const serverQueued = [
        { itemId: asId("a"), updatedAt: "2026-12-10T10:00:00.000Z" },
        { itemId: asId("hidden"), updatedAt: "2026-12-10T10:00:00.000Z" },
        { itemId: asId("b"), updatedAt: "2026-12-10T10:00:00.000Z" },
        { itemId: asId("c"), updatedAt: "2026-12-10T10:00:00.000Z" },
        { itemId: asId("newly-added"), updatedAt: "2026-12-10T10:01:00.000Z" },
      ];
      // User reordered visible subset [a, b, c] -> [c, a, b]
      const projected = applyOptimisticQueueOrder(serverQueued, [asId("c"), asId("a"), asId("b")]);
      expect(projected.map((item) => item.itemId)).toEqual([
        asId("c"),
        asId("hidden"),
        asId("a"),
        asId("b"),
        asId("newly-added"),
      ]);
    });

    it("holds optimistic order during in-flight moves and stream coalesce, then clears cleanly once snapshot catches up", () => {
      const staleServerQueued = [
        { itemId: asId("a"), status: "queued" as const, updatedAt: "2026-12-10T10:00:00.000Z" },
        { itemId: asId("b"), status: "queued" as const, updatedAt: "2026-12-10T10:00:00.000Z" },
        { itemId: asId("c"), status: "queued" as const, updatedAt: "2026-12-10T10:00:00.000Z" },
      ];
      const inFlightOrder: OptimisticQueueOrder = {
        orderedIds: [asId("c"), asId("a"), asId("b")],
        generation: 1,
        inFlight: 1,
        settledItem: null,
      };
      expect(
        shouldClearOptimisticQueueOrder(staleServerQueued, inFlightOrder, staleServerQueued),
      ).toBe(false);

      // RPC settled, but stream snapshot hasn't emitted the new order/timestamp yet (150ms coalesce).
      const waitingForStream: OptimisticQueueOrder = {
        orderedIds: [asId("c"), asId("a"), asId("b")],
        generation: 1,
        inFlight: 0,
        settledItem: { itemId: asId("c"), updatedAt: "2026-12-10T10:00:05.000Z" },
      };
      expect(
        shouldClearOptimisticQueueOrder(staleServerQueued, waitingForStream, staleServerQueued),
      ).toBe(false);

      // Stream snapshot arrives with updated order.
      const caughtUpQueued = [
        { itemId: asId("c"), status: "queued" as const, updatedAt: "2026-12-10T10:00:05.000Z" },
        { itemId: asId("a"), status: "queued" as const, updatedAt: "2026-12-10T10:00:00.000Z" },
        { itemId: asId("b"), status: "queued" as const, updatedAt: "2026-12-10T10:00:00.000Z" },
      ];
      expect(
        shouldClearOptimisticQueueOrder(caughtUpQueued, waitingForStream, caughtUpQueued),
      ).toBe(true);

      // If another client moved item c after us (newer timestamp, different order), adopt server truth.
      const supersededQueued = [
        { itemId: asId("b"), status: "queued" as const, updatedAt: "2026-12-10T10:00:00.000Z" },
        { itemId: asId("c"), status: "queued" as const, updatedAt: "2026-12-10T10:00:09.000Z" },
        { itemId: asId("a"), status: "queued" as const, updatedAt: "2026-12-10T10:00:00.000Z" },
      ];
      expect(
        shouldClearOptimisticQueueOrder(supersededQueued, waitingForStream, supersededQueued),
      ).toBe(true);
    });
  });

  describe("collision detection", () => {
    const queueCol = makeContainer(QUEUE_DROPPABLE_ID, makeRect(0, 0, 300, 600));
    const q1 = makeContainer("q-1", makeRect(12, 60, 276, 100));
    const q2 = makeContainer("q-2", makeRect(12, 172, 276, 100));
    const q3 = makeContainer("q-3", makeRect(12, 284, 276, 100));
    const inProgressCol = makeContainer(IN_PROGRESS_DROPPABLE_ID, makeRect(320, 0, 300, 600));
    const doneCol = makeContainer(DONE_DROPPABLE_ID, makeRect(640, 0, 300, 600));
    const containers = [queueCol, q1, q2, q3, inProgressCol, doneCol];
    const queuedItemIds = new Set(["q-1", "q-2", "q-3"]);

    it("never lets the Queue or Done column wrapper hijack mid-drag queued card reordering", () => {
      // Position the dragged card near the vertical midpoint of the Queue column (y=300),
      // where QUEUE_DROPPABLE_ID's center (150, 300) sits directly underneath.
      const collisions = resolveVibeBoardCollision(
        makeCollisionArgs({
          activeId: "q-1",
          activeKind: "queued",
          pointer: { x: 150, y: 300 },
          collisionRect: makeRect(12, 250, 276, 100),
          containers,
        }),
        { queuedItemIds, canDropToInProgress: true },
      );
      expect(collisions[0]?.id).toBe("q-3");
      expect(collisions.some((entry) => entry.id === QUEUE_DROPPABLE_ID)).toBe(false);
      expect(collisions.some((entry) => entry.id === DONE_DROPPABLE_ID)).toBe(false);
    });

    it("matches In progress when dragging a queued card inside the In progress column", () => {
      const collisions = resolveVibeBoardCollision(
        makeCollisionArgs({
          activeId: "q-2",
          activeKind: "queued",
          pointer: { x: 420, y: 180 },
          collisionRect: makeRect(340, 140, 276, 100),
          containers,
        }),
        { queuedItemIds, canDropToInProgress: true },
      );
      expect(collisions[0]?.id).toBe(IN_PROGRESS_DROPPABLE_ID);
    });

    it("ignores In progress when dropping queued items into In progress is disallowed", () => {
      const collisions = resolveVibeBoardCollision(
        makeCollisionArgs({
          activeId: "q-2",
          activeKind: "queued",
          pointer: { x: 420, y: 180 },
          collisionRect: makeRect(340, 140, 276, 100),
          containers,
        }),
        { queuedItemIds, canDropToInProgress: false },
      );
      expect(collisions.some((entry) => entry.id === IN_PROGRESS_DROPPABLE_ID)).toBe(false);
    });

    it("prefers a specific queued card when dragging an active card onto Queue, and returns empty when released in place", () => {
      const inPlace = resolveVibeBoardCollision(
        makeCollisionArgs({
          activeId: "active-1",
          activeKind: "active",
          pointer: { x: 420, y: 200 },
          collisionRect: makeRect(332, 160, 276, 100),
          containers,
        }),
        { queuedItemIds, canDropToInProgress: false },
      );
      expect(inPlace).toEqual([]);

      const ontoQueuedCard = resolveVibeBoardCollision(
        makeCollisionArgs({
          activeId: "active-1",
          activeKind: "active",
          pointer: { x: 100, y: 200 },
          collisionRect: makeRect(12, 160, 276, 100),
          containers,
        }),
        { queuedItemIds, canDropToInProgress: false },
      );
      expect(ontoQueuedCard[0]?.id).toBe("q-2");

      const ontoEmptyQueueSpace = resolveVibeBoardCollision(
        makeCollisionArgs({
          activeId: "active-1",
          activeKind: "active",
          pointer: { x: 100, y: 500 },
          collisionRect: makeRect(12, 460, 276, 100),
          containers,
        }),
        { queuedItemIds, canDropToInProgress: false },
      );
      expect(ontoEmptyQueueSpace[0]?.id).toBe(QUEUE_DROPPABLE_ID);
    });
  });

  describe("isVibeItemSwappable", () => {
    it("allows working and reviewing items unless they are priority blockers, deploy recovery, or release merges", () => {
      expect(isVibeItemSwappable(makeBoardItem({ itemId: "w", status: "working" }))).toBe(true);
      expect(isVibeItemSwappable(makeBoardItem({ itemId: "r", status: "reviewing" }))).toBe(true);
      expect(isVibeItemSwappable(makeBoardItem({ itemId: "m", status: "merging" }))).toBe(false);
      expect(isVibeItemSwappable(makeBoardItem({ itemId: "q", status: "queued" }))).toBe(false);
      expect(
        isVibeItemSwappable(
          makeBoardItem({ itemId: "mp", status: "working", mergePriority: true }),
        ),
      ).toBe(false);
      expect(
        isVibeItemSwappable(
          makeBoardItem({
            itemId: "rel",
            status: "working",
            releaseApprovedAt: "2026-12-10T10:05:00.000Z",
          }),
        ),
      ).toBe(false);
    });
  });
});
