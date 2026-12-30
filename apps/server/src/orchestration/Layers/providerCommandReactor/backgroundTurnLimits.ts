import { ProviderInstanceId, type ServerProvider, type ServerSettings } from "@t3tools/contracts";
import { sharedProviderSelection } from "@t3tools/shared/serverSettings";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import type { SharedTurnLimits } from "../../Services/ThreadWorkScheduler.ts";
import type { ProviderCommandReactorBase } from "./reactorBase.ts";

/** Use dispatch's account selection. A saved account with no shared route runs normally. */
export function sharedTurnLimits(
  settings: ServerSettings,
  providers: readonly ServerProvider[],
): SharedTurnLimits | null {
  if (settings.chatMode !== "shared-backend") return null;
  const ids = new Set([
    ...Object.keys(settings.providerInstances),
    ...Object.keys(settings.sharedBackend.providerSelections ?? {}),
  ]);
  for (const provider of providers) {
    ids.add(provider.instanceId);
    ids.add(provider.driver);
  }
  const routes = new Map<ProviderInstanceId, ProviderInstanceId>();
  for (const id of ids) {
    const assigned = ProviderInstanceId.make(id);
    const shared = sharedProviderSelection(settings, assigned, providers);
    if (shared) routes.set(assigned, shared.instanceId);
  }
  return { perProvider: settings.backgroundTurnLimits.perProvider, providers: routes };
}

export const followBackgroundTurnLimits = Effect.fn("followBackgroundTurnLimits")(function* (
  ctx: Pick<
    ProviderCommandReactorBase,
    "serverSettingsService" | "providerRegistry" | "threadWorkScheduler"
  >,
) {
  // Subscribe before reading either snapshot so changes during startup are retained.
  const changes = yield* ctx.serverSettingsService.subscribeChanges;
  const providerChanges = yield* ctx.providerRegistry.subscribeChanges;
  let providers = yield* ctx.providerRegistry.getProviders;
  let settings = yield* ctx.serverSettingsService.getSettings.pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logWarning("background turn limits could not be read", {
            cause: Cause.pretty(cause),
          }).pipe(Effect.as(undefined)),
    ),
  );
  const apply = () =>
    settings
      ? ctx.threadWorkScheduler.setConcurrencyLimits(sharedTurnLimits(settings, providers))
      : Effect.void;
  yield* apply();
  yield* Stream.merge(
    changes.pipe(Stream.map((settings) => ({ settings }))),
    providerChanges.pipe(Stream.map((providers) => ({ providers }))),
  ).pipe(
    Stream.runForEach((change) => {
      if ("settings" in change) settings = change.settings;
      else {
        providers = change.providers;
        if (settings?.chatMode !== "shared-backend") return Effect.void;
      }
      return apply();
    }),
    Effect.forkScoped,
  );
});
