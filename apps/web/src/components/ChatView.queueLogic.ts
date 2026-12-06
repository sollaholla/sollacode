import type { ProviderDriverKind } from "@t3tools/contracts";
import type {
  ConnectionTargetKind,
  EnvironmentConnectionPhase,
} from "@t3tools/client-runtime/connection";
import {
  QUEUED_MESSAGE_PROMOTION_STALE_MS,
  resolveQueuedTurnPromotionOutcome,
  type QueuedTurnPromotionOutcome,
} from "@t3tools/client-runtime/state/queued-turn-promotion";
import type { ChatMessage, SessionPhase, Thread } from "../types";

export {
  QUEUED_MESSAGE_AUTO_PROMOTE_DELAY_MS,
  QUEUED_MESSAGE_PROMOTION_STALE_MS,
  nextQueuedMessageToPromote,
  queuedMessageAutoPromoteDelayMs,
} from "@t3tools/client-runtime/state/queued-turn-promotion";

export function canQueueLocalMessageDuringReconnect(input: {
  readonly targetKind: ConnectionTargetKind | null;
  readonly phase: EnvironmentConnectionPhase;
  readonly threadDetailLoaded: boolean;
}): boolean {
  return input.targetKind !== null && input.phase !== "connected" && input.threadDetailLoaded;
}

export type QueuedMessagePromotionPhase = "requesting" | "awaiting-projection";
export interface QueuedMessagePromotionState {
  readonly phase: QueuedMessagePromotionPhase;
  readonly messageIds: ReadonlyArray<string>;
  readonly requestId: string;
  readonly startedAtMs: number;
}
export type QueuedMessagePromotionPhases = Readonly<Record<string, QueuedMessagePromotionState>>;

export function deriveQueuedGrokMessageIds(input: {
  readonly activeSessionProviderDriver: ProviderDriverKind | null | undefined;
  readonly phase: SessionPhase;
  readonly messages: ReadonlyArray<
    Pick<ChatMessage, "id" | "role" | "turnId" | "createdAt" | "voiceTranscript">
  >;
  readonly activeWorkStartedAt: string | null;
  readonly promotedMessageIds: ReadonlySet<string>;
  readonly pendingMessageIds: ReadonlySet<string>;
  readonly deliveredMessageIds: ReadonlySet<string>;
}): ReadonlyArray<ChatMessage["id"]> {
  if (input.activeSessionProviderDriver !== "grok" || input.phase !== "running") return [];
  return input.messages
    .filter(
      (message) =>
        message.role === "user" &&
        message.voiceTranscript !== true &&
        message.turnId === null &&
        (input.activeWorkStartedAt === null || message.createdAt > input.activeWorkStartedAt) &&
        !input.promotedMessageIds.has(message.id) &&
        !input.pendingMessageIds.has(message.id) &&
        !input.deliveredMessageIds.has(message.id),
    )
    .map((message) => message.id);
}

/**
 * The server refuses to cancel or edit a queued message it has already handed
 * to the running turn. Say that, rather than the orchestration invariant text.
 */
export function describeQueuedMessageActionError(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  if (message.includes("already being sent or has been delivered")) {
    return "The agent already has this message, so it can't be cancelled or edited now.";
  }
  return message || "Could not update queued message.";
}

/**
 * Whether a held (queued) message still owes a delivery.
 *
 * The two id sets come from thread activities, which arrive live and settle a
 * message the moment it is removed or delivered — so a receipt, when there is
 * one, is the freshest answer and wins. A snapshot only carries the newest 200
 * activities though, so on a busy thread every `queue.message-removed` /
 * `provider.queue.promoted` / `message.delivered` receipt ages out of it, and
 * a message cancelled hours ago used to come back to the queue panel on the
 * next reload with no way to dismiss it — server-side there was nothing left
 * to cancel. `queued` is the server reading that answer off the durable work
 * obligation, which does not age; absent, assume the message is still waiting.
 */
export function isHeldMessageStillQueued(input: {
  readonly message: Pick<ChatMessage, "id" | "queueState">;
  readonly removedMessageIds: ReadonlySet<string>;
  readonly settledMessageIds: ReadonlySet<string>;
}): boolean {
  if (
    input.removedMessageIds.has(input.message.id) ||
    input.settledMessageIds.has(input.message.id)
  ) {
    return false;
  }
  return (input.message.queueState ?? "queued") === "queued";
}

/**
 * Whether a held message actually reached the provider, and so belongs in the
 * timeline like any other message.
 *
 * The counterpart to {@link isHeldMessageStillQueued}, and the reason the
 * server sends three states rather than a flag: a cancelled message and a
 * delivered one are both done queueing, but only one of them was ever sent.
 * Reading "not queued" as "show it" would have put every cancelled message
 * into the transcript as though it had gone out.
 */
export function wasHeldMessageDelivered(input: {
  readonly message: Pick<ChatMessage, "id" | "queueState">;
  readonly deliveredMessageIds: ReadonlySet<string>;
}): boolean {
  if (input.deliveredMessageIds.has(input.message.id)) return true;
  return input.message.queueState === "delivered";
}

function setQueuedMessagePromotionPhase(input: {
  phasesRef: { current: QueuedMessagePromotionPhases };
  setPhases: (phases: QueuedMessagePromotionPhases) => void;
  threadKey: string;
  state: QueuedMessagePromotionState | null;
}): void {
  const phases = { ...input.phasesRef.current };
  if (input.state === null) {
    delete phases[input.threadKey];
  } else {
    phases[input.threadKey] = input.state;
  }
  input.phasesRef.current = phases;
  input.setPhases(phases);
}

export async function runQueuedMessagePromotion(input: {
  phasesRef: { current: QueuedMessagePromotionPhases };
  setPhases: (phases: QueuedMessagePromotionPhases) => void;
  threadKey: string;
  messageIds: ReadonlyArray<string>;
  requestId: string;
  promote: () => Promise<boolean>;
  onStart: () => void;
  onSuccess: () => void;
  onError: (error: unknown) => void;
}): Promise<boolean> {
  if (input.phasesRef.current[input.threadKey] !== undefined) return false;

  const startedAtMs = Date.now();
  setQueuedMessagePromotionPhase({
    ...input,
    state: {
      phase: "requesting",
      messageIds: input.messageIds,
      requestId: input.requestId,
      startedAtMs,
    },
  });
  input.onStart();
  const isCurrentRequest = () =>
    input.phasesRef.current[input.threadKey]?.requestId === input.requestId;
  try {
    const accepted = await input.promote();
    if (!isCurrentRequest()) return true;
    if (!accepted) {
      setQueuedMessagePromotionPhase({ ...input, state: null });
      return true;
    }
    setQueuedMessagePromotionPhase({
      ...input,
      state: {
        phase: "awaiting-projection",
        messageIds: input.messageIds,
        requestId: input.requestId,
        startedAtMs,
      },
    });
    input.onSuccess();
    return true;
  } catch (error) {
    if (!isCurrentRequest()) return true;
    input.onError(error);
    setQueuedMessagePromotionPhase({ ...input, state: null });
    return true;
  }
}

export function expireStaleQueuedMessagePromotion(input: {
  phasesRef: { current: QueuedMessagePromotionPhases };
  setPhases: (phases: QueuedMessagePromotionPhases) => void;
  threadKey: string;
  nowMs: number;
}): QueuedTurnPromotionOutcome | null {
  const state = input.phasesRef.current[input.threadKey];
  if (state === undefined) return null;
  if (input.nowMs - state.startedAtMs < QUEUED_MESSAGE_PROMOTION_STALE_MS) return null;
  setQueuedMessagePromotionPhase({ ...input, state: null });
  return {
    status: "failed",
    detail: "Sending queued messages timed out. They will retry automatically.",
  };
}

export function settleQueuedMessagePromotion(input: {
  phasesRef: { current: QueuedMessagePromotionPhases };
  setPhases: (phases: QueuedMessagePromotionPhases) => void;
  threadKey: string;
  activities: Thread["activities"];
}): QueuedTurnPromotionOutcome | null {
  const state = input.phasesRef.current[input.threadKey];
  if (state?.phase !== "awaiting-projection") return null;
  const outcome = resolveQueuedTurnPromotionOutcome({
    activities: input.activities,
    expectedMessageIds: state.messageIds,
    requestId: state.requestId,
  });
  if (outcome === null) return null;
  setQueuedMessagePromotionPhase({ ...input, state: null });
  return outcome;
}
