import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ProviderInstanceId, type SharedBackendStatusSnapshot } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { SharedBackendServiceLive } from "./SharedBackendService.ts";
import { SharedBackendService } from "../Services/SharedBackendService.ts";

const makeTestLayer = () => {
  const settingsLayer = ServerSettings.layer.pipe(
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
        const serverSettings = yield* ServerSettings.ServerSettingsService;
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
        const serverSettings = yield* ServerSettings.ServerSettingsService;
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
});
