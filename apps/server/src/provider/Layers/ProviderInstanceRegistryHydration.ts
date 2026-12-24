/**
 * ProviderInstanceRegistryHydration — derive a `ProviderInstanceConfigMap`
 * from `ServerSettings` and keep `ProviderInstanceRegistry` in sync with it.
 *
 * The server still reads two shapes:
 *
 *   1. `settings.providerInstances` — the new driver-agnostic map the
 *      registry expects. Keyed by `ProviderInstanceId`, values are
 *      `ProviderInstanceConfig` envelopes.
 *   2. `settings.providers.<kind>` — the legacy single-instance-per-driver
 *      fields (`providers.codex`, `providers.claudeAgent`, …). These are
 *      the source of truth for every deployment that hasn't been migrated
 *      yet to an explicit `providerInstances` entry.
 *
 * This module bridges (2) into (1) and wires the resulting map into a
 * mutable registry. For every built-in driver whose id is not already
 * present in `providerInstances` (keyed on
 * `defaultInstanceIdForDriver(driverKind)` — literally the driver kind as a
 * routing slug), we synthesize an envelope from the legacy field. The
 * registry decodes both flavours through the same `configSchema` and ends
 * up with one uniform `ProviderInstance` per entry.
 *
 * Explicit `providerInstances` entries always win — users can already
 * override the legacy `providers.<kind>` blob by authoring a
 * `providerInstances.codex` entry with a matching driver, and we don't
 * want the synthesized envelope to silently stomp their config.
 *
 * Hot-reload
 * ----------
 * Subscribe before reading the initial snapshot so updates during driver
 * startup are queued. The same watcher reconciles driver configs and
 * leaves unchanged accounts running.
 *
 * Failures inside the watcher are logged and swallowed so a single bad
 * settings emission cannot kill the registry. Unknown drivers and invalid
 * configs already round-trip through the registry's own "unavailable"
 * shadow bucket.
 *
 * @module provider/Layers/ProviderInstanceRegistryHydration
 */
import { defaultInstanceIdForDriver } from "@t3tools/shared/providerDriver";
import {
  DEFAULT_SHARED_BACKEND_MAX_SUBAGENTS,
  DEFAULT_SHARED_USAGE_BUDGET_CONFIG,
  type ProviderInstanceConfig,
  type ProviderInstanceConfigMap,
  ServerSettings,
  type SharedUsageBudgetConfig,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { makeSharedConversationCheckpointStore } from "../../persistence/Layers/SharedConversationCheckpoints.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { BUILT_IN_DRIVERS, type BuiltInDriversEnv } from "../builtInDrivers.ts";
import { ProviderInstanceRegistry } from "../Services/ProviderInstanceRegistry.ts";
import { ProviderInstanceRegistryMutator } from "../Services/ProviderInstanceRegistryMutator.ts";
import * as Path from "effect/Path";
import * as FileSystem from "effect/FileSystem";
import { ServerConfig } from "../../config.ts";
import { configureSharedUsageLedger } from "../sharedUsageLedger.ts";
import { setSharedBackendMaxSubagents } from "../sharedConversationRegistry.ts";
import { SharedWorkMemory } from "../sharedWorkMemory.ts";
import { makeSharedConversation } from "./sharedConversation.ts";
import { ProviderInstanceRegistryMutableLayer } from "./ProviderInstanceRegistryLive.ts";

/**
 * Synthesize a `ProviderInstanceConfigMap` from a `ServerSettings` snapshot.
 *
 * Strategy:
 *   1. Copy all explicit `settings.providerInstances` entries verbatim.
 *   2. For each built-in driver whose `defaultInstanceIdForDriver(id)` key
 *      is *not* already in the explicit map, synthesize an entry from the
 *      matching legacy `settings.providers.<kind>` blob.
 *
 * The returned map is the input the registry consumes; pure & exported
 * separately so the hydration logic can be exercised by unit tests
 * without layering.
 */
export const deriveProviderInstanceConfigMap = (
  settings: ServerSettings,
): ProviderInstanceConfigMap => {
  const merged: Record<string, ProviderInstanceConfig> = { ...settings.providerInstances };

  for (const driver of BUILT_IN_DRIVERS) {
    const instanceId = defaultInstanceIdForDriver(driver.driverKind);
    if (Object.hasOwn(merged, instanceId)) {
      // Explicit `providerInstances` entry for this slot — user-authored
      // config always wins over the legacy mirror.
      continue;
    }

    // Only built-in drivers have a legacy mirror; the registry's
    // `providers` struct is keyed on the same literal slug as
    // `driverKind`. Access is dynamic (the driver kind is a branded string),
    // but it's constrained to `keyof settings.providers` by the union of
    // built-in driver kinds.
    const legacyKey = driver.driverKind as keyof ServerSettings["providers"];
    const legacyConfig = settings.providers[legacyKey];
    if (legacyConfig === undefined) {
      continue;
    }

    merged[instanceId] = {
      driver: driver.driverKind,
      config: legacyConfig,
    };
  }

  return merged as ProviderInstanceConfigMap;
};

/** Each provider account owns exactly one shared conversation. */
export const ProviderInstanceRegistryHydrationLive: Layer.Layer<
  ProviderInstanceRegistry,
  never,
  BuiltInDriversEnv | ServerSettingsService
> = Layer.unwrap(
  Effect.gen(function* () {
    const serverSettings = yield* ServerSettingsService;
    const changes = yield* serverSettings.subscribeChanges;
    const settings: ServerSettings | undefined = yield* serverSettings.getSettings.pipe(
      Effect.orElseSucceed(() => undefined),
    );
    const initialConfigMap =
      settings === undefined
        ? ({} as ProviderInstanceConfigMap)
        : deriveProviderInstanceConfigMap(settings);

    const path = yield* Path.Path;
    const serverConfig = yield* ServerConfig;
    const attachmentsDir = serverConfig.attachmentsDir;
    const fileSystem = yield* FileSystem.FileSystem;
    const sqlClientOption = yield* Effect.serviceOption(SqlClient.SqlClient);
    const checkpointStore = Option.isSome(sqlClientOption)
      ? makeSharedConversationCheckpointStore(sqlClientOption.value)
      : undefined;
    const root = path.parse(path.resolve(".")).root;
    let currentUsageBudget: SharedUsageBudgetConfig =
      settings?.sharedBackend.usageBudget ?? DEFAULT_SHARED_USAGE_BUDGET_CONFIG;
    let currentMaxSubagents =
      settings?.sharedBackend.maxSubagents ?? DEFAULT_SHARED_BACKEND_MAX_SUBAGENTS;
    setSharedBackendMaxSubagents(currentMaxSubagents);
    const usageLedger = configureSharedUsageLedger({
      persistPath: path.join(serverConfig.stateDir, "shared-usage-ledger.json"),
      getBudgetConfig: () => currentUsageBudget,
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => usageLedger.savePending()));
    const workMemory = new SharedWorkMemory();
    const enabled = serverSettings.getSettings.pipe(
      Effect.map((settings) => settings.chatMode === "shared-backend"),
      Effect.orElseSucceed(() => false),
    );
    const mutableLayer = ProviderInstanceRegistryMutableLayer({
      drivers: BUILT_IN_DRIVERS.map((driver) => ({
        ...driver,
        create: Effect.fn("createProviderInstance")(function* (input) {
          const instance = yield* driver.create(input);
          const adapter = yield* makeSharedConversation(
            instance.adapter,
            instance.instanceId,
            root,
            enabled,
            { attachmentsDir, fileSystem, path },
            {
              usageLedger,
              checkpointStore,
              workMemory,
              getMaxSubagents: () => currentMaxSubagents,
              accountSnapshot: instance.snapshot.getSnapshot,
            },
          );
          return { ...instance, adapter };
        }),
      })),
      configMap: initialConfigMap,
    });

    const watcher = Layer.effectDiscard(
      Effect.gen(function* () {
        const mutator = yield* ProviderInstanceRegistryMutator;
        yield* changes.pipe(
          Stream.runForEach((next) =>
            Effect.gen(function* () {
              currentUsageBudget =
                next.sharedBackend.usageBudget ?? DEFAULT_SHARED_USAGE_BUDGET_CONFIG;
              currentMaxSubagents = next.sharedBackend.maxSubagents;
              setSharedBackendMaxSubagents(currentMaxSubagents);
              yield* mutator
                .reconcile(deriveProviderInstanceConfigMap(next))
                .pipe(
                  Effect.catchCause((cause) =>
                    Effect.logError("ProviderInstanceRegistry reconcile failed", cause),
                  ),
                );
            }),
          ),
          Effect.forkScoped,
        );
      }),
    );
    return watcher.pipe(Layer.provideMerge(mutableLayer));
  }),
) as Layer.Layer<ProviderInstanceRegistry, never, BuiltInDriversEnv | ServerSettingsService>;
