import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";

import {
  parseWindowsPayloadManifest,
  WINDOWS_PAYLOAD_FILES,
} from "./lib/windows-payload-manifest.ts";

import {
  assertNsisTemplatePathsFit,
  BuildCommandFailedError,
  BuildCommandTimedOutError,
  DEFAULT_BUILDER_TIMEOUT_MINUTES,
  isRetryableMacDmgDetachFailure,
  MAC_DMG_DETACH_RETRY_MAX_ATTEMPTS,
  NSIS_TEMPLATE_PATH_LIMIT,
  NsisTemplatePathTooLongError,
  runCommand,
  runElectronBuilderWithMacDmgRetry,
  createStageWorkspaceConfig,
  createStagePatchedDependencies,
  createBuildConfig,
  LOCAL_MAC_ADHOC_IDENTITY,
  MACOS_PRIVACY_USAGE_DESCRIPTIONS,
  MAC_ENTITLEMENTS,
  DESKTOP_ELECTRON_LANGUAGES,
  DESKTOP_FILE_EXCLUSIONS,
  resolveDesktopFileExclusions,
  DESKTOP_EXTRA_RESOURCES,
  MACOS_SPEECH_TRANSCRIBER_EXTRA_RESOURCE,
  WINDOWS_ELEVATION_SERVICE_EXTRA_RESOURCE,
  UnsupportedDesktopBuildArchitectureError,
  PayloadManifestUnsupportedPlatformError,
  WindowsPayloadFileMissingError,
  writeWindowsPayloadManifest,
  LinuxIconResizeError,
  localVpCommand,
  resolveDesktopRuntimeDependencies,
  resolveFffNativeDependencies,
  resolveBuildOptions,
  resolveDesktopBuildIconAssets,
  resolveDesktopProductName,
  resolveDesktopExtraResources,
  resolveDirTargetOutputSpec,
  resolveMacSpeechTranscriberTargets,
  resolveDesktopReleaseChannel,
  resolveDesktopWebAssetBrand,
  resolveResourceMonitorRustTargets,
  resourceMonitorExecutableName,
  resolvePackageManagerUserAgent,
  selectLocalMacSigningIdentity,
  stageLinuxIconSize,
  STAGE_INSTALL_ARGS,
  WINDOWS_ASAR_UNPACK,
} from "./build-desktop-artifact.ts";
import { BRAND_ASSET_PATHS } from "./lib/brand-assets.ts";
import { HostProcessArchitecture, HostProcessPlatform } from "@t3tools/shared/hostProcess";

function mockProcess(exitCode: number) {
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.empty,
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

// A process that never exits on its own. With `cleanupHangs`, stopping it never
// finishes either: what a makensis wedged in the kernel looks like to the build.
function stuckSpawnerLayer(events: Array<string>, options: { readonly cleanupHangs: boolean }) {
  return Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make(() =>
      Effect.acquireRelease(
        Effect.sync(() => {
          events.push("spawned");
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1),
            exitCode: Effect.never,
            isRunning: Effect.succeed(true),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.never,
            stderr: Stream.never,
            all: Stream.never,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.never,
          });
        }),
        () =>
          Effect.sync(() => events.push("cleanup started")).pipe(
            Effect.andThen(options.cleanupHangs ? Effect.never : Effect.void),
          ),
      ),
    ),
  );
}

function iconResizeSpawnerLayer(
  commands: Array<{ readonly command: string; readonly args: ReadonlyArray<string> }>,
  exitCodes: ReadonlyArray<number>,
) {
  let commandIndex = 0;
  return Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) => {
      const childProcess = command as unknown as {
        readonly command: string;
        readonly args: ReadonlyArray<string>;
      };
      commands.push({
        command: childProcess.command,
        args: childProcess.args,
      });
      return Effect.succeed(mockProcess(exitCodes[commandIndex++] ?? 0));
    }),
  );
}

it.layer(NodeServices.layer)("build-desktop-artifact", (it) => {
  it("invokes the local Vite Plus CLI through Node instead of the .bin shell shim", () => {
    const command = localVpCommand("/repo", ["run", "build:desktop"]);
    assert.equal(command.command, process.execPath);
    assert.deepStrictEqual(command.args, [
      "/repo/node_modules/vite-plus/bin/vp",
      "run",
      "build:desktop",
    ]);
    assert.equal(command.shell, false);
  });

  it("resolves the desktop release channel from nightly versions", () => {
    assert.equal(resolveDesktopReleaseChannel("0.0.17-nightly.20260413.42"), "nightly");
    assert.equal(resolveDesktopReleaseChannel("0.0.17"), "latest");
  });

  it("keeps the desktop product name stable across release channels", () => {
    assert.equal(resolveDesktopProductName("0.0.17"), "Solla Code");
    assert.equal(resolveDesktopProductName("0.0.17-nightly.20260413.42"), "Solla Code");
  });

  it("switches desktop packaging icons to the nightly artwork for nightly versions", () => {
    assert.deepStrictEqual(resolveDesktopBuildIconAssets("0.0.17"), {
      macIconPng: BRAND_ASSET_PATHS.productionMacIconPng,
      linuxIconPng: BRAND_ASSET_PATHS.productionLinuxIconPng,
      windowsIconIco: BRAND_ASSET_PATHS.productionWindowsIconIco,
    });

    assert.deepStrictEqual(resolveDesktopBuildIconAssets("0.0.17-nightly.20260413.42"), {
      macIconPng: BRAND_ASSET_PATHS.nightlyMacIconPng,
      linuxIconPng: BRAND_ASSET_PATHS.nightlyLinuxIconPng,
      windowsIconIco: BRAND_ASSET_PATHS.nightlyWindowsIconIco,
    });
  });

  it("switches the bundled splash and favicon branding for nightly versions", () => {
    assert.equal(resolveDesktopWebAssetBrand("0.0.17"), "production");
    assert.equal(resolveDesktopWebAssetBrand("0.0.17-nightly.20260413.42"), "nightly");
  });

  it("omits bundled workspace packages from staged desktop dependencies", () => {
    assert.deepStrictEqual(
      resolveDesktopRuntimeDependencies(
        {
          "@effect/platform-node": "catalog:",
          "@t3tools/contracts": "workspace:*",
          "@t3tools/shared": "workspace:*",
          "@t3tools/ssh": "workspace:*",
          "@t3tools/tailscale": "workspace:*",
          effect: "catalog:",
          electron: "41.5.0",
        },
        {
          "@effect/platform-node": "4.0.0-beta.59",
          effect: "4.0.0-beta.59",
        },
      ),
      {
        "@effect/platform-node": "4.0.0-beta.59",
        effect: "4.0.0-beta.59",
      },
    );
  });

  it("carries only staged dependency patch metadata into staged desktop installs", () => {
    assert.deepStrictEqual(
      createStagePatchedDependencies(
        {
          "@expo/metro-config@56.0.13": "patches/@expo%2Fmetro-config@56.0.13.patch",
          "@ff-labs/fff-node@0.9.4": "patches/@ff-labs__fff-node@0.9.4.patch",
          "@pierre/diffs@1.1.20": "patches/@pierre%2Fdiffs@1.1.20.patch",
          "alchemy@2.0.0-beta.49": "patches/alchemy@2.0.0-beta.49.patch",
          "effect@4.0.0-beta.73": "patches/effect@4.0.0-beta.73.patch",
        },
        {
          "@ff-labs/fff-node": "0.9.4",
          "@pierre/diffs": "1.1.20",
          effect: "4.0.0-beta.73",
        },
      ),
      {
        "@ff-labs/fff-node@0.9.4": "patches/@ff-labs__fff-node@0.9.4.patch",
        "@pierre/diffs@1.1.20": "patches/@pierre%2Fdiffs@1.1.20.patch",
        "effect@4.0.0-beta.73": "patches/effect@4.0.0-beta.73.patch",
      },
    );

    assert.deepStrictEqual(
      createStagePatchedDependencies(
        {
          "@expo/metro-config@56.0.13": "patches/@expo%2Fmetro-config@56.0.13.patch",
        },
        { effect: "4.0.0-beta.73" },
      ),
      {},
    );
  });

  it("installs optional native dependencies for the target desktop architecture", () => {
    assert.deepStrictEqual(STAGE_INSTALL_ARGS, ["install", "--prod"]);
    assert.deepStrictEqual(createStageWorkspaceConfig({ platform: "mac", arch: "x64" }), {
      supportedArchitectures: {
        os: ["darwin"],
        cpu: ["x64"],
      },
    });
    assert.deepStrictEqual(createStageWorkspaceConfig({ platform: "linux", arch: "x64" }), {
      supportedArchitectures: {
        os: ["linux"],
        cpu: ["x64"],
        libc: ["glibc"],
      },
    });
    // Windows artifacts also bundle the same-architecture WSL (Linux, glibc) backend, so the
    // staged install must fetch its native optional deps (e.g. ffi-rs) too.
    assert.deepStrictEqual(createStageWorkspaceConfig({ platform: "win", arch: "x64" }), {
      supportedArchitectures: {
        os: ["win32", "linux"],
        cpu: ["x64"],
        libc: ["glibc"],
      },
    });
    assert.deepStrictEqual(createStageWorkspaceConfig({ platform: "win", arch: "arm64" }), {
      supportedArchitectures: {
        os: ["win32", "linux"],
        cpu: ["arm64"],
        libc: ["glibc"],
      },
    });
    assert.deepStrictEqual(createStageWorkspaceConfig({ platform: "mac", arch: "universal" }), {
      supportedArchitectures: {
        os: ["darwin"],
        cpu: ["arm64", "x64"],
      },
    });
  });

  it("stages pnpm 11 allowBuilds and patchedDependencies in the workspace yaml", () => {
    assert.deepStrictEqual(
      createStageWorkspaceConfig({
        platform: "linux",
        arch: "x64",
        allowBuilds: {
          electron: true,
          "node-pty": true,
          "browser-tabs-lock": false,
        },
        patchedDependencies: {
          "effect@4.0.0-beta.73": "patches/effect@4.0.0-beta.73.patch",
        },
        overrides: {
          effect: "4.0.0-beta.73",
        },
      }),
      {
        supportedArchitectures: {
          os: ["linux"],
          cpu: ["x64"],
          libc: ["glibc"],
        },
        allowBuilds: {
          electron: true,
          "node-pty": true,
          "browser-tabs-lock": false,
        },
        patchedDependencies: {
          "effect@4.0.0-beta.73": "patches/effect@4.0.0-beta.73.patch",
        },
        overrides: {
          effect: "4.0.0-beta.73",
        },
      },
    );

    // Empty maps must not be written — pnpm would still require reviewed
    // packages if allowBuilds is present but incomplete, and omitting empty
    // patchedDependencies keeps the stage yaml minimal.
    assert.deepStrictEqual(
      createStageWorkspaceConfig({
        platform: "mac",
        arch: "arm64",
        allowBuilds: {},
        patchedDependencies: {},
        overrides: {},
      }),
      {
        supportedArchitectures: {
          os: ["darwin"],
          cpu: ["arm64"],
        },
      },
    );
  });

  it("limits Electron locales and excludes the unused Claude SDK executable", () => {
    assert.deepStrictEqual(DESKTOP_ELECTRON_LANGUAGES, ["en-US"]);
    assert.deepStrictEqual(DESKTOP_FILE_EXCLUSIONS, [
      "!**/*.map",
      "!**/node_modules/@anthropic-ai/claude-agent-sdk-*/**/*",
      "!**/node_modules/onnxruntime-web/**/*",
      "!**/node_modules/gpt-tokenizer/{dist,src,data}/**/*",
    ]);
  });

  it("packages only the native builds the platform can load", () => {
    const mac = resolveDesktopFileExclusions("mac", "arm64");
    assert.include(mac, "!**/node_modules/onnxruntime-node/bin/napi-v6/linux/x64/**/*");
    assert.include(mac, "!**/node_modules/onnxruntime-node/bin/napi-v6/darwin/x64/**/*");
    assert.include(mac, "!**/node_modules/@img/sharp-libvips-win32-x64/**/*");
    assert.notInclude(mac, "!**/node_modules/onnxruntime-node/bin/napi-v6/darwin/arm64/**/*");
    assert.notInclude(mac, "!**/node_modules/@img/sharp-libvips-darwin-arm64/**/*");

    // Windows keeps Linux for its WSL backend.
    const win = resolveDesktopFileExclusions("win", "x64");
    assert.notInclude(win, "!**/node_modules/onnxruntime-node/bin/napi-v6/win32/x64/**/*");
    assert.notInclude(win, "!**/node_modules/onnxruntime-node/bin/napi-v6/linux/x64/**/*");
    assert.include(win, "!**/node_modules/onnxruntime-node/bin/napi-v6/win32/arm64/**/*");
    assert.include(win, "!**/node_modules/onnxruntime-node/bin/napi-v6/darwin/arm64/**/*");

    // The binding loads libonnxruntime.1.dylib; only the versioned copy goes.
    assert.include(
      mac,
      "!**/node_modules/onnxruntime-node/bin/napi-v6/darwin/*/libonnxruntime.*.*.*.dylib",
    );

    const universal = resolveDesktopFileExclusions("mac", "universal");
    assert.notInclude(universal, "!**/node_modules/onnxruntime-node/bin/napi-v6/darwin/x64/**/*");
  });

  it.effect("applies platform-specific packaging to the build config", () =>
    Effect.gen(function* () {
      const mac = yield* createBuildConfig("mac", "arm64", "dmg", "1.2.3", false, undefined);
      const stableMac = yield* createBuildConfig("mac", "arm64", "dmg", "1.2.3", false, {
        entitlementsPath: "/tmp/entitlements.mac.plist",
        identity: "Apple Development: Local Developer (ABC1234567)",
      });
      const linux = yield* createBuildConfig("linux", "x64", "AppImage", "1.2.3", false, undefined);
      const win = yield* createBuildConfig("win", "x64", "nsis", "1.2.3", false, undefined);

      assert.notProperty(mac, "asarUnpack");
      assert.notProperty(linux, "asarUnpack");
      assert.deepStrictEqual(win.asarUnpack, WINDOWS_ASAR_UNPACK);
      const macConfig = mac.mac as Record<string, unknown>;
      const stableMacConfig = stableMac.mac as Record<string, unknown>;
      assert.equal(macConfig.identity, LOCAL_MAC_ADHOC_IDENTITY);
      assert.equal(stableMacConfig.identity, "Apple Development: Local Developer (ABC1234567)");
      assert.equal(stableMacConfig.entitlements, "/tmp/entitlements.mac.plist");
      assert.equal(macConfig.hardenedRuntime, true);
      assert.equal(macConfig.gatekeeperAssess, false);
      for (const config of [mac, linux, win]) {
        assert.deepStrictEqual(config.electronLanguages, DESKTOP_ELECTRON_LANGUAGES);
        assert.includeMembers(config.files as Array<string>, [...DESKTOP_FILE_EXCLUSIONS]);
      }
    }).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })))),
  );

  it("prefers a stable Apple Development identity for local macOS builds", () => {
    const identities = `
      1) 1111111111111111111111111111111111111111 "Developer ID Application: Release Team (ZZZ9999999)"
      2) 2222222222222222222222222222222222222222 "Apple Development: Local Developer (ABC1234567)"
         2 valid identities found
    `;

    assert.equal(
      selectLocalMacSigningIdentity(identities),
      "Apple Development: Local Developer (ABC1234567)",
    );
    assert.isUndefined(selectLocalMacSigningIdentity("0 valid identities found"));
  });

  it.effect("preserves both Linux icon resize failures with structural context", () => {
    const commands: Array<{ readonly command: string; readonly args: ReadonlyArray<string> }> = [];

    return Effect.gen(function* () {
      const error = yield* stageLinuxIconSize("source.png", "target.png", 512, false).pipe(
        Effect.provide(iconResizeSpawnerLayer(commands, [1, 2])),
        Effect.flip,
      );

      assert.instanceOf(error, LinuxIconResizeError);
      assert.equal(error.operation, "resize");
      assert.equal(error.iconSize, 512);
      assert.equal(error.primaryTool, "magick");
      assert.equal(error.fallbackTool, "convert");
      assert.include(error.message, "512x512");
      assert.include(error.message, "`magick`");
      assert.include(error.message, "`convert`");
      assert.notInclude(error.message, "non-zero exit code");

      assert.instanceOf(error.cause, AggregateError);
      const aggregateCause = error.cause as AggregateError;
      assert.lengthOf(aggregateCause.errors, 2);
      assert.strictEqual(aggregateCause.cause, aggregateCause.errors[0]);
      assert.instanceOf(aggregateCause.errors[0], BuildCommandFailedError);
      assert.instanceOf(aggregateCause.errors[1], BuildCommandFailedError);
      const primaryError = aggregateCause.errors[0] as BuildCommandFailedError;
      const fallbackError = aggregateCause.errors[1] as BuildCommandFailedError;
      assert.equal(primaryError.command, "magick linux icon 512x512");
      assert.equal(primaryError.exitCode, 1);
      assert.include(primaryError.message, "magick linux icon");
      assert.equal(fallbackError.command, "convert linux icon 512x512");
      assert.equal(fallbackError.exitCode, 2);
      assert.include(fallbackError.message, "convert linux icon");
      assert.deepStrictEqual(
        commands.map(({ command }) => command),
        ["magick", "convert"],
      );
    });
  });

  it.effect("signs macOS builds with Electron entitlements and no removed Clerk provisioning", () =>
    Effect.gen(function* () {
      const config = yield* createBuildConfig("mac", "arm64", "dmg", "1.2.3", true, {
        entitlementsPath: "/tmp/entitlements.mac.plist",
      });

      const mac = config.mac as Record<string, unknown>;
      assert.equal(config.appId, "com.sollacode.app");
      assert.equal(mac.entitlements, "/tmp/entitlements.mac.plist");
      assert.notProperty(mac, "provisioningProfile");
      assert.include(MAC_ENTITLEMENTS, "com.apple.security.cs.allow-jit");
      assert.include(MAC_ENTITLEMENTS, "com.apple.security.device.audio-input");
      assert.notInclude(MAC_ENTITLEMENTS, "associated-domains");
      assert.deepStrictEqual(mac.extendInfo, MACOS_PRIVACY_USAGE_DESCRIPTIONS);
      assert.property(mac.extendInfo as Record<string, unknown>, "NSAppDataUsageDescription");
      assert.notProperty(mac.extendInfo as Record<string, unknown>, "NSCameraUsageDescription");
      assert.notProperty(mac.extendInfo as Record<string, unknown>, "NSContactsUsageDescription");
      assert.notProperty(mac.extendInfo as Record<string, unknown>, "NSAppleMusicUsageDescription");
      // Only the production scheme. A shipped artifact claiming the
      // development scheme would register itself system-wide as the handler
      // for URLs it never serves.
      assert.deepStrictEqual(mac.protocols, [{ name: "Solla Code", schemes: ["sollacode"] }]);
      assert.notProperty(mac, "identity");
    }).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })))),
  );

  it.effect("keeps executable resource editing enabled for unsigned Windows builds", () =>
    Effect.gen(function* () {
      const config = yield* createBuildConfig("win", "x64", "nsis", "1.2.3", false, undefined);

      const win = config.win as Record<string, unknown>;
      assert.deepStrictEqual(config.nsis, {
        differentialPackage: false,
        include: "installer.nsh",
      });
      assert.equal(win.icon, "icon.ico");
      assert.equal(win.signAndEditExecutable, true);
      assert.notProperty(win, "azureSignOptions");
    }).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })))),
  );

  it("stages native helper resources outside the asar archive", () => {
    assert.deepStrictEqual(DESKTOP_EXTRA_RESOURCES, [
      {
        from: "apps/desktop/prod-resources/resource-monitor",
        to: "resource-monitor",
      },
      {
        from: "apps/desktop/prod-resources/app-update",
        to: "app-update",
      },
    ]);
    assert.deepStrictEqual(resolveDesktopExtraResources("mac"), [
      ...DESKTOP_EXTRA_RESOURCES,
      MACOS_SPEECH_TRANSCRIBER_EXTRA_RESOURCE,
    ]);
    assert.deepStrictEqual(WINDOWS_ELEVATION_SERVICE_EXTRA_RESOURCE, {
      from: "apps/desktop/prod-resources/windows-elevation-service",
      to: "windows-elevation-service",
    });
    assert.deepStrictEqual(resolveDesktopExtraResources("win"), [
      ...DESKTOP_EXTRA_RESOURCES,
      WINDOWS_ELEVATION_SERVICE_EXTRA_RESOURCE,
    ]);
    assert.deepStrictEqual(resolveMacSpeechTranscriberTargets("arm64"), ["arm64-apple-macosx26.0"]);
    assert.deepStrictEqual(resolveMacSpeechTranscriberTargets("universal"), [
      "arm64-apple-macosx26.0",
      "x86_64-apple-macosx26.0",
    ]);
    assert.deepStrictEqual(resolveResourceMonitorRustTargets("mac", "universal"), [
      "aarch64-apple-darwin",
      "x86_64-apple-darwin",
    ]);
    assert.deepStrictEqual(resolveResourceMonitorRustTargets("linux", "x64"), [
      "x86_64-unknown-linux-gnu",
    ]);
    assert.deepStrictEqual(resolveResourceMonitorRustTargets("win", "arm64"), [
      "aarch64-pc-windows-msvc",
    ]);
    assert.equal(resourceMonitorExecutableName("mac"), "t3-resource-monitor");
    assert.equal(resourceMonitorExecutableName("win"), "t3-resource-monitor.exe");
  });
  it("promotes target fff binaries to direct staged dependencies", () => {
    assert.deepStrictEqual(resolveFffNativeDependencies("mac", "arm64", "0.9.4"), {
      "@ff-labs/fff-bin-darwin-arm64": "0.9.4",
    });
    assert.deepStrictEqual(resolveFffNativeDependencies("mac", "universal", "0.9.4"), {
      "@ff-labs/fff-bin-darwin-arm64": "0.9.4",
      "@ff-labs/fff-bin-darwin-x64": "0.9.4",
    });
    assert.deepStrictEqual(resolveFffNativeDependencies("win", "x64", "0.9.4"), {
      "@ff-labs/fff-bin-win32-x64": "0.9.4",
    });
    assert.deepStrictEqual(resolveFffNativeDependencies("linux", "x64", "0.9.4"), {
      "@ff-labs/fff-bin-linux-x64-gnu": "0.9.4",
      "@ff-labs/fff-bin-linux-x64-musl": "0.9.4",
    });
    assert.deepStrictEqual(resolveFffNativeDependencies("linux", "arm64", "0.9.4"), {
      "@ff-labs/fff-bin-linux-arm64-gnu": "0.9.4",
      "@ff-labs/fff-bin-linux-arm64-musl": "0.9.4",
    });
  });

  it("derives the electron-builder package manager user agent from packageManager", () => {
    assert.equal(resolvePackageManagerUserAgent("pnpm@11.10.0"), "pnpm/11.10.0");
    assert.equal(resolvePackageManagerUserAgent(" yarn@4.9.2 "), "yarn/4.9.2");
    assert.equal(resolvePackageManagerUserAgent("pnpm"), "pnpm");
  });

  it.effect("fails a command that outlives its timeout even when it cannot be stopped", () => {
    const events: Array<string> = [];
    return Effect.gen(function* () {
      const fiber = yield* runCommand(ChildProcess.make("electron-builder", []), {
        label: "electron-builder",
        verbose: false,
        timeoutMinutes: 5,
      }).pipe(Effect.provide(stuckSpawnerLayer(events, { cleanupHangs: true })), Effect.forkChild);

      yield* TestClock.adjust(Duration.minutes(4));
      assert.isUndefined(fiber.pollUnsafe());
      assert.deepStrictEqual(events, ["spawned"]);

      // The timeout starts the stop; the stop's own bound then gives up on it.
      yield* TestClock.adjust(Duration.minutes(1));
      yield* TestClock.adjust(Duration.seconds(30));
      const error = yield* Effect.flip(Fiber.join(fiber));

      assert.deepStrictEqual(events, ["spawned", "cleanup started"]);
      assert.instanceOf(error, BuildCommandTimedOutError);
      assert.equal(error.command, "electron-builder");
      assert.include(error.message, "5 minutes");
      assert.include(error.message, "T3CODE_DESKTOP_BUILDER_TIMEOUT_MINUTES");
    });
  });

  it.effect("reports a timeout, not an interruption, when the stopped command exits", () => {
    const events: Array<string> = [];
    return Effect.gen(function* () {
      const fiber = yield* runCommand(ChildProcess.make("electron-builder", []), {
        label: "electron-builder",
        verbose: false,
        timeoutMinutes: 5,
      }).pipe(Effect.provide(stuckSpawnerLayer(events, { cleanupHangs: false })), Effect.forkChild);

      yield* TestClock.adjust(Duration.minutes(5));
      const error = yield* Effect.flip(Fiber.join(fiber));

      assert.deepStrictEqual(events, ["spawned", "cleanup started"]);
      assert.instanceOf(error, BuildCommandTimedOutError);
    });
  });

  it.effect("lets a command that finishes in time succeed", () => {
    const commands: Array<{ readonly command: string; readonly args: ReadonlyArray<string> }> = [];
    return runCommand(ChildProcess.make("electron-builder", []), {
      label: "electron-builder",
      verbose: false,
      timeoutMinutes: 5,
    }).pipe(
      Effect.provide(iconResizeSpawnerLayer(commands, [0])),
      Effect.tap(() => Effect.sync(() => assert.lengthOf(commands, 1))),
    );
  });

  it.effect("reads the electron-builder timeout from the environment", () => {
    const resolveWithEnv = (value: string) =>
      resolveBuildOptions({
        platform: Option.some("mac"),
        target: Option.none(),
        arch: Option.some("arm64"),
        buildVersion: Option.none(),
        outputDir: Option.none(),
        skipBuild: Option.none(),
        keepStage: Option.none(),
        signed: Option.none(),
        verbose: Option.none(),
        wslPrebuild: Option.none(),
        resourceMonitorPrebuild: Option.none(),
        payloadManifestOut: Option.none(),
        builderTimeoutMinutes: Option.none(),
      }).pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({ env: { T3CODE_DESKTOP_BUILDER_TIMEOUT_MINUTES: value } }),
          ),
        ),
      );
    return Effect.gen(function* () {
      const resolved = yield* resolveWithEnv("12.5");
      assert.equal(resolved.builderTimeoutMinutes, 12.5);
      assert.isTrue(Exit.isFailure(yield* Effect.exit(resolveWithEnv("0"))));
    });
  });

  it.effect("refuses NSIS templates whose paths exceed MAX_PATH before building", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "nsis-path-" });

      const shortTemplates = path.join(root, "short", "templates", "nsis");
      yield* fs.makeDirectory(path.join(shortTemplates, "include"), { recursive: true });
      yield* fs.writeFileString(path.join(shortTemplates, "include", "StdUtils.nsh"), "");
      yield* assertNsisTemplatePathsFit(shortTemplates);

      // Size the folder name so the deepest template is one character over.
      const deepFile = "allowOnlyOneInstallerInstance.nsh";
      const fixedLength = path.join(root, "x", "templates", "nsis", "include", deepFile).length - 1;
      const longTemplates = path.join(
        root,
        "p".repeat(NSIS_TEMPLATE_PATH_LIMIT + 1 - fixedLength),
        "templates",
        "nsis",
      );
      yield* fs.makeDirectory(path.join(longTemplates, "include"), { recursive: true });
      yield* fs.writeFileString(path.join(longTemplates, "include", "StdUtils.nsh"), "");
      yield* fs.writeFileString(path.join(longTemplates, "include", deepFile), "");

      const error = yield* Effect.flip(assertNsisTemplatePathsFit(longTemplates));
      assert.instanceOf(error, NsisTemplatePathTooLongError);
      assert.equal(error.length, NSIS_TEMPLATE_PATH_LIMIT + 1);
      assert.equal(error.path, path.join(longTemplates, "include", deepFile));
      assert.include(error.message, "--config.virtual-store-dir-max-length=40");
    }).pipe(Effect.scoped),
  );

  it.effect("resolves default platform and architecture from host references", () =>
    Effect.gen(function* () {
      const resolved = yield* resolveBuildOptions({
        platform: Option.none(),
        target: Option.none(),
        arch: Option.none(),
        buildVersion: Option.none(),
        outputDir: Option.none(),
        skipBuild: Option.none(),
        keepStage: Option.none(),
        signed: Option.none(),
        verbose: Option.none(),
        wslPrebuild: Option.none(),
        resourceMonitorPrebuild: Option.none(),
        payloadManifestOut: Option.none(),
        builderTimeoutMinutes: Option.none(),
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(HostProcessPlatform, "win32"),
            Layer.succeed(HostProcessArchitecture, "x64"),
            ConfigProvider.layer(
              ConfigProvider.fromEnv({
                env: {
                  PROCESSOR_ARCHITECTURE: "AMD64",
                  PROCESSOR_ARCHITEW6432: "ARM64",
                },
              }),
            ),
          ),
        ),
      );

      assert.equal(resolved.platform, "win");
      assert.equal(resolved.target, "nsis");
      assert.equal(resolved.arch, "arm64");
      assert.equal(resolved.builderTimeoutMinutes, DEFAULT_BUILDER_TIMEOUT_MINUTES);
    }),
  );

  it.effect("rejects universal builds on Linux and Windows before staging binaries", () =>
    Effect.gen(function* () {
      for (const platform of ["linux", "win"] as const) {
        const error = yield* Effect.flip(
          resolveBuildOptions({
            platform: Option.some(platform),
            target: Option.none(),
            arch: Option.some("universal"),
            buildVersion: Option.none(),
            outputDir: Option.none(),
            skipBuild: Option.none(),
            keepStage: Option.none(),
            signed: Option.none(),
            verbose: Option.none(),
            wslPrebuild: Option.none(),
            resourceMonitorPrebuild: Option.none(),
            payloadManifestOut: Option.none(),
            builderTimeoutMinutes: Option.none(),
          }),
        );

        assert.instanceOf(error, UnsupportedDesktopBuildArchitectureError);
        assert.deepStrictEqual(error.supportedArchitectures, ["x64", "arm64"]);
      }
    }),
  );

  it.effect("preserves explicit false boolean flags over true env defaults", () =>
    Effect.gen(function* () {
      const resolved = yield* resolveBuildOptions({
        platform: Option.some("mac"),
        target: Option.none(),
        arch: Option.some("arm64"),
        buildVersion: Option.none(),
        outputDir: Option.some("release-test"),
        skipBuild: Option.some(false),
        keepStage: Option.some(false),
        signed: Option.some(false),
        verbose: Option.some(false),
        wslPrebuild: Option.none(),
        resourceMonitorPrebuild: Option.none(),
        payloadManifestOut: Option.none(),
        builderTimeoutMinutes: Option.none(),
      }).pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env: {
                T3CODE_DESKTOP_SKIP_BUILD: "true",
                T3CODE_DESKTOP_KEEP_STAGE: "true",
                T3CODE_DESKTOP_SIGNED: "true",
                T3CODE_DESKTOP_VERBOSE: "true",
              },
            }),
          ),
        ),
      );

      assert.equal(resolved.skipBuild, false);
      assert.equal(resolved.keepStage, false);
      assert.equal(resolved.signed, false);
      assert.equal(resolved.verbose, false);
    }),
  );
  it.effect("accepts a payload manifest only for Windows builds", () =>
    Effect.gen(function* () {
      const input = (platform: "mac" | "linux" | "win") => ({
        platform: Option.some(platform),
        target: Option.none(),
        arch: Option.some("x64" as const),
        buildVersion: Option.none(),
        outputDir: Option.none(),
        skipBuild: Option.none(),
        keepStage: Option.none(),
        signed: Option.none(),
        verbose: Option.none(),
        wslPrebuild: Option.none(),
        resourceMonitorPrebuild: Option.none(),
        payloadManifestOut: Option.some("release/windows-payload.json"),
        builderTimeoutMinutes: Option.none(),
      });

      const resolved = yield* resolveBuildOptions(input("win"));
      assert.isTrue(resolved.payloadManifestOut?.endsWith("release/windows-payload.json"));
      // Resolved against the repo root, so the build's cwd never matters.
      assert.notEqual(resolved.payloadManifestOut, "release/windows-payload.json");

      for (const platform of ["mac", "linux"] as const) {
        const error = yield* Effect.flip(resolveBuildOptions(input(platform)));
        assert.instanceOf(error, PayloadManifestUnsupportedPlatformError);
        assert.equal(error.platform, platform);
      }
    }),
  );
  it.effect("fingerprints every Windows payload file and names a missing one", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "windows-payload-" });
      const unpackedDir = path.join(root, "win-unpacked");
      const outputPath = path.join(root, "out", "windows-payload.json");
      const write = (payloadPath: string, content: string) =>
        Effect.gen(function* () {
          const filePath = path.join(unpackedDir, ...payloadPath.split("/"));
          yield* fs.makeDirectory(path.dirname(filePath), { recursive: true });
          yield* fs.writeFileString(filePath, content);
        });

      const [asar, ...rest] = WINDOWS_PAYLOAD_FILES;
      yield* write(asar, "abc");
      const missing = yield* Effect.flip(writeWindowsPayloadManifest({ unpackedDir, outputPath }));
      assert.instanceOf(missing, WindowsPayloadFileMissingError);
      assert.equal(missing.payloadPath, rest[0]);
      assert.isFalse(yield* fs.exists(outputPath));

      for (const payloadPath of rest) yield* write(payloadPath, "");
      yield* writeWindowsPayloadManifest({ unpackedDir, outputPath });
      const manifest = parseWindowsPayloadManifest(yield* fs.readFileString(outputPath));
      assert.deepStrictEqual(
        manifest.files.map((file) => file.path),
        [...WINDOWS_PAYLOAD_FILES],
      );
      // Known SHA-256 vectors for "abc" and the empty string.
      assert.equal(
        manifest.files[0]?.sha256,
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
      );
      assert.equal(
        manifest.files[1]?.sha256,
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      );
    }).pipe(Effect.scoped),
  );

  it.effect(
    "disables remote signing timestamps only on local unsigned macOS builds and supports compression override",
    () =>
      Effect.gen(function* () {
        const localMac = yield* createBuildConfig(
          "mac",
          "arm64",
          "dir",
          "1.2.3",
          false,
          undefined,
          {
            skipNpmRebuild: true,
          },
        );
        const signedMac = yield* createBuildConfig("mac", "arm64", "dmg", "1.2.3", true, {
          entitlementsPath: "/tmp/entitlements.mac.plist",
        });
        const fastWin = yield* createBuildConfig("win", "x64", "nsis", "1.2.3", false, undefined, {
          compression: "store",
        });
        const defaultWin = yield* createBuildConfig(
          "win",
          "x64",
          "nsis",
          "1.2.3",
          false,
          undefined,
        );

        assert.equal((localMac.mac as Record<string, unknown>).timestamp, "none");
        assert.equal(localMac.npmRebuild, false);
        assert.notProperty(signedMac.mac as Record<string, unknown>, "timestamp");
        assert.notProperty(signedMac, "npmRebuild");
        assert.equal(fastWin.compression, "store");
        assert.notProperty(defaultWin, "compression");
      }).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })))),
  );

  it.effect("resolves cache directory, no-cache, and compression flags from CLI and env", () =>
    Effect.gen(function* () {
      const fromEnv = yield* resolveBuildOptions({
        platform: Option.some("win"),
        target: Option.none(),
        arch: Option.some("x64"),
        buildVersion: Option.none(),
        outputDir: Option.none(),
        skipBuild: Option.none(),
        keepStage: Option.none(),
        signed: Option.none(),
        verbose: Option.none(),
        wslPrebuild: Option.none(),
        resourceMonitorPrebuild: Option.none(),
        payloadManifestOut: Option.none(),
        builderTimeoutMinutes: Option.none(),
      }).pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env: {
                T3CODE_DESKTOP_COMPRESSION: "store",
                T3CODE_DESKTOP_CACHE_DIR: ".solla-cache/custom-desktop",
              },
            }),
          ),
        ),
      );
      assert.equal(fromEnv.compression, "store");
      assert.isTrue(fromEnv.cacheDir?.endsWith(".solla-cache/custom-desktop"));

      const disabled = yield* resolveBuildOptions({
        platform: Option.some("mac"),
        target: Option.none(),
        arch: Option.some("arm64"),
        buildVersion: Option.none(),
        outputDir: Option.none(),
        skipBuild: Option.none(),
        keepStage: Option.none(),
        signed: Option.none(),
        verbose: Option.none(),
        wslPrebuild: Option.none(),
        resourceMonitorPrebuild: Option.none(),
        payloadManifestOut: Option.none(),
        builderTimeoutMinutes: Option.none(),
        noCache: Option.some(true),
      }).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))));
      assert.isUndefined(disabled.cacheDir);
    }),
  );

  it("resolves unpacked output locations for --target dir across platforms", () => {
    assert.deepStrictEqual(resolveDirTargetOutputSpec("mac", "arm64", "1.2.3"), {
      candidateSourcePaths: ["mac-arm64/Solla Code.app", "mac/Solla Code.app"],
      outputName: "Solla-Code-1.2.3-arm64.app",
    });
    assert.deepStrictEqual(resolveDirTargetOutputSpec("mac", "x64", "1.2.3"), {
      candidateSourcePaths: ["mac/Solla Code.app", "mac-x64/Solla Code.app"],
      outputName: "Solla-Code-1.2.3-x64.app",
    });
    assert.deepStrictEqual(resolveDirTargetOutputSpec("win", "x64", "1.2.3"), {
      candidateSourcePaths: ["win-unpacked"],
      outputName: "Solla-Code-1.2.3-x64-unpacked",
    });
    assert.deepStrictEqual(resolveDirTargetOutputSpec("linux", "x64", "1.2.3"), {
      candidateSourcePaths: ["linux-unpacked", "linux-x64-unpacked"],
      outputName: "Solla-Code-1.2.3-x64-unpacked",
    });
  });

  it("classifies transient macOS DMG detach contention errors", () => {
    assert.isTrue(
      isRetryableMacDmgDetachFailure(
        new BuildCommandFailedError({
          command: "electron-builder",
          exitCode: 1,
          stderrTail:
            'dmgbuild.core.DMGError: Unable to detach device cleanly: hdiutil: couldn\'t eject "disk2" - Resource busy',
        }),
      ),
    );
    assert.isTrue(
      isRetryableMacDmgDetachFailure(
        new BuildCommandFailedError({
          command: "electron-builder",
          exitCode: 1,
          stdoutTail: 'hdiutil: couldn\'t eject "disk4" - Resource busy',
        }),
      ),
    );
    assert.isFalse(
      isRetryableMacDmgDetachFailure(
        new BuildCommandFailedError({
          command: "electron-builder",
          exitCode: 1,
          stderrTail: "codesign failed: unknown signing identity",
        }),
      ),
    );
  });

  it.effect(
    "retries macOS electron-builder on transient DMG detach contention and cleans up volumes",
    () => {
      let attempts = 0;
      const cleanedProducts: string[] = [];
      const layer = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() => {
          attempts += 1;
          if (attempts === 1) {
            return Effect.succeed(
              ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(1),
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
                isRunning: Effect.succeed(false),
                kill: () => Effect.void,
                unref: Effect.succeed(Effect.void),
                stdin: Sink.drain,
                stdout: Stream.empty,
                stderr: Stream.make(
                  new TextEncoder().encode(
                    'dmgbuild.core.DMGError: Unable to detach device cleanly: hdiutil: couldn\'t eject "disk2" - Resource busy\n',
                  ),
                ),
                all: Stream.empty,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
              }),
            );
          }
          return Effect.succeed(mockProcess(0));
        }),
      );

      return runElectronBuilderWithMacDmgRetry({
        platform: "mac",
        productName: "Solla Code",
        makeCommand: () => ChildProcess.make("electron-builder", []),
        label: "electron-builder",
        verbose: false,
        retryDelaySeconds: () => 0,
        cleanupVolumes: (productName) =>
          Effect.sync(() => {
            cleanedProducts.push(productName);
          }),
      }).pipe(
        Effect.andThen(
          Effect.sync(() => {
            assert.equal(attempts, 2);
            assert.deepStrictEqual(cleanedProducts, ["Solla Code"]);
          }),
        ),
        Effect.provide(layer),
      );
    },
  );

  it.effect("does not retry non-DMG failures or non-macOS builds and caps DMG retries", () =>
    Effect.gen(function* () {
      let nonDmgAttempts = 0;
      const nonDmgLayer = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() => {
          nonDmgAttempts += 1;
          return Effect.succeed(mockProcess(1));
        }),
      );
      const nonDmgExit = yield* Effect.exit(
        runElectronBuilderWithMacDmgRetry({
          platform: "mac",
          productName: "Solla Code",
          makeCommand: () => ChildProcess.make("electron-builder", []),
          label: "electron-builder",
          verbose: false,
          retryDelaySeconds: () => 0,
          cleanupVolumes: () => Effect.void,
        }).pipe(Effect.provide(nonDmgLayer)),
      );
      assert.isTrue(Exit.isFailure(nonDmgExit));
      assert.equal(nonDmgAttempts, 1);

      let persistentDmgAttempts = 0;
      const persistentDmgLayer = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() => {
          persistentDmgAttempts += 1;
          return Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(1),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.empty,
              stderr: Stream.make(
                new TextEncoder().encode(
                  'dmgbuild.core.DMGError: Unable to detach device cleanly: hdiutil: couldn\'t eject "disk2" - Resource busy\n',
                ),
              ),
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            }),
          );
        }),
      );
      const persistentExit = yield* Effect.exit(
        runElectronBuilderWithMacDmgRetry({
          platform: "mac",
          productName: "Solla Code",
          makeCommand: () => ChildProcess.make("electron-builder", []),
          label: "electron-builder",
          verbose: false,
          retryDelaySeconds: () => 0,
          cleanupVolumes: () => Effect.void,
        }).pipe(Effect.provide(persistentDmgLayer)),
      );
      assert.isTrue(Exit.isFailure(persistentExit));
      assert.equal(persistentDmgAttempts, MAC_DMG_DETACH_RETRY_MAX_ATTEMPTS);

      let linuxAttempts = 0;
      const linuxLayer = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() => {
          linuxAttempts += 1;
          return Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(1),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.empty,
              stderr: Stream.make(new TextEncoder().encode("Unable to detach device cleanly")),
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            }),
          );
        }),
      );
      const linuxExit = yield* Effect.exit(
        runElectronBuilderWithMacDmgRetry({
          platform: "linux",
          productName: "Solla Code",
          makeCommand: () => ChildProcess.make("electron-builder", []),
          label: "electron-builder",
          verbose: false,
          retryDelaySeconds: () => 0,
          cleanupVolumes: () => Effect.void,
        }).pipe(Effect.provide(linuxLayer)),
      );
      assert.isTrue(Exit.isFailure(linuxExit));
      assert.equal(linuxAttempts, 1);
    }),
  );
});
