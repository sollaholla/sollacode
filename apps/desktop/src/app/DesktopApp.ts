import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as Electron from "electron";

import * as NetService from "@t3tools/shared/Net";
import * as Crypto from "effect/Crypto";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronProtocol from "../electron/ElectronProtocol.ts";
import { installDesktopIpcHandlers } from "../ipc/DesktopIpcHandlers.ts";
import * as DesktopAppIdentity from "./DesktopAppIdentity.ts";
import * as DesktopLaunchAtStartup from "./DesktopLaunchAtStartup.ts";
import { QUIT_RUNNING_APP_ARGUMENT } from "./DesktopLifecycle.logic.ts";
import * as DesktopApplicationMenu from "../window/DesktopApplicationMenu.ts";
import * as DesktopMenuBar from "../window/DesktopMenuBar.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as DesktopConnectionCatalogStore from "./DesktopConnectionCatalogStore.ts";
import * as DesktopSshEnvironment from "../ssh/DesktopSshEnvironment.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopLifecycle from "./DesktopLifecycle.ts";
import * as DesktopObservability from "./DesktopObservability.ts";
import * as DesktopShutdown from "./DesktopShutdown.ts";
import { recordWindowsDesktopShutdown } from "./DesktopShutdownDiagnostics.ts";
import * as DesktopServerExposure from "../backend/DesktopServerExposure.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopShellEnvironment from "../shell/DesktopShellEnvironment.ts";
import * as DesktopState from "./DesktopState.ts";
import * as DesktopWslBackend from "../wsl/DesktopWslBackend.ts";

const DEFAULT_DESKTOP_BACKEND_PORT = 3773;
const MAX_TCP_PORT = 65_535;
const DESKTOP_BACKEND_PORT_PROBE_HOSTS = ["127.0.0.1", "0.0.0.0", "::"] as const;

const makeDesktopRunId = Crypto.Crypto.pipe(
  Effect.flatMap((crypto) => crypto.randomUUIDv4),
  Effect.map((value) => value.replaceAll("-", "").slice(0, 12)),
);

export class DesktopBackendPortUnavailableError extends Schema.TaggedErrorClass<DesktopBackendPortUnavailableError>()(
  "DesktopBackendPortUnavailableError",
  {
    startPort: Schema.Int,
    maxPort: Schema.Int,
    hosts: Schema.Array(Schema.String),
  },
) {
  override get message(): string {
    return `No desktop backend port is available on hosts ${this.hosts.join(", ")} between ${this.startPort} and ${this.maxPort}.`;
  }
}

export class DesktopDevelopmentBackendPortRequiredError extends Schema.TaggedErrorClass<DesktopDevelopmentBackendPortRequiredError>()(
  "DesktopDevelopmentBackendPortRequiredError",
  {},
) {
  override get message(): string {
    return "T3CODE_PORT is required in desktop development.";
  }
}

const { logInfo: logBootstrapInfo, logWarning: logBootstrapWarning } =
  DesktopObservability.makeComponentLogger("desktop-bootstrap");

const { logInfo: logStartupInfo, logError: logStartupError } =
  DesktopObservability.makeComponentLogger("desktop-startup");

const resolveDesktopBackendPort = Effect.fn("resolveDesktopBackendPort")(function* (
  configuredPort: Option.Option<number>,
) {
  if (Option.isSome(configuredPort)) {
    return {
      port: configuredPort.value,
      selectedByScan: false,
    } as const;
  }

  const net = yield* NetService.NetService;
  for (let port = DEFAULT_DESKTOP_BACKEND_PORT; port <= MAX_TCP_PORT; port += 1) {
    let availableOnEveryHost = true;

    for (const host of DESKTOP_BACKEND_PORT_PROBE_HOSTS) {
      if (!(yield* net.canListenOnHost(port, host))) {
        availableOnEveryHost = false;
        break;
      }
    }

    if (availableOnEveryHost) {
      return {
        port,
        selectedByScan: true,
      } as const;
    }
  }

  return yield* new DesktopBackendPortUnavailableError({
    startPort: DEFAULT_DESKTOP_BACKEND_PORT,
    maxPort: MAX_TCP_PORT,
    hosts: DESKTOP_BACKEND_PORT_PROBE_HOSTS,
  });
});

const handleFatalStartupError = Effect.fn("desktop.startup.handleFatalStartupError")(function* (
  stage: string,
  error: unknown,
): Effect.fn.Return<
  void,
  never,
  | DesktopEnvironment.DesktopEnvironment
  | DesktopShutdown.DesktopShutdown
  | DesktopState.DesktopState
  | ElectronApp.ElectronApp
  | ElectronDialog.ElectronDialog
> {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const shutdown = yield* DesktopShutdown.DesktopShutdown;
  const state = yield* DesktopState.DesktopState;
  const electronApp = yield* ElectronApp.ElectronApp;
  const electronDialog = yield* ElectronDialog.ElectronDialog;
  const message = error instanceof Error ? error.message : String(error);
  const detail =
    error instanceof Error && typeof error.stack === "string" ? `\n${error.stack}` : "";
  yield* logStartupError("fatal startup error", {
    stage,
    message,
    ...(detail.length > 0 ? { detail } : {}),
  });
  const wasQuitting = yield* Ref.getAndSet(state.quitting, true);
  if (!wasQuitting) {
    yield* electronDialog.showErrorBox(
      "Solla Code failed to start",
      `Stage: ${stage}\n${message}${detail}`,
    );
  }
  recordWindowsDesktopShutdown(environment, { event: "quit-requested", source: "startup-failure" });
  yield* shutdown.request;
  yield* electronApp.quit;
});

const fatalStartupCause = <E>(stage: string, cause: Cause.Cause<E>) =>
  handleFatalStartupError(stage, Cause.pretty(cause)).pipe(Effect.andThen(Effect.failCause(cause)));

export const stopAllPoolInstances = Effect.fn("desktop.app.stopAllPoolInstances")(
  function* (): Effect.fn.Return<void, never, DesktopBackendPool.DesktopBackendPool> {
    // Stop every backend in the pool with a timeout to guarantee the quit
    // path makes progress even if a backend hangs during teardown.
    const pool = yield* DesktopBackendPool.DesktopBackendPool;
    const instances = yield* pool.list;
    yield* Effect.forEach(
      instances,
      (instance) => instance.stop({ timeout: Duration.seconds(5) }),
      { concurrency: "unbounded" },
    );
  },
);

const bootstrap = Effect.gen(function* () {
  const pool = yield* DesktopBackendPool.DesktopBackendPool;
  const primaryBackend = yield* pool.primary;
  const state = yield* DesktopState.DesktopState;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const desktopSettings = yield* DesktopAppSettings.DesktopAppSettings;
  const serverExposure = yield* DesktopServerExposure.DesktopServerExposure;
  const wslBackend = yield* DesktopWslBackend.DesktopWslBackend;
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  yield* logBootstrapInfo("bootstrap start");

  if (environment.isDevelopment && Option.isNone(environment.configuredBackendPort)) {
    return yield* new DesktopDevelopmentBackendPortRequiredError();
  }

  const backendPortSelection = yield* resolveDesktopBackendPort(environment.configuredBackendPort);
  const backendPort = backendPortSelection.port;
  yield* logBootstrapInfo(
    backendPortSelection.selectedByScan
      ? "selected backend port via sequential scan"
      : "using configured backend port",
    {
      port: backendPort,
      ...(backendPortSelection.selectedByScan ? { startPort: DEFAULT_DESKTOP_BACKEND_PORT } : {}),
    },
  );

  const settings = yield* desktopSettings.get;
  if (settings.serverExposureMode !== environment.defaultDesktopSettings.serverExposureMode) {
    yield* logBootstrapInfo("bootstrap restoring persisted server exposure mode", {
      mode: settings.serverExposureMode,
    });
  }
  const serverExposureState = yield* serverExposure.configureFromSettings({ port: backendPort });
  const backendConfig = yield* serverExposure.backendConfig;
  const electronProtocol = yield* ElectronProtocol.ElectronProtocol;
  const connectionCatalogStore = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore;
  const sshEnvironment = yield* DesktopSshEnvironment.DesktopSshEnvironment;
  // Hydrate saved remote origins before the renderer fetches remote assets.
  yield* connectionCatalogStore.get.pipe(Effect.ignore);
  const rendererTarget = environment.isDevelopment
    ? Option.getOrThrow(environment.devServerUrl)
    : backendConfig.httpBaseUrl;
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
  const isAllowedRemoteOrigin = async (origin: string): Promise<boolean> => {
    if (
      origin === backendConfig.httpBaseUrl.origin ||
      connectionCatalogStore.isAllowedOrigin(origin) ||
      sshEnvironment.isAllowedTunnelOrigin(origin)
    ) {
      return true;
    }
    const instances = await runPromise(pool.list);
    for (const instance of instances) {
      const config = await runPromise(instance.currentConfig);
      if (Option.isSome(config) && config.value.httpBaseUrl.origin === origin) {
        return true;
      }
    }
    return false;
  };
  yield* electronProtocol.registerDesktopProtocol({
    scheme: ElectronProtocol.getDesktopScheme(environment.isDevelopment),
    targetOrigin: rendererTarget,
    backendOrigin: backendConfig.httpBaseUrl,
    allowDevInlineScripts: environment.isDevelopment,
    isAllowedRemoteOrigin,
  });
  yield* logBootstrapInfo("bootstrap resolved backend endpoint", {
    baseUrl: backendConfig.httpBaseUrl.href,
  });
  if (serverExposureState.endpointUrl) {
    yield* logBootstrapInfo("bootstrap enabled network access", {
      endpointUrl: serverExposureState.endpointUrl,
    });
  } else if (settings.serverExposureMode === "network-accessible") {
    yield* logBootstrapWarning(
      "bootstrap fell back to local-only because no advertised network host was available",
    );
  }

  yield* installDesktopIpcHandlers();
  yield* logBootstrapInfo("bootstrap ipc handlers registered");

  if (!(yield* Ref.get(state.quitting))) {
    // Show the starting splash immediately, in every mode. The main window
    // only opens once the primary backend answers its readiness probe, and
    // nothing at all was on screen until then: on a 10 GB projection
    // database that was 71 s on 2026-09-02 before the boot query was
    // indexed, and it is still a few seconds of "did the click register?"
    // on a warm start. The splash is dismissed automatically when the real
    // main window reveals. (It began as the wsl-only "Connecting to WSL"
    // cover, where the backend cold-boot is longest.)
    yield* desktopWindow.showConnectingSplash;
    yield* primaryBackend.start;
    yield* logBootstrapInfo("bootstrap backend start requested");
    // Bring up the WSL backend if the user previously enabled it. The
    // primary is already starting; reconcile fires off the WSL register
    // in parallel rather than blocking primary readiness on a possibly
    // slow first wsl.exe spawn.
    yield* Effect.forkScoped(wslBackend.reconcile);
  }
}).pipe(Effect.withSpan("desktop.bootstrap"));

const startup = Effect.gen(function* () {
  const appIdentity = yield* DesktopAppIdentity.DesktopAppIdentity;
  const launchAtStartup = yield* DesktopLaunchAtStartup.DesktopLaunchAtStartup;
  const applicationMenu = yield* DesktopApplicationMenu.DesktopApplicationMenu;
  const menuBar = yield* DesktopMenuBar.DesktopMenuBar;
  const electronApp = yield* ElectronApp.ElectronApp;
  const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
  const shellEnvironment = yield* DesktopShellEnvironment.DesktopShellEnvironment;
  const desktopSettings = yield* DesktopAppSettings.DesktopAppSettings;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;

  // Login-shell discovery is usually the longest main-process startup step
  // (roughly 260ms on a representative macOS install, and occasionally much
  // longer for a cold shell). It does not touch Electron state, so overlap it
  // with the user-data/identity/ready work below. We still join it before
  // bootstrap because backend configuration must see the completed PATH and
  // SSH_AUTH_SOCK patch.
  const shellEnvironmentInstall = yield* Effect.forkScoped(shellEnvironment.installIntoProcess, {
    startImmediately: true,
  });
  const userDataPath = yield* appIdentity.resolveUserDataPath;
  yield* electronApp.setPath("userData", userDataPath);
  if (environment.platform === "win32") {
    // The lock is per user data folder, so it has to come after setPath. Without
    // it the shortcut would start a second app beside the one in the tray.
    const isOnlyCopy = yield* electronApp.requestSingleInstanceLock;
    if (!isOnlyCopy || process.argv.includes(QUIT_RUNNING_APP_ARGUMENT)) {
      yield* electronApp.exit(0);
      return;
    }
  }
  yield* logStartupInfo("runtime logging configured", { logDir: environment.logDir });
  yield* desktopSettings.load;

  if (environment.platform === "linux") {
    yield* electronApp.appendCommandLineSwitch("class", environment.linuxWmClass);
  }

  yield* appIdentity.configureBeforeReady;
  yield* lifecycle.register;
  yield* electronApp.whenReady.pipe(
    Effect.withSpan("desktop.electron.whenReady"),
    Effect.catchCause((cause) => fatalStartupCause("whenReady", cause)),
  );
  yield* logStartupInfo("app ready");
  /**
   * Give the cookie store an encryption key before anything opens a session.
   *
   * Chromium hands its network service an OS-backed key at startup and only
   * mints one the first time something encrypts. Nothing in an ordinary run
   * did, so the network service came up keyless: every cookie was written in
   * plaintext and the stored ones were discarded on load, which read as the
   * browser being signed out of every site in every tab and every agent, with
   * a sign-in lasting only until the next restart. This has to run here — a
   * later touch (from the preview layer, say) is after the network service
   * has already taken its key, and changes nothing for this run.
   */
  yield* Effect.sync(() => {
    // Deliberately not gated on `isEncryptionAvailable()`: before a key
    // exists that reports false, so gating skips the encrypt that mints it.
    Electron.safeStorage.encryptString("cookie-store-key-init");
  }).pipe(
    // A platform that will not hand over a key still browses fine, just
    // without durable logins; that is not worth failing startup over.
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not initialize cookie encryption.", { cause }),
    ),
  );
  yield* appIdentity.configureAfterReady;
  yield* launchAtStartup.reconcileOnStartup.pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not reconcile launch-at-startup registration.", { cause }),
    ),
  );
  yield* applicationMenu.configure;
  yield* menuBar.configure;
  yield* Fiber.join(shellEnvironmentInstall);
  yield* bootstrap.pipe(Effect.catchCause((cause) => fatalStartupCause("bootstrap", cause)));
}).pipe(Effect.withSpan("desktop.startup"));

const scopedProgram = Effect.scoped(
  Effect.gen(function* () {
    const runId = yield* makeDesktopRunId;
    yield* Effect.annotateLogsScoped({ scope: "desktop", runId });
    yield* Effect.annotateCurrentSpan({ scope: "desktop", runId });

    const shutdown = yield* DesktopShutdown.DesktopShutdown;

    yield* Effect.addFinalizer(() =>
      // Stop every backend in the pool, not just the primary. The
      // electronApp.quit() path can race ahead of the layer-scope
      // cascade, so leaving the WSL instance for its parent scope
      // finalizer means it gets hard-killed by the OS instead of
      // receiving SIGTERM + grace.
      stopAllPoolInstances().pipe(Effect.ensuring(shutdown.markComplete)),
    );

    yield* startup;
    yield* shutdown.awaitRequest;
  }),
);

export const program = scopedProgram.pipe(Effect.withSpan("desktop.app"));
