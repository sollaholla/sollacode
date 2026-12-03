import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/unstable/process";
import type * as Electron from "electron";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopConfig from "./DesktopConfig.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopLaunchAtStartup from "./DesktopLaunchAtStartup.ts";

const WINDOWS_EXE = "C:\\Users\\me\\AppData\\Local\\Programs\\solla-code\\Solla Code.exe";

interface FakeWindowsRunEntry {
  name: string;
  path: string;
  args: string[];
  scope: "user" | "machine";
  enabled: boolean;
}

function makeLoginItemSettings(
  overrides: Partial<Electron.LoginItemSettings> = {},
): Electron.LoginItemSettings {
  return {
    openAtLogin: false,
    openAsHidden: false,
    wasOpenedAtLogin: false,
    wasOpenedAsHidden: false,
    restoreState: false,
    status: "not-registered",
    executableWillLaunchAtLogin: false,
    launchItems: [],
    ...overrides,
  };
}

function makeMockHarness(input: {
  readonly platform: NodeJS.Platform;
  readonly isPackaged: boolean;
  readonly exePath?: string;
  readonly initialSettings?: Partial<DesktopAppSettings.DesktopSettings>;
  readonly windowsEntries?: Array<FakeWindowsRunEntry>;
  readonly stuckStartupApprovedNames?: Set<string>;
  readonly macStatus?: Electron.LoginItemSettings["status"];
  readonly macOpenAtLogin?: boolean;
}) {
  const exePath = input.exePath ?? WINDOWS_EXE;
  const entries: Array<FakeWindowsRunEntry> = (input.windowsEntries ?? []).map((entry) => ({
    ...entry,
    args: [...entry.args],
  }));
  const stuckStartupApprovedNames = new Set(
    [...(input.stuckStartupApprovedNames ?? [])].map((name) => name.toLowerCase()),
  );
  let macStatus: Electron.LoginItemSettings["status"] = input.macStatus ?? "not-registered";
  let macOpenAtLogin = input.macOpenAtLogin ?? false;

  const setCalls: Array<Electron.Settings> = [];
  const spawnedRegCommands: Array<ReadonlyArray<string>> = [];

  const electronAppLayer = Layer.succeed(ElectronApp.ElectronApp, {
    metadata: Effect.die("unexpected metadata read"),
    name: Effect.succeed("Solla Code"),
    whenReady: Effect.void,
    quit: Effect.void,
    exit: () => Effect.void,
    relaunch: () => Effect.void,
    getPath: () => Effect.succeed(exePath),
    setPath: () => Effect.void,
    getLoginItemSettings: (options) =>
      Effect.sync(() => {
        if (input.platform === "win32") {
          const targetPath = (options?.path ?? exePath).toLowerCase();
          const targetArgs = options?.args ?? [];
          const matchingPath = entries.filter((entry) => entry.path.toLowerCase() === targetPath);
          const matchingExact = matchingPath.filter(
            (entry) =>
              entry.args.length === targetArgs.length &&
              entry.args.every((arg, index) => arg === targetArgs[index]),
          );
          const openAtLogin = matchingExact.some((entry) => entry.enabled);
          const executableWillLaunchAtLogin = matchingPath.some((entry) => entry.enabled);
          return makeLoginItemSettings({
            openAtLogin,
            executableWillLaunchAtLogin,
            launchItems: matchingPath.map((entry) => ({
              name: entry.name,
              path: entry.path,
              args: [...entry.args],
              scope: entry.scope,
              enabled: entry.enabled,
            })),
          });
        }
        return makeLoginItemSettings({
          openAtLogin: macOpenAtLogin,
          status: macStatus,
        });
      }),
    setLoginItemSettings: (settings) =>
      Effect.sync(() => {
        setCalls.push(settings);
        if (input.platform === "win32") {
          const name = settings.name ?? "com.sollacode.app";
          const path = settings.path ?? exePath;
          const args = [...(settings.args ?? [])];
          if (settings.openAtLogin) {
            const existing = entries.find(
              (entry) => entry.scope === "user" && entry.name.toLowerCase() === name.toLowerCase(),
            );
            const approved =
              (settings.enabled ?? true) && !stuckStartupApprovedNames.has(name.toLowerCase());
            if (existing) {
              existing.path = path;
              existing.args = args;
              existing.enabled = approved;
            } else {
              entries.push({
                name,
                path,
                args,
                scope: "user",
                enabled: approved,
              });
            }
          } else {
            for (let index = entries.length - 1; index >= 0; index -= 1) {
              const entry = entries[index]!;
              if (
                entry.scope === "user" &&
                entry.name.toLowerCase() === name.toLowerCase() &&
                entry.path.toLowerCase() === path.toLowerCase()
              ) {
                entries.splice(index, 1);
              }
            }
          }
          return;
        }
        if (settings.openAtLogin) {
          macOpenAtLogin = true;
          if (macStatus !== "requires-approval") {
            macStatus = "enabled";
          }
        } else {
          macOpenAtLogin = false;
          macStatus = "not-registered";
        }
      }),
    setName: () => Effect.void,
    setAboutPanelOptions: () => Effect.void,
    setAppUserModelId: () => Effect.void,
    requestSingleInstanceLock: Effect.succeed(true),
    getAppMetrics: Effect.succeed([]),
    isDefaultProtocolClient: () => Effect.succeed(false),
    setAsDefaultProtocolClient: () => Effect.succeed(true),
    setDesktopName: () => Effect.void,
    setDockIcon: () => Effect.void,
    appendCommandLineSwitch: () => Effect.void,
    on: () => Effect.void,
  } satisfies ElectronApp.ElectronApp["Service"]);

  const spawnerLayer = Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) =>
      Effect.sync(() => {
        if (command._tag === "StandardCommand") {
          spawnedRegCommands.push([command.command, ...command.args]);
          const valueIndex = command.args.indexOf("/v");
          if (valueIndex !== -1 && command.args[valueIndex + 1]) {
            stuckStartupApprovedNames.delete(command.args[valueIndex + 1]!.toLowerCase());
          }
        }
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(42),
          stdin: Sink.drain,
          stdout: Stream.empty,
          stderr: Stream.empty,
          all: Stream.empty,
          isRunning: Effect.succeed(false),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
          kill: () => Effect.void,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        });
      }),
    ),
  );

  const envLayer = DesktopEnvironment.layer({
    dirname: "/repo/apps/desktop/dist-electron",
    homeDirectory: "/Users/me",
    platform: input.platform,
    processArch: "x64",
    appVersion: "0.1.937",
    appPath: "/app",
    isPackaged: input.isPackaged,
    resourcesPath: "/app/resources",
    runningUnderArm64Translation: false,
  }).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, DesktopConfig.layerTest({}))));

  const settingsLayer = DesktopAppSettings.layerTest({
    ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
    ...input.initialSettings,
  });

  const depsLayer = Layer.mergeAll(envLayer, electronAppLayer, settingsLayer, spawnerLayer);
  const serviceLayer = DesktopLaunchAtStartup.layer.pipe(Layer.provideMerge(depsLayer));

  return {
    serviceLayer,
    entries,
    setCalls,
    spawnedRegCommands,
  };
}

describe("DesktopLaunchAtStartup", () => {
  it.effect(
    "enables and disables launch at startup on packaged Windows and persists settings",
    () => {
      const harness = makeMockHarness({ platform: "win32", isPackaged: true });

      return Effect.gen(function* () {
        const launchAtStartup = yield* DesktopLaunchAtStartup.DesktopLaunchAtStartup;
        const appSettings = yield* DesktopAppSettings.DesktopAppSettings;

        const initial = yield* launchAtStartup.getState;
        assert.deepEqual(initial, {
          supported: true,
          enabled: false,
          disabledBySystem: false,
          unavailableReason: null,
        });

        const enabled = yield* launchAtStartup.setEnabled(true);
        assert.deepEqual(enabled, {
          supported: true,
          enabled: true,
          disabledBySystem: false,
          unavailableReason: null,
        });
        assert.equal((yield* appSettings.get).launchAtStartup, true);
        assert.deepEqual(harness.entries, [
          {
            name: "Solla Code",
            path: WINDOWS_EXE,
            args: [],
            scope: "user",
            enabled: true,
          },
        ]);

        const disabled = yield* launchAtStartup.setEnabled(false);
        assert.deepEqual(disabled, {
          supported: true,
          enabled: false,
          disabledBySystem: false,
          unavailableReason: null,
        });
        assert.equal((yield* appSettings.get).launchAtStartup, false);
        assert.deepEqual(harness.entries, []);
      }).pipe(Effect.provide(harness.serviceLayer));
    },
  );

  it.effect(
    "clears Windows StartupApproved block when re-enabling after Task Manager disabled it",
    () => {
      const harness = makeMockHarness({
        platform: "win32",
        isPackaged: true,
        windowsEntries: [
          {
            name: "Solla Code",
            path: WINDOWS_EXE,
            args: [],
            scope: "user",
            enabled: false,
          },
        ],
        stuckStartupApprovedNames: new Set(["Solla Code"]),
      });

      return Effect.gen(function* () {
        const launchAtStartup = yield* DesktopLaunchAtStartup.DesktopLaunchAtStartup;

        const before = yield* launchAtStartup.getState;
        assert.deepEqual(before, {
          supported: true,
          enabled: false,
          disabledBySystem: true,
          unavailableReason: null,
        });

        const after = yield* launchAtStartup.setEnabled(true);
        assert.deepEqual(after, {
          supported: true,
          enabled: true,
          disabledBySystem: false,
          unavailableReason: null,
        });
        assert.isTrue(
          harness.spawnedRegCommands.some(
            (args) =>
              args[0] === "reg.exe" && args.includes("delete") && args.includes("Solla Code"),
          ),
        );
      }).pipe(Effect.provide(harness.serviceLayer));
    },
  );

  it.effect("removes legacy AppUserModelId and duplicate user entries on Windows", () => {
    const harness = makeMockHarness({
      platform: "win32",
      isPackaged: true,
      windowsEntries: [
        {
          name: "com.sollacode.app",
          path: WINDOWS_EXE,
          args: [],
          scope: "user",
          enabled: true,
        },
      ],
    });

    return Effect.gen(function* () {
      const launchAtStartup = yield* DesktopLaunchAtStartup.DesktopLaunchAtStartup;

      // Enabling migrates to the clean "Solla Code" display name without duplicates.
      const enabled = yield* launchAtStartup.setEnabled(true);
      assert.isTrue(enabled.enabled);
      assert.deepEqual(
        harness.entries.map((entry) => entry.name),
        ["Solla Code"],
      );

      // Disabling removes everything.
      const disabled = yield* launchAtStartup.setEnabled(false);
      assert.isFalse(disabled.enabled);
      assert.deepEqual(harness.entries, []);
    }).pipe(Effect.provide(harness.serviceLayer));
  });

  it.effect(
    "reports an honest error if a machine-wide Windows HKLM entry prevents disabling",
    () => {
      const harness = makeMockHarness({
        platform: "win32",
        isPackaged: true,
        windowsEntries: [
          {
            name: "Solla Code",
            path: WINDOWS_EXE,
            args: [],
            scope: "machine",
            enabled: true,
          },
        ],
      });

      return Effect.gen(function* () {
        const launchAtStartup = yield* DesktopLaunchAtStartup.DesktopLaunchAtStartup;
        const error = yield* launchAtStartup.setEnabled(false).pipe(Effect.flip);
        assert.instanceOf(error, DesktopLaunchAtStartup.DesktopLaunchAtStartupError);
        assert.include(error.message, "HKLM");
      }).pipe(Effect.provide(harness.serviceLayer));
    },
  );

  it.effect(
    "repairs a missing Windows Run key on startup when persisted preference is true",
    () => {
      const harness = makeMockHarness({
        platform: "win32",
        isPackaged: true,
        initialSettings: { launchAtStartup: true },
      });

      return Effect.gen(function* () {
        const launchAtStartup = yield* DesktopLaunchAtStartup.DesktopLaunchAtStartup;
        assert.isFalse((yield* launchAtStartup.getState).enabled);

        yield* launchAtStartup.reconcileOnStartup;
        assert.isTrue((yield* launchAtStartup.getState).enabled);
      }).pipe(Effect.provide(harness.serviceLayer));
    },
  );

  it.effect(
    "respects an explicit Windows Startup Apps disable during startup reconciliation",
    () => {
      const harness = makeMockHarness({
        platform: "win32",
        isPackaged: true,
        initialSettings: { launchAtStartup: true },
        windowsEntries: [
          {
            name: "Solla Code",
            path: WINDOWS_EXE,
            args: [],
            scope: "user",
            enabled: false,
          },
        ],
      });

      return Effect.gen(function* () {
        const launchAtStartup = yield* DesktopLaunchAtStartup.DesktopLaunchAtStartup;
        yield* launchAtStartup.reconcileOnStartup;

        assert.deepEqual(yield* launchAtStartup.getState, {
          supported: true,
          enabled: false,
          disabledBySystem: true,
          unavailableReason: null,
        });
        assert.lengthOf(harness.setCalls, 0);
      }).pipe(Effect.provide(harness.serviceLayer));
    },
  );

  it.effect("surfaces macOS requires-approval login item status cleanly", () => {
    const harness = makeMockHarness({
      platform: "darwin",
      isPackaged: true,
      macStatus: "requires-approval",
      macOpenAtLogin: false,
    });

    return Effect.gen(function* () {
      const launchAtStartup = yield* DesktopLaunchAtStartup.DesktopLaunchAtStartup;
      const state = yield* launchAtStartup.setEnabled(true);
      assert.deepEqual(state, {
        supported: true,
        enabled: false,
        disabledBySystem: true,
        unavailableReason: null,
      });
    }).pipe(Effect.provide(harness.serviceLayer));
  });

  it.effect("reports packaged-only in unpackaged builds and unsupported-platform on Linux", () => {
    const devHarness = makeMockHarness({ platform: "win32", isPackaged: false });
    const linuxHarness = makeMockHarness({ platform: "linux", isPackaged: true });

    return Effect.gen(function* () {
      const devState = yield* DesktopLaunchAtStartup.DesktopLaunchAtStartup.pipe(
        Effect.flatMap((service) => service.getState),
        Effect.provide(devHarness.serviceLayer),
      );
      assert.deepEqual(devState, {
        supported: false,
        enabled: false,
        disabledBySystem: false,
        unavailableReason: "packaged-only",
      });

      const linuxState = yield* DesktopLaunchAtStartup.DesktopLaunchAtStartup.pipe(
        Effect.flatMap((service) => service.getState),
        Effect.provide(linuxHarness.serviceLayer),
      );
      assert.deepEqual(linuxState, {
        supported: false,
        enabled: false,
        disabledBySystem: false,
        unavailableReason: "unsupported-platform",
      });
    });
  });
});
