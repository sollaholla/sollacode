import { isVibeUsagePaused } from "@t3tools/client-runtime/state/vibe-model-switch";
import {
  VIBE_MAX_TAGS_PER_ITEM,
  type ModelSelection,
  type VibeItem,
  type VibeItemId,
  type VibeItemPriority,
  type VibeItemSchedule,
  type VibeItemType,
  type VibeItemUpdateInput,
  type VibeTag,
} from "@t3tools/contracts";
import {
  isKnownVibeItemStatus,
  isVibeContained,
  normalizeVibeHumanTags,
  vibeItemCanRequeue,
  vibeItemCanReset,
  vibeItemHoldsAgentSlot,
} from "@t3tools/shared/vibe";

/** The lanes whose tickets can be selected together. */
export type VibeBulkLane = "queue" | "needs-you" | "done";

export type VibeBulkAction =
  | { readonly kind: "priority"; readonly priority: VibeItemPriority | null }
  | { readonly kind: "type"; readonly itemType: VibeItemType | null }
  | {
      readonly kind: "tags";
      readonly add: ReadonlyArray<VibeTag>;
      readonly remove: ReadonlyArray<VibeTag>;
    }
  | { readonly kind: "fast-mode"; readonly fastMode: boolean | null }
  | { readonly kind: "skip-review"; readonly on: boolean }
  | { readonly kind: "priority-allocation"; readonly on: boolean }
  | { readonly kind: "set-schedule"; readonly schedule: VibeItemSchedule }
  | { readonly kind: "pause-schedule" }
  | { readonly kind: "resume-schedule" }
  | { readonly kind: "clear-schedule" }
  | { readonly kind: "move"; readonly to: "top" | "bottom" }
  | {
      /** Moves the role each ticket ran out of usage on, whichever role that is. */
      readonly kind: "switch-model";
      readonly modelSelection: ModelSelection;
      /** The choice in words, such as "Claude 2 · Opus". */
      readonly label: string;
    }
  | { readonly kind: "requeue" }
  | { readonly kind: "reset" }
  | { readonly kind: "delete" };

export type VibeBulkActionKind = VibeBulkAction["kind"];

export interface VibeBulkFailure {
  readonly itemId: VibeItemId;
  readonly title: string;
  readonly message: string;
}

/**
 * The selection after one ticket was toggled. With `range`, every ticket between the last toggled
 * one and this one takes this ticket's new state. `order` is the lane as shown, so a range also
 * covers cards that are not on screen or not mounted yet.
 */
export function toggleVibeBulkSelection(input: {
  readonly order: ReadonlyArray<VibeItemId>;
  readonly selected: ReadonlySet<VibeItemId>;
  readonly itemId: VibeItemId;
  readonly anchorId: VibeItemId | null;
  readonly range: boolean;
}): ReadonlySet<VibeItemId> {
  const { order, selected, itemId, anchorId } = input;
  const target = order.indexOf(itemId);
  if (target === -1) return selected;
  const anchor = input.range && anchorId !== null ? order.indexOf(anchorId) : -1;
  const from = anchor === -1 ? target : Math.min(anchor, target);
  const to = anchor === -1 ? target : Math.max(anchor, target);
  const next = new Set(selected);
  const select = !selected.has(itemId);
  for (const id of order.slice(from, to + 1)) {
    if (select) next.add(id);
    else next.delete(id);
  }
  return next;
}

/**
 * Why a ticket is left out of a bulk action, or `null` when it takes part. The server still has
 * the last word: what it refuses is reported per ticket.
 */
export function vibeBulkRefusal(
  kind: VibeBulkActionKind,
  item: VibeItem,
  heldDeployItemIds?: ReadonlySet<VibeItemId>,
): string | null {
  switch (kind) {
    case "skip-review":
      return item.status === "merging" || item.status === "done"
        ? "it is already merging or done"
        : null;
    case "set-schedule":
      return isVibeContained(item) ? "its work is contained in another ticket" : null;
    case "pause-schedule":
      return item.schedule == null || item.schedule.enabled === false
        ? "it has no running schedule"
        : null;
    case "resume-schedule":
      return item.schedule?.enabled === false ? null : "it has no paused schedule";
    case "clear-schedule":
      return item.schedule == null ? "it has no schedule" : null;
    case "move":
      return item.status === "queued" ? null : "it is not in the queue";
    case "switch-model":
      return isVibeUsagePaused(item) ? null : "it is not out of usage";
    case "requeue":
      return vibeItemCanRequeue(item) ? null : "it needs an answer or a retry in its details";
    case "reset":
      return vibeItemCanReset(item) ? null : "it has no worktree to reset";
    case "delete":
      if (!isKnownVibeItemStatus(item.status) || vibeItemHoldsAgentSlot(item.status)) {
        return "it is being worked on or merged";
      }
      return heldDeployItemIds?.has(item.itemId)
        ? "it holds a failed deploy, so delete it from its details"
        : null;
    default:
      return null;
  }
}

const sameTags = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) =>
  left.length === right.length && left.every((tag, index) => tag === right[index]);

type VibeBulkUpdate =
  /** `null` when the ticket already looks like that, so nothing has to be sent. */
  { readonly patch: Omit<VibeItemUpdateInput, "itemId"> | null } | { readonly error: string };

/**
 * What one ticket's edit sends, or `null` for an action that is not an edit. Tags are saved as a
 * whole list, so `item` should be the ticket as it is right before sending.
 */
export function vibeBulkUpdate(
  action: VibeBulkAction,
  item: VibeItem,
  allowedTags: ReadonlyArray<string> | null | undefined,
): VibeBulkUpdate | null {
  switch (action.kind) {
    case "priority":
      return {
        patch: (item.priority ?? null) === action.priority ? null : { priority: action.priority },
      };
    case "type":
      return {
        patch: (item.itemType ?? null) === action.itemType ? null : { itemType: action.itemType },
      };
    case "fast-mode":
      return {
        patch: (item.fastMode ?? null) === action.fastMode ? null : { fastMode: action.fastMode },
      };
    case "skip-review":
      return {
        patch: (item.skipReview === true) === action.on ? null : { skipReview: action.on },
      };
    case "priority-allocation":
      return {
        patch:
          (item.priorityResourceAllocation === true) === action.on
            ? null
            : { priorityResourceAllocation: action.on },
      };
    case "tags": {
      const current = item.tags ?? [];
      const removed = new Set(action.remove.map((tag) => tag.toLowerCase()));
      const kept = current.filter((tag) => !removed.has(tag.toLowerCase()));
      const present = new Set(kept.map((tag) => tag.toLowerCase()));
      const wanted = [...kept, ...action.add.filter((tag) => !present.has(tag.toLowerCase()))];
      if (wanted.length > VIBE_MAX_TAGS_PER_ITEM && wanted.length > current.length) {
        return {
          error: `It would have ${wanted.length} tags, and a ticket can have ${VIBE_MAX_TAGS_PER_ITEM}. Nothing was changed.`,
        };
      }
      const tags = normalizeVibeHumanTags(wanted, allowedTags);
      return { patch: sameTags(tags, current) ? null : { tags } };
    }
    case "set-schedule":
      return { patch: { schedule: action.schedule } };
    case "pause-schedule":
    case "resume-schedule":
      return {
        patch: item.schedule
          ? { schedule: { ...item.schedule, enabled: action.kind === "resume-schedule" } }
          : null,
      };
    case "clear-schedule":
      return { patch: item.schedule == null ? null : { schedule: null } };
    default:
      return null;
  }
}

/**
 * The tickets to move, in the order to move them, and the one they all go in front of (`null` for
 * the end of the queue). Moved one after another, the selected tickets end up together and keep
 * their order. `queue` is the whole queue, also what a filter hides, so top means the real top.
 */
export function planVibeBulkMove(
  queue: ReadonlyArray<VibeItemId>,
  selected: ReadonlySet<VibeItemId>,
  to: "top" | "bottom",
): { readonly itemIds: ReadonlyArray<VibeItemId>; readonly beforeItemId: VibeItemId | null } {
  if (to === "top") {
    const first = queue.findIndex((id) => !selected.has(id));
    if (first === -1) return { itemIds: [], beforeItemId: null };
    return {
      itemIds: queue.slice(first).filter((id) => selected.has(id)),
      beforeItemId: queue[first]!,
    };
  }
  const last = queue.findLastIndex((id) => !selected.has(id));
  return {
    itemIds: queue.slice(0, Math.max(0, last)).filter((id) => selected.has(id)),
    // Selected tickets already at the end stay there, behind the ones that join them.
    beforeItemId: queue[last + 1] ?? null,
  };
}

/** Where a tag stands across the selected tickets. */
export type VibeBulkTagState = "all" | "some" | "none";

export interface VibeBulkTag {
  readonly tag: VibeTag;
  readonly state: VibeBulkTagState;
  /** How many of the selected tickets have it. */
  readonly count: number;
}

/** Every tag the selected tickets have or could get: the board's own first, then the others. */
export function vibeBulkTags(
  items: ReadonlyArray<Pick<VibeItem, "tags">>,
  allowedTags: ReadonlyArray<VibeTag>,
): ReadonlyArray<VibeBulkTag> {
  const counts = new Map<string, { readonly tag: VibeTag; count: number }>(
    allowedTags.map((tag) => [tag.toLowerCase(), { tag, count: 0 }]),
  );
  for (const item of items) {
    for (const [key, tag] of new Map((item.tags ?? []).map((tag) => [tag.toLowerCase(), tag]))) {
      const entry = counts.get(key);
      if (entry) entry.count += 1;
      else counts.set(key, { tag, count: 1 });
    }
  }
  return [...counts.values()].map(({ tag, count }) => ({
    tag,
    count,
    state: count === 0 ? "none" : count === items.length ? "all" : "some",
  }));
}

/**
 * How many commands may be on their way at once. Moves, switches, requeues and resets go one by
 * one: the first three decide the order of the queue, and a reset removes a Git worktree.
 */
export const vibeBulkConcurrency = (kind: VibeBulkActionKind): number =>
  kind === "move" || kind === "switch-model" || kind === "requeue" || kind === "reset" ? 1 : 4;

/**
 * Runs `run` for every item, at most `concurrency` at a time, and returns what failed in the order
 * of `items`. `run` answers with why it failed, or `null`. One failure never stops the others.
 * `lastFirst` starts at the end, for work that puts each item in front of the one before it.
 */
export async function runVibeBulk<T>(input: {
  readonly items: ReadonlyArray<T>;
  readonly concurrency: number;
  readonly lastFirst?: boolean;
  readonly run: (item: T) => Promise<string | null>;
  readonly onSettled?: (settled: number) => void;
}): Promise<ReadonlyArray<{ readonly item: T; readonly message: string }>> {
  const { items, run, onSettled } = input;
  const messages = new Map<number, string>();
  let next = 0;
  let settled = 0;
  const work = async () => {
    while (next < items.length) {
      const index = input.lastFirst ? items.length - 1 - next : next;
      next += 1;
      const message = await run(items[index]!).catch((cause: unknown) =>
        cause instanceof Error && cause.message ? cause.message : String(cause),
      );
      if (message !== null) messages.set(index, message);
      settled += 1;
      onSettled?.(settled);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(Math.max(1, input.concurrency), items.length) }, work),
  );
  return items.flatMap((item, index) => {
    const message = messages.get(index);
    return message === undefined ? [] : [{ item, message }];
  });
}

export const ticketCount = (count: number): string =>
  `${count.toLocaleString()} ${count === 1 ? "ticket" : "tickets"}`;

const MOVE_DONE = { top: "Moved to the top of the queue", bottom: "Moved to the end of the queue" };

/** What a bulk action did, for `count` tickets: "Priority set on 3 tickets". */
export function vibeBulkDoneLabel(action: VibeBulkAction, count: number): string {
  const tickets = ticketCount(count);
  switch (action.kind) {
    case "priority":
      return `Priority set on ${tickets}`;
    case "type":
      return `Type set on ${tickets}`;
    case "tags":
      return `Tags updated on ${tickets}`;
    case "fast-mode":
      return `Fast mode set on ${tickets}`;
    case "skip-review":
      return `Skip review turned ${action.on ? "on" : "off"} for ${tickets}`;
    case "priority-allocation":
      return `Priority resource allocation turned ${action.on ? "on" : "off"} for ${tickets}`;
    case "set-schedule":
      return `Schedule set on ${tickets}`;
    case "pause-schedule":
      return `Schedule paused on ${tickets}`;
    case "resume-schedule":
      return `Schedule resumed on ${tickets}`;
    case "clear-schedule":
      return `Schedule cleared on ${tickets}`;
    case "move":
      return `${MOVE_DONE[action.to]}: ${tickets}`;
    case "switch-model":
      return `Switched ${tickets} to ${action.label}`;
    case "requeue":
      return `Moved to the end of the queue: ${tickets}`;
    case "reset":
      return `Reset ${tickets}`;
    case "delete":
      return `Deleted ${tickets}`;
  }
}

const PROGRESS_VERB: Readonly<Partial<Record<VibeBulkActionKind, string>>> = {
  move: "Moving",
  "switch-model": "Switching",
  requeue: "Moving",
  reset: "Resetting",
  delete: "Deleting",
};

export const vibeBulkProgressLabel = (progress: {
  readonly kind: VibeBulkActionKind;
  readonly settled: number;
  readonly total: number;
}): string =>
  `${PROGRESS_VERB[progress.kind] ?? "Updating"} ${progress.settled} of ${progress.total}…`;
