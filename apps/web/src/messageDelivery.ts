import type { OrchestrationMessage, OrchestrationThreadActivity } from "@t3tools/contracts";
import { VM_AGENT_TASK_MESSAGE_ID_PREFIX } from "@t3tools/shared/automaticMessages";
import { removedHeldMessageIds } from "@t3tools/shared/heldMessages";
import {
  collectPromotedQueuedMessageIds,
  expandDeliveredMessageIds,
  MESSAGE_DELIVERED_ACTIVITY_KIND,
  QUEUED_TURN_PROMOTION_SUCCEEDED_ACTIVITY_KIND,
  type ProviderMessageCapacityWait,
} from "@t3tools/client-runtime/state/queued-turn-promotion";
import { type SlotHold, slotWaitSummary } from "@t3tools/client-runtime/state/slot-wait";

/**
 * Delivery state for a user message, rendered as WhatsApp-style checkmarks.
 *
 * The distinction only matters because a message sent while a turn is running
 * is a *steer*: the provider may admit it to a native prompt queue before the
 * agent loop can act on it. Before this indicator existed there was no way to
 * tell a steer the CLI had accepted from one it had not reached yet.
 *
 * - `pending` — not yet acknowledged by the server (still a local echo).
 * - `sent` — persisted by the orchestrator, but the provider has not accepted it.
 * - `read` — consumed by the provider's active model turn.
 */
export type MessageDeliveryState = "pending" | "sent" | "read";

export { expandDeliveredMessageIds, MESSAGE_DELIVERED_ACTIVITY_KIND };
export const QUEUED_MESSAGES_PROMOTED_ACTIVITY_KIND = QUEUED_TURN_PROMOTION_SUCCEEDED_ACTIVITY_KIND;
/** A queued message handed to the running turn: no longer cancellable. */
export const QUEUED_MESSAGE_STEERED_ACTIVITY_KIND = "provider.queue.steered";
/** The hand-off failed and the message is waiting in the queue again. */
export const QUEUED_MESSAGE_STEER_RETURNED_ACTIVITY_KIND = "provider.queue.steer-returned";

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

/**
 * Collects the ids the provider has confirmed consuming.
 *
 * Deliberately a positive signal: nothing here infers delivery from assistant
 * output, because a running turn keeps producing output from work that predates
 * the steer. Inferring would light the second checkmark while the message was
 * merely waiting in a native queue — the exact failure this indicator exists
 * to make visible.
 */
export function deriveDeliveredMessageIds(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
): ReadonlySet<string> {
  const delivered = new Set<string>();
  for (const activity of activities) {
    if (activity.kind !== MESSAGE_DELIVERED_ACTIVITY_KIND) continue;
    const messageId = asRecord(activity.payload).messageId;
    if (typeof messageId === "string" && messageId.length > 0) {
      delivered.add(messageId);
    }
  }
  return delivered;
}

export function derivePromotedQueuedMessageIds(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
): ReadonlySet<string> {
  return collectPromotedQueuedMessageIds(activities);
}

/**
 * Scheduled task prompts taken back out of the queue because their task did not
 * run. They stay in the chat, but nothing will deliver them any more.
 *
 * The removal activity covers a withdrawal seen live; `queueState` covers one
 * whose activity is older than the loaded ones. `receipted` must be the raw
 * receipts, not the set {@link expandDeliveredMessageIds} widens by send order:
 * only a prompt's own receipt proves the provider got it after all.
 */
export function deriveWithdrawnPromptIds(input: {
  readonly activities: ReadonlyArray<OrchestrationThreadActivity>;
  readonly messages: ReadonlyArray<Pick<OrchestrationMessage, "id" | "queueState">>;
  readonly receipted: ReadonlySet<string>;
}): ReadonlySet<string> {
  const removed = removedHeldMessageIds(input.activities);
  const withdrawn = new Set<string>();
  for (const { id, queueState } of input.messages) {
    if (!id.startsWith(VM_AGENT_TASK_MESSAGE_ID_PREFIX) || input.receipted.has(id)) continue;
    if (queueState === "removed" || removed.has(id)) withdrawn.add(id);
  }
  return withdrawn;
}

/**
 * Resolves the state for a single message.
 *
 * `isOptimistic` means the row is still the client's own echo and the server
 * has not confirmed it, so it cannot yet claim to have been sent.
 */
export function messageDeliveryState(input: {
  readonly isOptimistic: boolean;
  readonly isDelivered: boolean;
}): MessageDeliveryState {
  if (input.isOptimistic) return "pending";
  return input.isDelivered ? "read" : "sent";
}

/**
 * Whether a thread's provider reports delivery at all.
 *
 * Providers without a prompt queue never emit the receipt, and a permanently
 * single check there would read as "nothing is getting through" rather than
 * "this provider does not report". Threads that have never seen a receipt hide
 * the indicator instead of showing a misleading one.
 */
export function threadReportsDelivery(delivered: ReadonlySet<string>): boolean {
  return delivered.size > 0;
}

/**
 * Whether to draw the indicator for a given message at all.
 *
 * A confirmed receipt is always worth showing. An *un*confirmed message is only
 * worth showing while it could still plausibly be in flight — that is, when it
 * is the newest thing the user sent. Without that second condition every
 * message predating this feature would render a single check forever, since no
 * receipt was ever recorded for it, and "sent but never read" is a much more
 * alarming claim than the truth ("we weren't tracking yet").
 */
export function shouldShowDeliveryIndicator(input: {
  readonly isOptimistic: boolean;
  readonly isDelivered: boolean;
  readonly isNewestUserMessage: boolean;
  /** Whether the selected provider emits explicit consumption receipts. */
  readonly providerReportsDelivery?: boolean;
  /**
   * Whether this thread has ever produced a receipt — see
   * {@link threadReportsDelivery}.
   */
  readonly threadReportsDelivery: boolean;
}): boolean {
  // A confirmed receipt is always worth showing.
  if (input.isDelivered) return true;
  // The local echo is authoritative evidence that this client is still
  // handing the message to the server. Showing "Sending…" does not depend on
  // whether the remote server is new enough to emit provider receipts.
  if (input.isOptimistic) return input.isNewestUserMessage;
  // An unconfirmed one is only honest when this provider is known to emit
  // receipts, or this thread has already demonstrated that it does. The
  // provider capability closes the first-message gap: a queued Codex, Claude,
  // or Grok send remains explained even before the thread has produced its first
  // receipt.
  return (
    input.isNewestUserMessage &&
    (input.providerReportsDelivery === true || input.threadReportsDelivery)
  );
}

/**
 * `waitingForCapacity` is the server saying the message is held because the
 * provider already runs as many turns as the scheduler admits at once
 * (`pendingWork.waitingFor`). Without it a held message read "Queued" for as
 * long as the provider stayed full, with nothing to say why.
 */
export function messageDeliveryLabel(
  state: MessageDeliveryState,
  providerName = "provider CLI",
  waitingForCapacity = false,
  capacityWait?: Pick<
    ProviderMessageCapacityWait,
    "queuePosition" | "queueTotal" | "activeCount" | "limit" | "savingUsage"
  > | null,
  slotHold?: SlotHold | null,
): string {
  switch (state) {
    case "pending":
      return "Sending…";
    case "sent":
      if (waitingForCapacity) {
        if (capacityWait?.savingUsage) return "Paused to save usage for your chats";
        if (
          capacityWait?.queuePosition != null &&
          capacityWait.queueTotal != null &&
          capacityWait.queuePosition > 0 &&
          capacityWait.queueTotal > 0
        ) {
          return `Waiting for a free ${providerName} slot (#${capacityWait.queuePosition} of ${capacityWait.queueTotal})`;
        }
        return slotWaitSummary(providerName, slotHold?.wait);
      }
      return `Queued for ${providerName}`;
    case "read":
      return `Received by ${providerName}`;
  }
}

export const PROVIDER_TURN_START_FAILED_ACTIVITY_KIND = "provider.turn.start.failed";

export interface UnsentMessage {
  readonly messageId: string;
  /** The provider's own words for why the turn never started. */
  readonly detail: string;
}

/**
 * The newest user message when its delivery failed for good.
 *
 * A turn-start that fails terminally (a rejected model, a provider switch that
 * could not complete) leaves a message persisted but never sent. Without this
 * it sat on "Queued for X" forever, a claim that it would still go out.
 *
 * Servers from 0.1.645 tag the failure activity with the message id and
 * whether its delivery was cancelled. Older failure activities carry neither,
 * so for them the absence of anything that could still deliver the message
 * decides: no running turn, no queued server work, no receipt, and no reply
 * after it.
 */
export function deriveUnsentMessage(input: {
  readonly activities: ReadonlyArray<OrchestrationThreadActivity>;
  readonly newestUserMessage: { readonly id: string; readonly createdAt: string } | undefined;
  readonly delivered: ReadonlySet<string>;
  /** Taken back for good, so the server would ignore "Send again". */
  readonly withdrawn: ReadonlySet<string>;
  /** A running turn or queued server work could still deliver it. */
  readonly deliveryInFlight: boolean;
  /** The provider replied after the message was sent. */
  readonly answeredAfter: boolean;
}): UnsentMessage | null {
  const message = input.newestUserMessage;
  if (message === undefined || input.deliveryInFlight || input.answeredAfter) return null;
  if (input.delivered.has(message.id) || input.withdrawn.has(message.id)) return null;
  let unsent: UnsentMessage | null = null;
  for (const activity of input.activities) {
    if (activity.kind !== PROVIDER_TURN_START_FAILED_ACTIVITY_KIND) continue;
    if (activity.createdAt < message.createdAt) continue;
    const payload = asRecord(activity.payload);
    const detail =
      typeof payload.detail === "string" && payload.detail.length > 0
        ? payload.detail
        : activity.summary;
    if (typeof payload.messageId !== "string") {
      unsent = { messageId: message.id, detail };
      continue;
    }
    if (payload.messageId !== message.id) continue;
    // A tagged failure that is still being retried supersedes an earlier one.
    unsent = payload.deliveryCancelled === true ? { messageId: message.id, detail } : null;
  }
  return unsent;
}

/**
 * Queued messages currently handed to the running turn.
 *
 * Between the hand-off and the provider's receipt the server has already
 * committed the message, so Cancel and Edit can only fail. A hand-off only
 * holds while the turn it joined is still running: if that turn ends (Stop,
 * completion, a restart) before the agent read the message, the server puts it
 * back in the queue, and so does this. An explicit return (the hand-off itself
 * failed) does the same while the turn runs on.
 */
export function deriveSteeredQueuedMessageIds(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
  runningTurnId: string | null,
): ReadonlySet<string> {
  const steered = new Set<string>();
  if (runningTurnId === null) return steered;
  const handoffs = activities
    .filter(
      (activity) =>
        activity.kind === QUEUED_MESSAGE_STEERED_ACTIVITY_KIND ||
        activity.kind === QUEUED_MESSAGE_STEER_RETURNED_ACTIVITY_KIND,
    )
    .toSorted((left, right) => left.createdAt.localeCompare(right.createdAt));
  for (const activity of handoffs) {
    const messageIds = asRecord(activity.payload).messageIds;
    if (!Array.isArray(messageIds)) continue;
    for (const messageId of messageIds) {
      if (typeof messageId !== "string" || messageId.length === 0) continue;
      if (activity.kind === QUEUED_MESSAGE_STEER_RETURNED_ACTIVITY_KIND) {
        steered.delete(messageId);
      } else if (activity.turnId === runningTurnId) {
        steered.add(messageId);
      }
    }
  }
  return steered;
}
