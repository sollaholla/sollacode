import {
  advanceQueuedTurnPromotionAwaitingProjection,
  beginQueuedTurnPromotionRequest,
  clearQueuedTurnPromotionState,
  evaluateQueuedTurnPromotionOutcome,
  type QueuedTurnPromotionRequest,
  type QueuedTurnPromotionState,
} from "@t3tools/client-runtime/state/queued-turn-promotion";
import { Atom } from "effect/unstable/reactivity";

import { scopedThreadKey } from "../lib/scopedEntities";
import { appAtomRegistry } from "./atom-registry";

export {
  collectDeliveredMessageIds,
  hasQueuedTurnSendNow,
  isQueuedTurnPromotionReadyForDispatch,
  nextQueuedMessageToPromote,
  orderedQueuedTurnPromotionMessageIds,
  QUEUED_MESSAGE_AUTO_PROMOTE_DELAY_MS,
  queuedMessageAutoPromoteDelayMs,
  queuedTurnMessageIds,
  type QueuedTurnPromotionPhase,
  type QueuedTurnPromotionRequest,
  type QueuedTurnPromotionState,
} from "@t3tools/client-runtime/state/queued-turn-promotion";

export const queuedTurnPromotionRequestsAtom = Atom.make<Record<string, QueuedTurnPromotionState>>(
  {},
).pipe(Atom.keepAlive, Atom.withLabel("mobile:thread-queue:promotion-requests"));

export function requestQueuedTurnPromotion(input: QueuedTurnPromotionRequest): void {
  const key = scopedThreadKey(input.environmentId, input.threadId);
  const current = appAtomRegistry.get(queuedTurnPromotionRequestsAtom);
  const next = beginQueuedTurnPromotionRequest(current, key, input);
  if (next !== current) {
    appAtomRegistry.set(queuedTurnPromotionRequestsAtom, next);
  }
}

export function markQueuedTurnPromotionAwaitingProjection(input: QueuedTurnPromotionRequest): void {
  const key = scopedThreadKey(input.environmentId, input.threadId);
  const current = appAtomRegistry.get(queuedTurnPromotionRequestsAtom);
  const next = advanceQueuedTurnPromotionAwaitingProjection(current, key);
  if (next !== current) {
    appAtomRegistry.set(queuedTurnPromotionRequestsAtom, next);
  }
}

export const queuedTurnPromotionOutcome = evaluateQueuedTurnPromotionOutcome;

export function clearQueuedTurnPromotionRequest(input: QueuedTurnPromotionRequest): void {
  const key = scopedThreadKey(input.environmentId, input.threadId);
  const current = appAtomRegistry.get(queuedTurnPromotionRequestsAtom);
  const next = clearQueuedTurnPromotionState(current, key);
  if (next !== current) {
    appAtomRegistry.set(queuedTurnPromotionRequestsAtom, next);
  }
}
