// @effect-diagnostics globalDate:off - Pure UI helper accepts an injectable nowMs parameter with a Date.now() default.
import {
  type OrchestrationThreadSlotWait,
  PENDING_WORK_WAITING_FOR_PROVIDER_CAPACITY,
} from "@t3tools/contracts";

import { isThreadWorking } from "./threadActivity.ts";

/**
 * A chat whose next turn is held by the server's own concurrency limits. Not to
 * be confused with the Shared Backend's account queue
 * (`providerMessageCapacityWait`), which has a position in a line.
 */
export interface SlotHold {
  /** Which limit and who fills it; null from a server that does not say. */
  readonly wait: OrchestrationThreadSlotWait | null;
}

/** What every list calls a chat that waits for a slot. */
export const WAITING_FOR_SLOT_LABEL = "Waiting for slot";

type SlotWaitThread = Omit<Parameters<typeof isThreadWorking>[0], "pendingWork"> & {
  readonly pendingWork?:
    | { readonly state: string; readonly waitingFor?: string | undefined }
    | null
    | undefined;
};

/**
 * The chat does nothing except wait for a provider slot. A turn or background
 * tasks still running in it make it a working chat, whatever is queued behind.
 */
export function isThreadWaitingForSlot(
  thread: SlotWaitThread,
  nowMs: number = Date.now(),
): boolean {
  return (
    thread.pendingWork?.state === "pending" &&
    thread.pendingWork.waitingFor === PENDING_WORK_WAITING_FOR_PROVIDER_CAPACITY &&
    !isThreadWorking({ ...thread, pendingWork: null }, nowMs)
  );
}

/** The short form, for the label under a message. */
export function slotWaitSummary(
  providerName: string,
  wait: Pick<OrchestrationThreadSlotWait, "scope"> | null | undefined,
): string {
  // A free slot on this provider would not help while all of them share a limit.
  return wait?.scope === "global"
    ? "Waiting for a free slot"
    : `Waiting for a free ${providerName} slot`;
}

/**
 * The chat's status line. It gives the limit and not a count such as "7/6":
 * messages people send start past the limit, so more turns than that can run.
 */
export function slotWaitLabel(
  providerName: string,
  wait: Pick<OrchestrationThreadSlotWait, "scope" | "limit"> | null | undefined,
): string {
  const summary = slotWaitSummary(providerName, wait);
  switch (wait?.scope) {
    case "provider":
      return `${summary} · limit of ${wait.limit} reached`;
    case "global":
      return `${summary} · limit of ${wait.limit} across all providers reached`;
    default:
      return summary;
  }
}

/** How many chats hold a slot beyond the ones the server named. */
export function unnamedSlotHolderCount(
  wait: Pick<OrchestrationThreadSlotWait, "holderCount" | "holderThreadIds">,
): number {
  return Math.max(0, wait.holderCount - wait.holderThreadIds.length);
}

/** Whether two reports of a wait say the same, so an unchanged one redraws nothing. */
export function sameSlotWait(
  left: OrchestrationThreadSlotWait | undefined,
  right: OrchestrationThreadSlotWait | undefined,
): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined) return false;
  return (
    left.scope === right.scope &&
    left.limit === right.limit &&
    left.holderCount === right.holderCount &&
    left.providerInstanceId === right.providerInstanceId &&
    left.holderThreadIds.length === right.holderThreadIds.length &&
    left.holderThreadIds.every((threadId, index) => threadId === right.holderThreadIds[index])
  );
}
