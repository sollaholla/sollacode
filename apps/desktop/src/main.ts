for (const stream of [process.stdout, process.stderr]) {
  stream.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code !== "EPIPE") throw err;
  });
}

import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Version output must flush before Electron exits, without acquiring the runtime.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as Electron from "electron";

import * as NetService from "@t3tools/shared/Net";
import { restoreInheritedClaudeEnvironment } from "@t3tools/shared/claudeEnvironment";
import { HostProcessArchitecture, HostProcessPlatform } from "@t3tools/shared/hostProcess";
import { resolveRemoteT3CliPackageSpec } from "@t3tools/ssh/command";
import type { RemoteT3RunnerOptions } from "@t3tools/ssh/tunnel";
import serverPackageJson from "../../server/package.json" with { type: "json" };

import * as DesktopIpc from "./ipc/DesktopIpc.ts";
import * as ElectronApp from "./electron/ElectronApp.ts";
import * as ElectronDialog from "./electron/ElectronDialog.ts";
import * as ElectronMenu from "./electron/ElectronMenu.ts";
import * as ElectronPowerMonitor from "./electron/ElectronPowerMonitor.ts";
import * as ElectronProtocol from "./electron/ElectronProtocol.ts";
import * as ElectronSafeStorage from "./electron/ElectronSafeStorage.ts";
import * as ElectronShell from "./electron/ElectronShell.ts";
import * as ElectronTheme from "./electron/ElectronTheme.ts";
import * as ElectronWindow from "./electron/ElectronWindow.ts";
import * as DesktopApp from "./app/DesktopApp.ts";
import { disabledCaptureFeatures } from "./app/DesktopCaptureCompatibility.ts";
import * as DesktopAppIdentity from "./app/DesktopAppIdentity.ts";
import * as DesktopLaunchAtStartup from "./app/DesktopLaunchAtStartup.ts";
import * as DesktopConnectionCatalogStore from "./app/DesktopConnectionCatalogStore.ts";
import * as DesktopApplicationMenu from "./window/DesktopApplicationMenu.ts";
import * as DesktopMenuBar from "./window/DesktopMenuBar.ts";
import * as DesktopAssets from "./app/DesktopAssets.ts";
import * as DesktopBackendConfiguration from "./backend/DesktopBackendConfiguration.ts";
import * as DesktopBackendPool from "./backend/DesktopBackendPool.ts";
import * as DesktopLocalEnvironmentAuth from "./backend/DesktopLocalEnvironmentAuth.ts";
import * as DesktopNetworkInterfaces from "./backend/DesktopNetworkInterfaces.ts";
import * as DesktopEnvironment from "./app/DesktopEnvironment.ts";
import { resolveDesktopReleaseChannel } from "./app/DesktopReleaseChannel.ts";
import * as DesktopLifecycle from "./app/DesktopLifecycle.ts";
import * as DesktopShutdown from "./app/DesktopShutdown.ts";
import * as DesktopObservability from "./app/DesktopObservability.ts";
import * as DesktopServerExposure from "./backend/DesktopServerExposure.ts";
import * as DesktopClientSettings from "./settings/DesktopClientSettings.ts";
import * as DesktopSavedEnvironments from "./settings/DesktopSavedEnvironments.ts";
import * as DesktopAppSettings from "./settings/DesktopAppSettings.ts";
import * as DesktopShellEnvironment from "./shell/DesktopShellEnvironment.ts";
import * as DesktopSshEnvironment from "./ssh/DesktopSshEnvironment.ts";
import * as DesktopSshPasswordPrompts from "./ssh/DesktopSshPasswordPrompts.ts";
import * as DesktopState from "./app/DesktopState.ts";
import * as DesktopTelemetryPublisher from "./telemetry/DesktopTelemetryPublisher.ts";
import * as HostMemory from "./telemetry/hostMemory.ts";
import * as BrowserSession from "./preview/BrowserSession.ts";
import * as PreviewManager from "./preview/Manager.ts";
import * as BrowserArtifactsRetention from "./preview/browserArtifactsRetention.ts";
import * as BrowserCacheMaintenance from "./preview/browserCacheMaintenance.ts";
import * as RuntimeMaintenance from "./storage/runtimeMaintenance.ts";
import * as BrowserCredentialVault from "./preview/BrowserCredentialVault.ts";
import * as BrowserPasskeyVault from "./preview/BrowserPasskeyVault.ts";
import * as DesktopWindow from "./window/DesktopWindow.ts";
import * as OrchestratorBubbleWindow from "./window/OrchestratorBubbleWindow.ts";
import * as DesktopWslBackend from "./wsl/DesktopWslBackend.ts";
import * as DesktopWslEnvironment from "./wsl/DesktopWslEnvironment.ts";
import * as DesktopLanDiscovery from "./network/DesktopLanDiscovery.ts";

// An agent can launch or update this app. Its session proxy dies with that
// agent and must never become the API upstream for the next app/backend.
restoreInheritedClaudeEnvironment(process.env);

// This must happen synchronously during module initialization. Windows shell
// environment discovery is asynchronous and can otherwise cross Electron's
// ready boundary before the capture backend override is registered.
const disabledCaptureFeatureList = disabledCaptureFeatures(Effect.runSync(HostProcessPlatform));
if (disabledCaptureFeatureList) {
  Electron.app.commandLine.appendSwitch("disable-features", disabledCaptureFeatureList);
}

// Opt-in Chromium remote debugging. The renderer's own UI is otherwise
// unobservable from outside the app: a native `sample` resolves JIT frames to
// `???`, so a visual regression like 0.1.395's black browser panels could only
// be found by a human looking at the screen. Off unless the port is asked for
// explicitly, since an open debugging port is full control of the renderer.
const remoteDebuggingPort = process.env.SOLLA_REMOTE_DEBUG_PORT?.trim();
if (remoteDebuggingPort && /^\d{2,5}$/.test(remoteDebuggingPort)) {
  Electron.app.commandLine.appendSwitch("remote-debugging-port", remoteDebuggingPort);
  Electron.app.commandLine.appendSwitch(
    "remote-allow-origins",
    "http://127.0.0.1:*,http://localhost:*",
  );
}

// Native crashes leave nothing behind on their own. The main process died
// once on 0.1.332 with a SIGSEGV inside a Chromium runloop task, and all that
// survived was an OS report whose Electron frames resolve to the nearest
// exported symbol — enough to see it was a main-thread native fault, not
// enough to name the call. Crashpad writes a real minidump next to the app's
// own state instead, and `child-process-gone` is otherwise invisible: a GPU or
// utility process can die and take features with it while the logs stay quiet.
//
// Reporting stays local. `uploadToServer: false` keeps dumps on the machine —
// this collects evidence for the person running the app, it does not phone
// home.
Electron.crashReporter.start({ uploadToServer: false });

Electron.app.on("child-process-gone", (_event, details) => {
  Effect.runSync(
    Effect.logWarning("desktop.childProcessGone", {
      type: details.type,
      reason: details.reason,
      exitCode: details.exitCode,
      ...(details.serviceName === undefined ? {} : { serviceName: details.serviceName }),
      ...(details.name === undefined ? {} : { name: details.name }),
    }),
  );
});

// Do not rename the app here.
//
// `app.getName()` looks like a cosmetic label, but Electron derives two
// durable things from it: `userData`/`sessionData` (`appData/<name>`), and the
// keyring entry `safeStorage` encrypts with. Renaming relocated every profile
// and cache to an empty directory, and left `connection-catalog.json` — written
// under the old name's key — undecryptable, so the app started with no
// connections and therefore no projects and no threads at all.
//
// Chromium's cookie store does key on the bundle name, which is the mismatch
// this rename was reaching for, but the cost is losing the user's workspace.
// Any future fix there must not move `userData` or change the `safeStorage`
// key.

// Custom schemes must be registered before Electron becomes ready. Marking
// them standard and CORS-capable gives renderer assets a real same-origin
// identity instead of Chromium's opaque `null` origin.
Electron.protocol.registerSchemesAsPrivileged(
  [ElectronProtocol.DESKTOP_PRODUCTION_SCHEME, ElectronProtocol.DESKTOP_DEVELOPMENT_SCHEME].map(
    (scheme) => ({
      scheme,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
        // Artifacts and file previews reach the renderer through this scheme;
        // <video> and <audio> only play from a scheme that can stream.
        stream: true,
      },
    }),
  ),
);

const developmentRoot = process.argv
  .find((argument) => argument.startsWith("--t3code-dev-root="))
  ?.slice("--t3code-dev-root=".length);

if (process.argv.includes("--version")) {
  try {
    NodeFS.writeSync(process.stdout.fd, `${Electron.app.getVersion()}\n`);
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "EPIPE") throw error;
  }
  Electron.app.exit(0);
}

const desktopEnvironmentLayer = Layer.unwrap(
  Effect.gen(function* () {
    const metadata = yield* Effect.service(ElectronApp.ElectronApp).pipe(
      Effect.flatMap((app) => app.metadata),
    );
    const platform = yield* HostProcessPlatform;
    const processArch = yield* HostProcessArchitecture;
    return DesktopEnvironment.layer({
      dirname: __dirname,
      homeDirectory: NodeOS.homedir(),
      platform,
      processArch,
      ...(developmentRoot ? { developmentRoot } : {}),
      ...metadata,
    });
  }),
);

const resolveDesktopSshCliRunner = (
  environment: DesktopEnvironment.DesktopEnvironment["Service"],
): RemoteT3RunnerOptions => {
  const devRemoteEntryPath = Option.getOrUndefined(environment.devRemoteT3ServerEntryPath);
  if (environment.isDevelopment && devRemoteEntryPath !== undefined) {
    return {
      nodeScriptPath: devRemoteEntryPath,
      nodeEngineRange: serverPackageJson.engines.node,
    };
  }
  return {
    packageSpec: resolveRemoteT3CliPackageSpec({
      appVersion: environment.appVersion,
      releaseChannel: resolveDesktopReleaseChannel(environment.appVersion),
      isDevelopment: environment.isDevelopment,
    }),
    nodeEngineRange: serverPackageJson.engines.node,
  };
};

const desktopSshEnvironmentLayer = Layer.unwrap(
  Effect.gen(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    return DesktopSshEnvironment.layer({
      resolveCliRunner: Effect.succeed(resolveDesktopSshCliRunner(environment)),
    });
  }),
);

const electronLayer = Layer.mergeAll(
  ElectronApp.layer,
  ElectronDialog.layer,
  ElectronMenu.layer,
  ElectronPowerMonitor.layer,
  ElectronProtocol.layer,
  ElectronSafeStorage.layer,
  ElectronShell.layer,
  ElectronTheme.layer,
  ElectronWindow.layer,
);

const desktopIpcLayer = Layer.effect(
  DesktopIpc.DesktopIpc,
  Effect.gen(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const electronWindow = yield* ElectronWindow.ElectronWindow;
    const allowedAppUrls = [ElectronProtocol.getDesktopUrl(environment.isDevelopment)];
    return DesktopIpc.make(Electron.ipcMain, {
      authorizeSender: ({ channel, event }) =>
        DesktopIpc.isAuthorizedDesktopIpcSender({
          channel,
          event,
          allowedAppUrls,
          isKnownAppSender: (sender) => {
            const ownerWindow = Electron.BrowserWindow.fromWebContents(
              sender as unknown as Electron.WebContents,
            );
            return ownerWindow !== null && !ownerWindow.isDestroyed();
          },
          isAuxiliarySender: (sender) => {
            const ownerWindow = Electron.BrowserWindow.fromWebContents(
              sender as unknown as Electron.WebContents,
            );
            return ownerWindow !== null && electronWindow.isAuxiliaryWindowId(ownerWindow.id);
          },
        }),
    });
  }),
);

const desktopFoundationLayer = Layer.mergeAll(
  DesktopState.layer,
  DesktopShutdown.layer,
  DesktopAppSettings.layer,
  DesktopClientSettings.layer,
  DesktopConnectionCatalogStore.layer.pipe(Layer.provideMerge(DesktopSavedEnvironments.layer)),
  DesktopAssets.layer,
  DesktopObservability.layer,
  desktopIpcLayer,
).pipe(Layer.provideMerge(desktopEnvironmentLayer));

const desktopSshLayer = desktopSshEnvironmentLayer.pipe(
  Layer.provideMerge(DesktopSshPasswordPrompts.layer()),
);

const desktopServerExposureLayer = DesktopServerExposure.layer.pipe(
  Layer.provideMerge(DesktopNetworkInterfaces.layer),
  Layer.provideMerge(desktopFoundationLayer),
);

const desktopPreviewLayer = Layer.mergeAll(
  PreviewManager.layer,
  BrowserCredentialVault.layer,
  BrowserArtifactsRetention.layer,
  BrowserCacheMaintenance.layer,
  RuntimeMaintenance.layer,
).pipe(
  Layer.provideMerge(BrowserSession.layer),
  Layer.provideMerge(BrowserPasskeyVault.layer),
  Layer.provideMerge(desktopFoundationLayer),
);

const desktopWindowLayer = DesktopMenuBar.layer.pipe(
  Layer.provideMerge(Layer.mergeAll(DesktopWindow.layer, OrchestratorBubbleWindow.layer)),
  Layer.provideMerge(desktopServerExposureLayer),
  Layer.provideMerge(desktopPreviewLayer),
);

// Pool layer instantiates the backend factory once for the Windows
// primary instance and exposes it via pool.primary. Consumers go through
// the pool now; the legacy DesktopBackendManager service is gone. The
// WSL second instance gets registered later in the migration. See
// DesktopBackendPool.ts header for the full rollout plan.
const desktopBackendLayer = DesktopBackendPool.layer.pipe(
  Layer.provideMerge(DesktopAppIdentity.layer),
  Layer.provideMerge(DesktopBackendConfiguration.layer),
  Layer.provideMerge(DesktopWslEnvironment.layer),
  Layer.provideMerge(DesktopTelemetryPublisher.layer.pipe(Layer.provide(HostMemory.layer))),
  Layer.provideMerge(desktopWindowLayer),
);

// WSL orchestrator hangs off the backend layer because it needs the
// pool + configuration + serverExposure; it pulls NetService and the
// foundation services through the same provideMerge chain.
const desktopWslBackendLayer = DesktopWslBackend.layer.pipe(
  Layer.provideMerge(desktopBackendLayer),
);

const desktopLocalEnvironmentAuthLayer = DesktopLocalEnvironmentAuth.layer.pipe(
  Layer.provideMerge(desktopBackendLayer),
);

const desktopLanDiscoveryLayer = DesktopLanDiscovery.layer.pipe(
  Layer.provide(desktopServerExposureLayer),
);

const desktopApplicationLayer = Layer.mergeAll(
  DesktopLifecycle.layer,
  DesktopLaunchAtStartup.layer,
  DesktopApplicationMenu.layer,
  DesktopShellEnvironment.layer,
  desktopSshLayer,
  desktopLanDiscoveryLayer,
).pipe(
  Layer.provideMerge(desktopWslBackendLayer),
  Layer.provideMerge(desktopLocalEnvironmentAuthLayer),
);

const desktopRuntimeLayer = desktopApplicationLayer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeHttpClient.layerUndici),
  Layer.provideMerge(NetService.layer),
  Layer.provideMerge(electronLayer),
);

DesktopApp.program.pipe(Effect.provide(desktopRuntimeLayer), NodeRuntime.runMain);
