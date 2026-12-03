import type { DesktopLaunchAtStartupState } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";
import type * as Electron from "electron";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopObservability from "./DesktopObservability.ts";

const WINDOWS_STARTUP_APPROVED_RUN_KEY =
  "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run";
const REG_COMMAND_TIMEOUT = Duration.seconds(5);

const { logInfo, logWarning } = DesktopObservability.makeComponentLogger("launch-at-startup");

export class DesktopLaunchAtStartupError extends Schema.TaggedErrorClass<DesktopLaunchAtStartupError>()(
  "DesktopLaunchAtStartupError",
  {
    reason: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export class DesktopLaunchAtStartup extends Context.Service<
  DesktopLaunchAtStartup,
  {
    readonly getState: Effect.Effect<DesktopLaunchAtStartupState>;
    readonly setEnabled: (
      enabled: boolean,
    ) => Effect.Effect<DesktopLaunchAtStartupState, DesktopLaunchAtStartupError>;
    readonly reconcileOnStartup: Effect.Effect<void>;
  }
>()("@t3tools/desktop/app/DesktopLaunchAtStartup") {}

function unsupportedState(
  unavailableReason: "unsupported-platform" | "packaged-only",
): DesktopLaunchAtStartupState {
  return {
    supported: false,
    enabled: false,
    disabledBySystem: false,
    unavailableReason,
  };
}

export function resolveLaunchAtStartupSupport(input: {
  readonly platform: NodeJS.Platform;
  readonly isPackaged: boolean;
}): "supported" | "unsupported-platform" | "packaged-only" {
  if (input.platform !== "win32" && input.platform !== "darwin") {
    return "unsupported-platform";
  }
  if (!input.isPackaged) {
    return "packaged-only";
  }
  return "supported";
}

export function resolveLaunchAtStartupStateFromLoginItems(
  platform: "win32" | "darwin",
  loginItems: Electron.LoginItemSettings,
): DesktopLaunchAtStartupState {
  if (platform === "win32") {
    const enabled = Boolean(loginItems.executableWillLaunchAtLogin || loginItems.openAtLogin);
    const items = Array.isArray(loginItems.launchItems) ? loginItems.launchItems : [];
    const disabledBySystem = !enabled && items.some((item) => item.enabled === false);
    return {
      supported: true,
      enabled,
      disabledBySystem,
      unavailableReason: null,
    };
  }

  const disabledBySystem = loginItems.status === "requires-approval";
  const enabled = Boolean(loginItems.openAtLogin) && !disabledBySystem;
  return {
    supported: true,
    enabled,
    disabledBySystem,
    unavailableReason: null,
  };
}

const clearWindowsStartupApprovedValues = Effect.fn(
  "desktop.launchAtStartup.clearWindowsStartupApprovedValues",
)(function* (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  valueNames: ReadonlyArray<string>,
) {
  const uniqueNames = [...new Set(valueNames.map((name) => name.trim()).filter(Boolean))];
  for (const name of uniqueNames) {
    yield* Effect.scoped(
      Effect.gen(function* () {
        const command = ChildProcess.make(
          "reg.exe",
          ["delete", WINDOWS_STARTUP_APPROVED_RUN_KEY, "/v", name, "/f"],
          { stdin: "ignore", stdout: "ignore", stderr: "ignore" },
        );
        const handle = yield* spawner.spawn(command);
        yield* handle.exitCode;
      }),
    ).pipe(
      Effect.timeoutOption(REG_COMMAND_TIMEOUT),
      Effect.asVoid,
      Effect.catchCause(() => Effect.void),
    );
  }
});

export const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const electronApp = yield* ElectronApp.ElectronApp;
  const appSettings = yield* DesktopAppSettings.DesktopAppSettings;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const support = resolveLaunchAtStartupSupport({
    platform: environment.platform,
    isPackaged: environment.isPackaged,
  });

  const readSupportedPlatform = (): "win32" | "darwin" | null =>
    support === "supported" &&
    (environment.platform === "win32" || environment.platform === "darwin")
      ? environment.platform
      : null;

  const readCurrentOsLoginItems = (platform: "win32" | "darwin") =>
    Effect.gen(function* () {
      if (platform === "win32") {
        const exePath = yield* electronApp.getPath("exe");
        const loginItems = yield* electronApp.getLoginItemSettings({ path: exePath, args: [] });
        return { exePath, loginItems } as const;
      }
      const loginItems = yield* electronApp.getLoginItemSettings();
      return { exePath: "", loginItems } as const;
    });

  const getState: Effect.Effect<DesktopLaunchAtStartupState> = Effect.gen(function* () {
    const platform = readSupportedPlatform();
    if (platform === null) {
      return unsupportedState(support === "supported" ? "unsupported-platform" : support);
    }
    const { loginItems } = yield* readCurrentOsLoginItems(platform);
    return resolveLaunchAtStartupStateFromLoginItems(platform, loginItems);
  }).pipe(Effect.withSpan("desktop.launchAtStartup.getState"));

  const applyWindowsEnabled = Effect.fn("desktop.launchAtStartup.applyWindowsEnabled")(function* (
    enabled: boolean,
  ): Effect.fn.Return<DesktopLaunchAtStartupState, DesktopLaunchAtStartupError> {
    const entryName = environment.displayName;
    const { exePath, loginItems: before } = yield* readCurrentOsLoginItems("win32");
    const beforeItems = Array.isArray(before.launchItems) ? before.launchItems : [];

    if (enabled) {
      // Remove duplicate user-scoped entries pointing at this executable under
      // older or alternative names (for example, the AppUserModelId default) so
      // Windows Settings -> Startup Apps shows a single Solla Code entry.
      const staleUserItems = beforeItems.filter(
        (item) => item.scope === "user" && item.name.toLowerCase() !== entryName.toLowerCase(),
      );
      for (const item of staleUserItems) {
        yield* electronApp.setLoginItemSettings({
          openAtLogin: false,
          name: item.name,
          path: item.path,
          args: [...item.args],
        });
      }

      yield* electronApp.setLoginItemSettings({
        openAtLogin: true,
        enabled: true,
        name: entryName,
        path: exePath,
        args: [],
      });

      let after = (yield* readCurrentOsLoginItems("win32")).loginItems;
      let state = resolveLaunchAtStartupStateFromLoginItems("win32", after);

      // Windows can keep a disabled StartupApproved\Run blob for the entry name
      // (or a matching prior entry) after a user toggled it off in Task Manager
      // or Windows Settings. Clear those user StartupApproved entries and retry.
      if (!state.enabled) {
        const namesToClear = [
          entryName,
          environment.appUserModelId,
          ...beforeItems.filter((item) => item.scope === "user").map((item) => item.name),
          ...(Array.isArray(after.launchItems)
            ? after.launchItems.filter((item) => item.scope === "user").map((item) => item.name)
            : []),
        ];
        yield* clearWindowsStartupApprovedValues(spawner, namesToClear);
        yield* electronApp.setLoginItemSettings({
          openAtLogin: true,
          enabled: true,
          name: entryName,
          path: exePath,
          args: [],
        });
        after = (yield* readCurrentOsLoginItems("win32")).loginItems;
        state = resolveLaunchAtStartupStateFromLoginItems("win32", after);
      }

      if (!state.enabled) {
        return yield* new DesktopLaunchAtStartupError({
          reason: state.disabledBySystem
            ? "Windows Startup Apps is still blocking Solla Code from launching at sign-in. Enable Solla Code in Windows Settings → Apps → Startup."
            : "Windows did not confirm the launch-at-startup registration.",
        });
      }

      return state;
    }

    // Disable: remove our named entry, any AppUserModelId default entry, and
    // any other user-scoped Run entry targeting this executable.
    const removedKeys = new Set<string>();
    const removeEntry = (name: string, path: string, args: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        const key = `${name.toLowerCase()}\0${path.toLowerCase()}\0${args.join("\0")}`;
        if (removedKeys.has(key)) return;
        removedKeys.add(key);
        yield* electronApp.setLoginItemSettings({
          openAtLogin: false,
          name,
          path,
          args: [...args],
        });
      });

    yield* removeEntry(entryName, exePath, []);
    yield* removeEntry(environment.appUserModelId, exePath, []);
    for (const item of beforeItems) {
      if (item.scope === "user") {
        yield* removeEntry(item.name, item.path, item.args);
      }
    }

    const after = (yield* readCurrentOsLoginItems("win32")).loginItems;
    const state = resolveLaunchAtStartupStateFromLoginItems("win32", after);
    if (state.enabled) {
      const hasMachineEntry =
        Array.isArray(after.launchItems) &&
        after.launchItems.some((item) => item.scope === "machine" && item.enabled);
      return yield* new DesktopLaunchAtStartupError({
        reason: hasMachineEntry
          ? "Solla Code is configured to launch for all users in Windows (HKLM). Disable it in Windows Settings → Apps → Startup as an administrator."
          : "Windows did not remove the launch-at-startup entry.",
      });
    }

    return state;
  });

  const applyMacOsEnabled = Effect.fn("desktop.launchAtStartup.applyMacOsEnabled")(function* (
    enabled: boolean,
  ): Effect.fn.Return<DesktopLaunchAtStartupState, DesktopLaunchAtStartupError> {
    yield* electronApp.setLoginItemSettings({ openAtLogin: enabled });
    const { loginItems } = yield* readCurrentOsLoginItems("darwin");
    const state = resolveLaunchAtStartupStateFromLoginItems("darwin", loginItems);
    if (enabled && !state.enabled && !state.disabledBySystem) {
      return yield* new DesktopLaunchAtStartupError({
        reason: "macOS did not enable Solla Code as a login item.",
      });
    }
    if (!enabled && state.enabled) {
      return yield* new DesktopLaunchAtStartupError({
        reason: "macOS did not disable Solla Code as a login item.",
      });
    }
    return state;
  });

  const setEnabled = Effect.fn("desktop.launchAtStartup.setEnabled")(function* (
    enabled: boolean,
  ): Effect.fn.Return<DesktopLaunchAtStartupState, DesktopLaunchAtStartupError> {
    const platform = readSupportedPlatform();
    if (platform === null) {
      return yield* new DesktopLaunchAtStartupError({
        reason:
          support === "packaged-only"
            ? "Launch at startup is only available in the installed desktop app."
            : "Launch at startup is not supported on this operating system.",
      });
    }

    const nextState =
      platform === "win32"
        ? yield* applyWindowsEnabled(enabled)
        : yield* applyMacOsEnabled(enabled);

    yield* appSettings.setLaunchAtStartup(enabled).pipe(
      Effect.mapError(
        (cause) =>
          new DesktopLaunchAtStartupError({
            reason: "Updated system startup setting, but failed to save desktop settings.",
            cause,
          }),
      ),
    );

    yield* logInfo("updated launch-at-startup setting", {
      platform,
      requested: enabled,
      enabled: nextState.enabled,
      disabledBySystem: nextState.disabledBySystem,
    });
    return nextState;
  });

  const reconcileOnStartup: Effect.Effect<void> = Effect.gen(function* () {
    const platform = readSupportedPlatform();
    if (platform === null) return;

    const settings = yield* appSettings.get;
    if (settings.launchAtStartup !== true) return;

    const { loginItems } = yield* readCurrentOsLoginItems(platform);
    const current = resolveLaunchAtStartupStateFromLoginItems(platform, loginItems);
    if (current.enabled || current.disabledBySystem) return;

    // The user explicitly opted into launch at startup inside Solla Code, the
    // OS did not disable it in Startup Apps / Login Items, yet the registration
    // is missing (for instance after moving or reinstalling the app). Repair it.
    if (platform === "win32") {
      yield* applyWindowsEnabled(true).pipe(
        Effect.tap(() => logInfo("repaired Windows launch-at-startup registration")),
        Effect.catchCause((cause) =>
          logWarning("failed to repair Windows launch-at-startup registration", { cause }),
        ),
      );
      return;
    }

    yield* applyMacOsEnabled(true).pipe(
      Effect.tap(() => logInfo("repaired macOS launch-at-startup registration")),
      Effect.catchCause((cause) =>
        logWarning("failed to repair macOS launch-at-startup registration", { cause }),
      ),
    );
  }).pipe(Effect.withSpan("desktop.launchAtStartup.reconcileOnStartup"));

  return DesktopLaunchAtStartup.of({
    getState,
    setEnabled,
    reconcileOnStartup,
  });
});

export const layer = Layer.effect(DesktopLaunchAtStartup, make);
