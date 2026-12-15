import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderInstanceId,
  type ServerSettings,
  type SharedBackendStatusSnapshot,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerSettingsModule from "../../serverSettings.ts";
import { SharedBackendServiceLive } from "./SharedBackendService.ts";
import { SharedBackendService } from "../Services/SharedBackendService.ts";

const makeTestLayer = () => {
  const settingsLayer = ServerSettingsModule.layer.pipe(
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provideMerge(
      Layer.fresh(
        ServerConfig.layerTest(process.cwd(), {
          prefix: "t3-shared-backend-service-",
        }),
      ),
    ),
  );
  return SharedBackendServiceLive.pipe(
    Layer.provideMerge(settingsLayer),
    Layer.provideMerge(NodeServices.layer),
  );
};

describe("SharedBackendServiceLive", () => {
  it.effect(
    "returns current status, persists global and per-instance concurrency updates, and notifies subscribers",
    () =>
      Effect.gen(function* () {
        const sharedBackend = yield* SharedBackendService;
        const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
        const agyId = ProviderInstanceId.make("antigravity");

        const initial = yield* sharedBackend.getStatus;
        expect(initial.chatMode).toBe("standard");
        expect(initial.pools).toEqual([]);
        expect(initial.threads).toEqual([]);

        // Seed an instance modelSelection so we verify setConcurrency preserves it.
        yield* serverSettings.updateSettings({
          chatMode: "shared-backend",
          sharedBackend: {
            instances: {
              [agyId]: {
                modelSelection: {
                  instanceId: agyId,
                  model: "gemini-4-neon",
                },
              },
            },
          },
        });

        const sub = yield* sharedBackend.subscribe;
        expect(sub.latest.chatMode).toBe("shared-backend");

        const collectedFiber = yield* sub.changes.pipe(
          Stream.take(3),
          Stream.runCollect,
          Effect.forkScoped,
        );

        // 1. Update global maxActiveThreads
        const afterGlobal = yield* sharedBackend.setConcurrency({ maxActiveThreads: 8 });
        expect(afterGlobal.chatMode).toBe("shared-backend");

        // 2. Update per-instance override without clobbering modelSelection
        yield* sharedBackend.setConcurrency({ instanceId: agyId, maxActiveThreads: 12 });
        const settingsAfterInstance = yield* serverSettings.getSettings;
        expect(settingsAfterInstance.sharedBackend.maxActiveThreads).toBe(8);
        expect(settingsAfterInstance.sharedBackend.instances[agyId]).toEqual({
          modelSelection: {
            instanceId: agyId,
            model: "gemini-4-neon",
          },
          maxActiveThreads: 12,
        });

        // 3. Clear per-instance override with null
        yield* sharedBackend.setConcurrency({ instanceId: agyId, maxActiveThreads: null });
        const settingsAfterClear = yield* serverSettings.getSettings;
        expect(settingsAfterClear.sharedBackend.instances[agyId]).toEqual({
          modelSelection: {
            instanceId: agyId,
            model: "gemini-4-neon",
          },
          maxActiveThreads: null,
        });

        const updates: ReadonlyArray<SharedBackendStatusSnapshot> =
          yield* Fiber.join(collectedFiber);
        expect(updates).toHaveLength(3);
        expect(updates.every((snapshot) => snapshot.chatMode === "shared-backend")).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(makeTestLayer())),
  );

  it.effect(
    "notifies subscribers when chatMode changes via ServerSettingsService and handles rotate/stop gracefully",
    () =>
      Effect.gen(function* () {
        const sharedBackend = yield* SharedBackendService;
        const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
        const agyId = ProviderInstanceId.make("antigravity");

        const sub = yield* sharedBackend.subscribe;
        expect(sub.latest.chatMode).toBe("standard");

        const nextUpdateFiber = yield* sub.changes.pipe(
          Stream.take(1),
          Stream.runCollect,
          Effect.forkScoped,
        );

        yield* serverSettings.updateSettings({ chatMode: "shared-backend" });
        const [chatModeUpdate] = yield* Fiber.join(nextUpdateFiber);
        expect(chatModeUpdate?.chatMode).toBe("shared-backend");

        const rotated = yield* sharedBackend.rotatePool({
          instanceId: agyId,
          reason: "Operator requested rotation",
        });
        expect(rotated.chatMode).toBe("shared-backend");
        expect(rotated.pools).toEqual([]);

        const stopped = yield* sharedBackend.stopPool({ instanceId: agyId });
        expect(stopped.chatMode).toBe("shared-backend");
        expect(stopped.pools).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(makeTestLayer())),
  );

  it.effect(
    "does not drop an in-flight settings transition for existing subscribers when a second subscriber connects concurrently",
    () =>
      Effect.gen(function* () {
        const settingsRef = yield* Ref.make<ServerSettings>(DEFAULT_SERVER_SETTINGS);
        const settingsPubSub = yield* Effect.acquireRelease(
          PubSub.unbounded<ServerSettings>(),
          PubSub.shutdown,
        );
        const releaseSettingsDelivery = yield* Deferred.make<void>();
        const changeEnqueued = yield* Deferred.make<void>();

        const controlledSettingsLayer = Layer.mock(ServerSettingsModule.ServerSettingsService)({
          start: Effect.void,
          ready: Effect.void,
          getSettings: Ref.get(settingsRef),
          getProviderApiKey: () => Effect.succeed(null),
          updateSettings: () => Ref.get(settingsRef),
          streamChanges: Stream.never,
          subscribeChanges: Effect.map(PubSub.subscribe(settingsPubSub), (subscription) =>
            Stream.fromSubscription(subscription).pipe(
              Stream.mapEffect((nextSettings) =>
                Deferred.succeed(changeEnqueued, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseSettingsDelivery)),
                  Effect.as(nextSettings),
                ),
              ),
            ),
          ),
        });

        const serviceLayer = SharedBackendServiceLive.pipe(
          Layer.provideMerge(controlledSettingsLayer),
          Layer.provideMerge(NodeServices.layer),
        );

        yield* Effect.gen(function* () {
          const sharedBackend = yield* SharedBackendService;

          // Subscriber A connects while chatMode is still "standard".
          const subA = yield* sharedBackend.subscribe;
          expect(subA.latest.chatMode).toBe("standard");
          const subAUpdateFiber = yield* subA.changes.pipe(
            Stream.take(1),
            Stream.runCollect,
            Effect.forkScoped,
          );

          // Persist the new settings and enqueue the change event, while holding
          // its processing in the background fiber behind `releaseSettingsDelivery`.
          const nextSettings: ServerSettings = {
            ...DEFAULT_SERVER_SETTINGS,
            chatMode: "shared-backend",
          };
          yield* Ref.set(settingsRef, nextSettings);
          yield* PubSub.publish(settingsPubSub, nextSettings);
          yield* Deferred.await(changeEnqueued);

          // While the settings change is in-flight, Subscriber B connects and
          // reads the updated settings for its initial snapshot. This must NOT
          // advance `lastFingerprintRef` and suppress delivery to Subscriber A.
          const subB = yield* sharedBackend.subscribe;
          expect(subB.latest.chatMode).toBe("shared-backend");

          // Release the in-flight settings change; Subscriber A must receive it.
          yield* Deferred.succeed(releaseSettingsDelivery, undefined);
          const [deliveredToA] = yield* Fiber.join(subAUpdateFiber);
          expect(deliveredToA?.chatMode).toBe("shared-backend");
        }).pipe(Effect.provide(serviceLayer));
      }).pipe(Effect.scoped),
  );

  it.effect(
    "acquires serverSettings.subscribeChanges synchronously before reading initial settings at startup",
    () =>
      Effect.gen(function* () {
        const callOrder: Array<string> = [];
        const settingsRef = yield* Ref.make<ServerSettings>(DEFAULT_SERVER_SETTINGS);
        const settingsPubSub = yield* Effect.acquireRelease(
          PubSub.unbounded<ServerSettings>(),
          PubSub.shutdown,
        );
        const startupTransition: ServerSettings = {
          ...DEFAULT_SERVER_SETTINGS,
          chatMode: "shared-backend",
        };
        const releaseStartupTransition = yield* Deferred.make<void>();
        let readCount = 0;

        const controlledSettingsLayer = Layer.mock(ServerSettingsModule.ServerSettingsService)({
          start: Effect.void,
          ready: Effect.void,
          getSettings: Effect.gen(function* () {
            readCount += 1;
            if (readCount === 1) {
              callOrder.push("getSettings");
              const initial = yield* Ref.get(settingsRef);
              // Simulate a settings transition arriving immediately after the
              // initial startup read, before the forked consumer fiber runs.
              yield* Ref.set(settingsRef, startupTransition);
              yield* PubSub.publish(settingsPubSub, startupTransition);
              return initial;
            }
            return yield* Ref.get(settingsRef);
          }),
          getProviderApiKey: () => Effect.succeed(null),
          updateSettings: () => Ref.get(settingsRef),
          streamChanges: Stream.die(
            new Error("Expected subscribeChanges instead of lazy streamChanges"),
          ),
          subscribeChanges: Effect.gen(function* () {
            callOrder.push("subscribeChanges");
            const subscription = yield* PubSub.subscribe(settingsPubSub);
            return Stream.fromSubscription(subscription).pipe(
              Stream.mapEffect((nextSettings) =>
                Deferred.await(releaseStartupTransition).pipe(Effect.as(nextSettings)),
              ),
            );
          }),
        });

        const serviceLayer = SharedBackendServiceLive.pipe(
          Layer.provideMerge(controlledSettingsLayer),
          Layer.provideMerge(NodeServices.layer),
        );

        yield* Effect.gen(function* () {
          const sharedBackend = yield* SharedBackendService;
          expect(callOrder).toEqual(["subscribeChanges", "getSettings"]);

          const sub = yield* sharedBackend.subscribe;
          const updateFiber = yield* sub.changes.pipe(
            Stream.take(1),
            Stream.runCollect,
            Effect.forkScoped,
          );

          yield* Deferred.succeed(releaseStartupTransition, undefined);
          const [update] = yield* Fiber.join(updateFiber);
          expect(update?.chatMode).toBe("shared-backend");
        }).pipe(Effect.provide(serviceLayer));
      }).pipe(Effect.scoped),
  );
});
