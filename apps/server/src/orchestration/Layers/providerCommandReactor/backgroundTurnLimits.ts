import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import type { ProviderCommandReactorBase } from "./reactorBase.ts";

/**
 * Hands the scheduler the saved limits for automatic turns, now and on every
 * change. Settings that cannot be read leave the limits it already has.
 */
export const followBackgroundTurnLimits = Effect.fn("followBackgroundTurnLimits")(function* (
  ctx: Pick<ProviderCommandReactorBase, "serverSettingsService" | "threadWorkScheduler">,
) {
  // Subscribing first keeps a change made while the snapshot is read.
  const changes = yield* ctx.serverSettingsService.subscribeChanges;
  yield* ctx.serverSettingsService.getSettings.pipe(
    Effect.flatMap((settings) =>
      ctx.threadWorkScheduler.setConcurrencyLimits(settings.backgroundTurnLimits),
    ),
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logWarning("background turn limits could not be read", {
            cause: Cause.pretty(cause),
          }),
    ),
  );
  yield* Stream.runForEach(changes, (settings) =>
    ctx.threadWorkScheduler.setConcurrencyLimits(settings.backgroundTurnLimits),
  ).pipe(Effect.forkScoped);
});
