import type {
  ProviderCommandReactorContext,
  ProviderCommandReactorLiveOptions,
} from "./reactorContext.ts";
import type { TurnControlHandlers } from "./turnControlHandlers.ts";
import { makeRecoverySupervision } from "./recoverySupervision.ts";
import { makeActiveTurnRecovery } from "./activeTurnRecovery.ts";
import { makeContinuationAndAuthResume } from "./continuationAndAuthResume.ts";

export function makeRecoveryWorkHandlers(
  ctx: ProviderCommandReactorContext,
  turnControl: TurnControlHandlers,
  options?: ProviderCommandReactorLiveOptions,
) {
  const supervision = makeRecoverySupervision(ctx, options);
  const activeTurnRecovery = makeActiveTurnRecovery(ctx, turnControl, supervision);
  const continuationAndAuthResume = makeContinuationAndAuthResume(ctx, supervision);

  return {
    ...supervision,
    ...activeTurnRecovery,
    ...continuationAndAuthResume,
  };
}

export type RecoveryWorkHandlers = ReturnType<typeof makeRecoveryWorkHandlers>;
