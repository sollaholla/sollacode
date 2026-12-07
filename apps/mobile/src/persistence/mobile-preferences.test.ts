import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { vi } from "vite-plus/test";

vi.mock("expo-secure-store", () => ({
  getItemAsync: vi.fn(),
  setItemAsync: vi.fn(),
  deleteItemAsync: vi.fn(),
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
}));

import { MobileDatabase, type StoredPreferencesJson } from "./mobile-database";
import { make } from "./mobile-preferences";
import { MobileSecureStorage } from "./mobile-secure-storage";

class SimulatedDbError extends Schema.TaggedErrorClass<SimulatedDbError>()("SimulatedDbError", {
  message: Schema.String,
}) {}

function makeTestHarness() {
  let dbReadShouldFail = false;
  let dbWriteShouldFail = false;
  let storedDb: StoredPreferencesJson | null = null;
  const secureItems = new Map<string, string>();

  const database = MobileDatabase.of({
    loadCache: () => Effect.succeed(Option.none()),
    saveCache: () => Effect.void,
    removeCache: () => Effect.void,
    clearCacheKind: () => Effect.void,
    clearEnvironmentCache: () => Effect.void,
    clearAllCaches: Effect.void,
    inspectCaches: Effect.succeed([]),
    loadPreferencesJson: Effect.suspend(() =>
      dbReadShouldFail
        ? Effect.fail(new SimulatedDbError({ message: "SQLITE_BUSY" }) as never)
        : Effect.succeed(Option.fromNullishOr(storedDb)),
    ),
    savePreferencesJson: (payload, updatedAt) =>
      Effect.suspend(() => {
        if (dbWriteShouldFail) {
          return Effect.fail(new SimulatedDbError({ message: "SQLITE_READONLY" }) as never);
        }
        storedDb = { payload, updatedAt };
        return Effect.void;
      }),
  });

  const secureStorage = MobileSecureStorage.of({
    getItem: (key) => Effect.succeed(secureItems.get(key) ?? null),
    setItem: (key, value) =>
      Effect.sync(() => {
        secureItems.set(key, value);
      }),
    removeItem: (key) =>
      Effect.sync(() => {
        secureItems.delete(key);
      }),
  });

  return {
    database,
    secureStorage,
    secureItems,
    setDbReadShouldFail: (fail: boolean) => {
      dbReadShouldFail = fail;
    },
    setDbWriteShouldFail: (fail: boolean) => {
      dbWriteShouldFail = fail;
    },
    getStoredDb: () => storedDb,
  };
}

describe("MobilePreferencesStore", () => {
  it.effect(
    "refuses to overwrite SQLite preferences with a partial fallback after a transient SQLite read failure",
    () =>
      Effect.gen(function* () {
        const harness = makeTestHarness();
        const store = yield* make().pipe(
          Effect.provideService(MobileDatabase, harness.database),
          Effect.provideService(MobileSecureStorage, harness.secureStorage),
        );

        // Normal initial write persists full preferences to SQLite and clears fallback.
        yield* store.savePatch({
          baseFontSize: 18,
          codeFontSize: 15,
          projectGroupingEnabled: false,
        });
        expect(harness.secureItems.size).toBe(0);

        // Simulate a transient SQLite read failure with no fallback present.
        harness.setDbReadShouldFail(true);

        const loadError = yield* Effect.flip(store.load);
        expect(loadError._tag).toBe("MobilePreferencesLoadError");

        const updateError = yield* Effect.flip(store.savePatch({ baseFontSize: 20 }));
        expect(updateError._tag).toBe("MobilePreferencesSaveError");
        // No partial single-field fallback may be written during the read outage.
        expect(harness.secureItems.size).toBe(0);

        // Once SQLite recovers, all previously saved preferences remain completely intact.
        harness.setDbReadShouldFail(false);
        const recovered = yield* store.load;
        expect(recovered).toEqual({
          baseFontSize: 18,
          codeFontSize: 15,
          projectGroupingEnabled: false,
        });
      }),
  );

  it.effect(
    "preserves full merged preferences in secure fallback when SQLite read succeeds but write fails, then reconciles on recovery",
    () =>
      Effect.gen(function* () {
        const harness = makeTestHarness();
        const store = yield* make().pipe(
          Effect.provideService(MobileDatabase, harness.database),
          Effect.provideService(MobileSecureStorage, harness.secureStorage),
        );

        yield* store.savePatch({ baseFontSize: 17, codeWordBreak: true });

        // Read still succeeds, so update merges onto full current state before writing fallback.
        harness.setDbWriteShouldFail(true);
        const savedDuringOutage = yield* store.savePatch({ codeFontSize: 14 });
        expect(savedDuringOutage).toEqual({
          baseFontSize: 17,
          codeWordBreak: true,
          codeFontSize: 14,
        });
        expect(harness.secureItems.size).toBe(1);

        // On recovery, load reconciles the complete fallback back into SQLite and removes fallback.
        harness.setDbWriteShouldFail(false);
        const loaded = yield* store.load;
        expect(loaded).toEqual({
          baseFontSize: 17,
          codeWordBreak: true,
          codeFontSize: 14,
        });
        expect(harness.secureItems.size).toBe(0);
      }),
  );
});
