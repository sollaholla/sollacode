import { app, session, webContents } from "electron";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { storageCleanupEnabled } from "../storage/storageCleanupSettings.ts";
import { availableStorageBytes } from "../storage/availableStorage.ts";
import * as BrowserSession from "./BrowserSession.ts";
import {
  sweepBrowserCaches,
  sweepCrashpadDumps,
  sweepMainSessionCaches,
} from "./browserCacheRetention.ts";

/** Explicit cache-only APIs. Account/storage reset APIs must never be used here. */
export async function clearPreviewCaches(profile: string) {
  const browserSession = session.fromPartition(`persist:${profile}`);
  await browserSession.clearCache();
  await browserSession.clearCodeCaches({});
}

/** Explicit cache-only APIs for Electron's default session. Never clears cookies or storage. */
export async function clearMainSessionCaches() {
  await session.defaultSession.clearCache();
  await session.defaultSession.clearCodeCaches({});
}

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const sweep = Effect.fn("browserCacheMaintenance.sweep")(function* () {
      const nowMs = yield* Clock.currentTimeMillis;
      const userDataDir = app.getPath("userData");
      const beforeBytes = yield* Effect.tryPromise(() => availableStorageBytes(userDataDir));
      const isEnabled = () => storageCleanupEnabled(environment.serverSettingsPath);
      const result = yield* Effect.tryPromise(() =>
        sweepBrowserCaches({
          partitionsDir: environment.path.join(userDataDir, "Partitions"),
          nowMs,
          isEnabled,
          activeProfiles: () =>
            new Set(
              webContents.getAllWebContents().flatMap((contents) => {
                const path = contents.session.storagePath;
                return path ? [environment.path.basename(path)] : [];
              }),
            ),
          clearCaches: clearPreviewCaches,
        }),
      );
      const mainResult = yield* Effect.tryPromise(() =>
        sweepMainSessionCaches({
          userDataDir,
          nowMs,
          isEnabled,
          clearMainCaches: clearMainSessionCaches,
        }),
      );
      const crashpadResult = yield* Effect.tryPromise(() =>
        sweepCrashpadDumps({
          crashpadDir: environment.path.join(userDataDir, "Crashpad"),
          nowMs,
          isEnabled,
        }),
      );
      const afterBytes = yield* Effect.tryPromise(() => availableStorageBytes(userDataDir));
      yield* Effect.logInfo("browser cache cleanup complete", {
        ...result,
        mainSession: mainResult,
        crashpad: crashpadResult,
        availableBytesDelta: afterBytes - beforeBytes,
      });
    });
    yield* Effect.sleep(Duration.minutes(1)).pipe(
      Effect.andThen(
        sweep().pipe(
          Effect.catch((error) => Effect.logWarning("browser cache cleanup skipped", { error })),
          Effect.repeat(Schedule.spaced(Duration.hours(24))),
        ),
      ),
      Effect.forkScoped,
    );
    // Often enough that a session Google ended shows up while it still matters,
    // and rare enough to be one small request per signed-in profile.
    const browserSession = yield* BrowserSession.BrowserSession;
    yield* Effect.sleep(Duration.hours(1)).pipe(
      Effect.andThen(
        browserSession.maintainProfiles().pipe(Effect.repeat(Schedule.spaced(Duration.hours(1)))),
      ),
      Effect.forkScoped,
    );
  }),
);
