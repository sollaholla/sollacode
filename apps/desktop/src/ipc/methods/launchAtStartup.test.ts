import { DesktopLaunchAtStartupStateSchema } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as DesktopLaunchAtStartup from "../../app/DesktopLaunchAtStartup.ts";
import { getLaunchAtStartupState, setLaunchAtStartupEnabled } from "./launchAtStartup.ts";

const decodeState = Schema.decodeUnknownEffect(DesktopLaunchAtStartupStateSchema);

describe("Launch at startup IPC", () => {
  it.effect("reads and updates launch-at-startup state through the service", () => {
    let enabled = false;
    const serviceLayer = Layer.succeed(
      DesktopLaunchAtStartup.DesktopLaunchAtStartup,
      DesktopLaunchAtStartup.DesktopLaunchAtStartup.of({
        getState: Effect.sync(() => ({
          supported: true,
          enabled,
          disabledBySystem: false,
          unavailableReason: null,
        })),
        setEnabled: (next) =>
          Effect.sync(() => {
            enabled = next;
            return {
              supported: true,
              enabled,
              disabledBySystem: false,
              unavailableReason: null,
            };
          }),
        reconcileOnStartup: Effect.void,
      }),
    );

    return Effect.gen(function* () {
      const initial = yield* getLaunchAtStartupState
        .handler(undefined)
        .pipe(Effect.flatMap(decodeState));
      assert.deepEqual(initial, {
        supported: true,
        enabled: false,
        disabledBySystem: false,
        unavailableReason: null,
      });

      const afterEnable = yield* setLaunchAtStartupEnabled
        .handler(true)
        .pipe(Effect.flatMap(decodeState));
      assert.deepEqual(afterEnable, {
        supported: true,
        enabled: true,
        disabledBySystem: false,
        unavailableReason: null,
      });

      const afterDisable = yield* setLaunchAtStartupEnabled
        .handler(false)
        .pipe(Effect.flatMap(decodeState));
      assert.deepEqual(afterDisable, {
        supported: true,
        enabled: false,
        disabledBySystem: false,
        unavailableReason: null,
      });
    }).pipe(Effect.provide(serviceLayer));
  });
});
