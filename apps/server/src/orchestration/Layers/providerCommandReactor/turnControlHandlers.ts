import type * as Effect from "effect/Effect";

import type { TurnStartRequestedEvent } from "../ProviderCommandReactor.logic.ts";
import { makeQueuedMessageHandlers } from "./queuedMessageHandlers.ts";
import type { ProviderCommandReactorContext } from "./reactorContext.ts";
import { makeTurnControlUtilities } from "./turnControlUtilities.ts";
import { makeTurnInterruptAndTaskStopHandlers } from "./turnInterruptAndTaskStopHandlers.ts";
import { makeTurnStartHandlers } from "./turnStartHandlers.ts";

export function makeTurnControlHandlers(
  ctx: ProviderCommandReactorContext,
  hooks: {
    readonly enqueueSteerEvent: (event: TurnStartRequestedEvent) => Effect.Effect<void>;
  },
) {
  const utilities = makeTurnControlUtilities(ctx);
  const { processTurnStartRequested } = makeTurnStartHandlers(ctx, utilities, hooks);
  const { processTaskStopRequested, processTurnInterruptRequested } =
    makeTurnInterruptAndTaskStopHandlers(ctx, utilities);
  const {
    enqueueHeldMessageRelease,
    processQueuedMessageSendNowRequested,
    processQueuedTurnPromoteRequested,
    processCapacityQueuePromoteRequested,
  } = makeQueuedMessageHandlers(ctx, utilities, hooks);

  return {
    releaseInterruptedTurnOwnership: utilities.releaseInterruptedTurnOwnership,
    FORCE_SEND_BURST_STALE_MS: utilities.FORCE_SEND_BURST_STALE_MS,
    forceSendBursts: utilities.forceSendBursts,
    isQueueAcceptance: utilities.isQueueAcceptance,
    canJoinForceSendTurn: utilities.canJoinForceSendTurn,
    dispatchingMessages: utilities.dispatchingMessages,
    waitingForBackgroundWorkReason: utilities.waitingForBackgroundWorkReason,
    backgroundTaskInFlight: utilities.backgroundTaskInFlight,
    userSendInterruption: utilities.userSendInterruption,
    replaceProviderTurn: utilities.replaceProviderTurn,
    projectStorageCleanupEligibility: utilities.projectStorageCleanupEligibility,
    projectStorageCleanupCanRun: utilities.projectStorageCleanupCanRun,
    processTurnStartRequested,
    processTaskStopRequested,
    processTurnInterruptRequested,
    enqueueHeldMessageRelease,
    processQueuedMessageSendNowRequested,
    processQueuedTurnPromoteRequested,
    processCapacityQueuePromoteRequested,
  };
}

export type TurnControlHandlers = ReturnType<typeof makeTurnControlHandlers>;
