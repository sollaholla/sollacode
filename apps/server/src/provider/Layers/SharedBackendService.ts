/**
 * SharedBackendServiceLive — default settings-backed implementation of
 * `SharedBackendService`.
 *
 * Persists global and per-instance concurrency updates through
 * `ServerSettingsService`, keeps `sharedBackend.subscribe` subscribers in sync
 * with `chatMode` and `sharedBackend` settings changes, and serves validated
 * no-op `rotatePool` / `stopPool` calls until the production shared-session
 * multiplexer layer plugs in.
 *
 * @module provider/Layers/SharedBackendService
 */
import {
  SharedBackendError,
  type ProviderInstanceId,
  type ServerSettings,
  type ServerSettingsPatch,
  type SharedBackendConcurrency,
  type SharedBackendRotatePoolInput,
  type SharedBackendSetConcurrencyInput,
  type SharedBackendStatusSnapshot,
  type SharedBackendStopPoolInput,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { ServerSettingsService } from "../../serverSettings.ts";
import { SharedBackendPoolManager } from "../sharedBackend/SharedBackendPoolManager.ts";
import {
  SharedBackendService,
  type SharedBackendServiceShape,
} from "../Services/SharedBackendService.ts";

interface SettingsFingerprint {
  readonly chatMode: ServerSettings["chatMode"];
  readonly sharedBackend: ServerSettings["sharedBackend"];
}

function fingerprintFromSettings(settings: ServerSettings): SettingsFingerprint {
  return {
    chatMode: settings.chatMode,
    sharedBackend: settings.sharedBackend,
  };
}

function toSharedBackendError(message: string, cause: unknown): SharedBackendError {
  return new SharedBackendError({
    message,
    cause,
  });
}

type ValidatedConcurrencyInput =
  | {
      readonly instanceId: ProviderInstanceId;
      readonly maxActiveThreads: SharedBackendConcurrency | null;
    }
  | {
      readonly instanceId?: null | undefined;
      readonly maxActiveThreads: SharedBackendConcurrency;
    };

function buildConcurrencyPatch(input: ValidatedConcurrencyInput): ServerSettingsPatch {
  if (input.instanceId !== undefined && input.instanceId !== null) {
    return {
      sharedBackend: {
        instances: {
          [input.instanceId]: {
            maxActiveThreads: input.maxActiveThreads,
          },
        },
      },
    };
  }
  return {
    sharedBackend: {
      maxActiveThreads: input.maxActiveThreads,
    },
  };
}

export const makeSharedBackendService = Effect.fn("SharedBackendService.make")(function* () {
  const poolManagerOpt = yield* Effect.serviceOption(SharedBackendPoolManager);
  if (Option.isSome(poolManagerOpt)) {
    const poolManager = poolManagerOpt.value;
    return {
      getStatus: poolManager.getStatus,
      subscribe: poolManager.subscribe,
      setConcurrency: poolManager.setConcurrency,
      rotatePool: poolManager.rotatePool,
      stopPool: poolManager.stopPool,
    } satisfies SharedBackendServiceShape;
  }

  const serverSettings = yield* ServerSettingsService;
  const changesPubSub = yield* Effect.acquireRelease(
    PubSub.unbounded<SharedBackendStatusSnapshot>(),
    PubSub.shutdown,
  );
  const publishMutex = yield* Semaphore.make(1);
  const lastFingerprintRef = yield* Ref.make<SettingsFingerprint | null>(null);

  const readSettings = Effect.fn("SharedBackendService.readSettings")(function* () {
    return yield* serverSettings.getSettings.pipe(
      Effect.mapError((cause) =>
        toSharedBackendError("Failed to read server settings for Shared Backend.", cause),
      ),
    );
  });

  const buildSnapshotFromSettings = Effect.fn("SharedBackendService.buildSnapshotFromSettings")(
    function* (settings: ServerSettings): Effect.fn.Return<SharedBackendStatusSnapshot> {
      const updatedAt = DateTime.formatIso(yield* DateTime.now);
      return {
        chatMode: settings.chatMode,
        pools: [],
        threads: [],
        updatedAt,
      };
    },
  );

  const publishForSettingsUnlocked = Effect.fn("SharedBackendService.publishForSettingsUnlocked")(
    function* (
      settings: ServerSettings,
      options?: { readonly force?: boolean },
    ): Effect.fn.Return<SharedBackendStatusSnapshot> {
      const nextFingerprint = fingerprintFromSettings(settings);
      const previousFingerprint = yield* Ref.get(lastFingerprintRef);
      const snapshot = yield* buildSnapshotFromSettings(settings);
      if (
        options?.force === true ||
        previousFingerprint === null ||
        !Equal.equals(previousFingerprint, nextFingerprint)
      ) {
        yield* Ref.set(lastFingerprintRef, nextFingerprint);
        yield* PubSub.publish(changesPubSub, snapshot);
      }
      return snapshot;
    },
  );

  const getStatus: SharedBackendServiceShape["getStatus"] = Effect.gen(function* () {
    const settings = yield* readSettings();
    return yield* buildSnapshotFromSettings(settings);
  });

  const subscribe: SharedBackendServiceShape["subscribe"] = publishMutex.withPermits(1)(
    Effect.gen(function* () {
      const subscription = yield* PubSub.subscribe(changesPubSub);
      const settings = yield* readSettings();
      const latest = yield* buildSnapshotFromSettings(settings);
      return {
        latest,
        changes: Stream.fromSubscription(subscription),
      };
    }),
  );

  const setConcurrency: SharedBackendServiceShape["setConcurrency"] = Effect.fn(
    "SharedBackendService.setConcurrency",
  )(function* (input: SharedBackendSetConcurrencyInput) {
    let validatedInput: ValidatedConcurrencyInput;
    if (input.instanceId !== undefined && input.instanceId !== null) {
      validatedInput = {
        instanceId: input.instanceId,
        maxActiveThreads: input.maxActiveThreads,
      };
    } else if (input.maxActiveThreads !== null) {
      validatedInput = {
        maxActiveThreads: input.maxActiveThreads,
      };
    } else {
      return yield* new SharedBackendError({
        message: "Global Shared Backend concurrency cannot be null.",
      });
    }
    return yield* publishMutex.withPermits(1)(
      Effect.gen(function* () {
        const patch = buildConcurrencyPatch(validatedInput);
        const updatedSettings = yield* serverSettings
          .updateSettings(patch)
          .pipe(
            Effect.mapError((cause) =>
              toSharedBackendError("Failed to persist Shared Backend concurrency.", cause),
            ),
          );
        return yield* publishForSettingsUnlocked(updatedSettings, { force: true });
      }),
    );
  });

  const rotatePool: SharedBackendServiceShape["rotatePool"] = Effect.fn(
    "SharedBackendService.rotatePool",
  )(function* (input: SharedBackendRotatePoolInput) {
    yield* Effect.logDebug("SharedBackendService.rotatePool requested with no active pools", {
      poolId: input.poolId ?? null,
      instanceId: input.instanceId ?? null,
      reason: input.reason ?? null,
    });
    return yield* publishMutex.withPermits(1)(
      Effect.gen(function* () {
        const settings = yield* readSettings();
        return yield* publishForSettingsUnlocked(settings, { force: true });
      }),
    );
  });

  const stopPool: SharedBackendServiceShape["stopPool"] = Effect.fn(
    "SharedBackendService.stopPool",
  )(function* (input: SharedBackendStopPoolInput) {
    yield* Effect.logDebug("SharedBackendService.stopPool requested with no active pools", {
      poolId: input.poolId ?? null,
      instanceId: input.instanceId ?? null,
      reason: input.reason ?? null,
    });
    return yield* publishMutex.withPermits(1)(
      Effect.gen(function* () {
        const settings = yield* readSettings();
        return yield* publishForSettingsUnlocked(settings, { force: true });
      }),
    );
  });

  // Acquire the settings change subscription synchronously before reading
  // initial settings so transitions emitted before the background fiber starts
  // are never dropped.
  const settingsChanges = yield* serverSettings.subscribeChanges;
  const initialSettings = yield* serverSettings.getSettings.pipe(Effect.option);
  if (initialSettings._tag === "Some") {
    yield* Ref.set(lastFingerprintRef, fingerprintFromSettings(initialSettings.value));
  }

  yield* Stream.runForEach(settingsChanges, (nextSettings) =>
    publishMutex.withPermits(1)(publishForSettingsUnlocked(nextSettings)).pipe(Effect.asVoid),
  ).pipe(Effect.forkScoped);

  return {
    getStatus,
    subscribe,
    setConcurrency,
    rotatePool,
    stopPool,
  } satisfies SharedBackendServiceShape;
});

export const SharedBackendServiceLive = Layer.effect(
  SharedBackendService,
  makeSharedBackendService(),
);
