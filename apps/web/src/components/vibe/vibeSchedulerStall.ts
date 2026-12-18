import type { VibeItem, VibeReleaseId, VibeSchedulerStall } from "@t3tools/contracts";

/** What the reader's board holds, so a stalled step on it can be named. */
export interface VibeSchedulerStallBoard {
  readonly items: ReadonlyArray<Pick<VibeItem, "itemId" | "title">>;
  readonly releaseIds: ReadonlySet<VibeReleaseId>;
}

/**
 * Names the work a stalled scheduler step was doing, for a banner. Pass the
 * board being shown, or `null` where there is none (the overview). Work from
 * another board is named only generically, since its title belongs there.
 */
export function vibeSchedulerStallSubject(
  stall: VibeSchedulerStall,
  board: VibeSchedulerStallBoard | null,
): string {
  switch (stall.phase) {
    case "item": {
      if (board === null) return "an item";
      const item = stall.itemId
        ? board.items.find((entry) => entry.itemId === stall.itemId)
        : undefined;
      return item ? `“${item.title}”` : "an item on another board";
    }
    case "deploy":
      if (board === null) return "a deploy";
      return stall.releaseId && board.releaseIds.has(stall.releaseId)
        ? "a deploy of this board"
        : "a deploy on another board";
    case "load":
      return "reading the boards";
    case "needs-you":
      return "rechecking items that need you";
    case "claim":
      return "starting queued items";
    case "settle":
      return "tidying finished chats";
  }
}
