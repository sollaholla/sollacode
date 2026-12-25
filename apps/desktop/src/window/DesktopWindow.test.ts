import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as Electron from "electron";
import { vi } from "vite-plus/test";

vi.mock("electron", async (importOriginal) => ({
  ...(await importOriginal<typeof import("electron")>()),
  session: {
    fromPartition: vi.fn(() => ({
      getUserAgent: vi.fn(() => "Mozilla/5.0 Electron/41.5.0 t3code/1.2.3"),
      setPermissionRequestHandler: vi.fn(),
      setUserAgent: vi.fn(),
    })),
  },
  screen: {
    getAllDisplays: vi.fn(() => [
      {
        bounds: { x: 0, y: 0, width: 1920, height: 1080 },
      },
    ]),
  },
}));

import * as DesktopAssets from "../app/DesktopAssets.ts";
import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as ElectronMenu from "../electron/ElectronMenu.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { MENU_ACTION_CHANNEL, WINDOW_FULLSCREEN_STATE_CHANNEL } from "../ipc/channels.ts";
import * as DesktopServerExposure from "../backend/DesktopServerExposure.ts";
import * as DesktopWindow from "./DesktopWindow.ts";
import {
  attachAuxiliaryWebContentsGuards,
  isAllowedMainWindowSubframeNavigation,
  isSameOriginRendererNavigation,
} from "./DesktopWindowSecurity.ts";
import {
  attachPopupSecurityGuards,
  isAllowedGuestFrameNavigationUrl,
  isAllowedPopupNavigationUrl,
} from "../preview/manager/previewInputAndPopups.ts";
import type { BrowserAccountTracker } from "../preview/browserAccounts.ts";
import * as PreviewManager from "../preview/Manager.ts";

const environmentInput = {
  dirname: "/repo/apps/desktop/dist-electron",
  homeDirectory: "/Users/alice",
  platform: "darwin",
  processArch: "arm64",
  appVersion: "1.2.3",
  appPath: "/repo",
  isPackaged: false,
  resourcesPath: "/repo/resources",
  runningUnderArm64Translation: false,
} satisfies DesktopEnvironment.MakeDesktopEnvironmentInput;

function makeFakeBrowserWindow() {
  const windowListeners = new Map<string, (...args: readonly unknown[]) => void>();
  const webContentsListeners = new Map<string, (...args: readonly unknown[]) => void>();
  const webContents = {
    copyImageAt: vi.fn(),
    getURL: vi.fn(() => "t3code-dev://app/"),
    isLoadingMainFrame: vi.fn(() => false),
    forcefullyCrashRenderer: vi.fn(),
    id: 1,
    isCrashed: vi.fn(() => false),
    on: vi.fn((eventName: string, listener: (...args: readonly unknown[]) => void) => {
      const earlier = webContentsListeners.get(eventName);
      webContentsListeners.set(eventName, (...args) => {
        earlier?.(...args);
        listener(...args);
      });
    }),
    once: vi.fn(),
    openDevTools: vi.fn(),
    reload: vi.fn(),
    replaceMisspelling: vi.fn(),
    send: vi.fn(),
    session: {
      setPermissionRequestHandler: vi.fn(),
      setPermissionCheckHandler: vi.fn(),
    },
    setWindowOpenHandler: vi.fn(),
  };

  const window = {
    close: vi.fn(),
    focus: vi.fn(),
    getBounds: vi.fn(() => ({ x: 0, y: 0, width: 1100, height: 780 })),
    getNormalBounds: vi.fn(() => ({ x: 0, y: 0, width: 1100, height: 780 })),
    isDestroyed: vi.fn(() => false),
    isFullScreen: vi.fn(() => false),
    isMaximized: vi.fn(() => false),
    isMinimized: vi.fn(() => false),
    isVisible: vi.fn(() => true),
    loadURL: vi.fn(() => Promise.resolve()),
    maximize: vi.fn(),
    on: vi.fn((eventName: string, listener: (...args: readonly unknown[]) => void) => {
      windowListeners.set(eventName, listener);
    }),
    once: vi.fn((eventName: string, listener: (...args: readonly unknown[]) => void) => {
      windowListeners.set(eventName, listener);
    }),
    restore: vi.fn(),
    setBackgroundColor: vi.fn(),
    setAutoHideCursor: vi.fn(),
    setTitle: vi.fn(),
    setTitleBarOverlay: vi.fn(),
    show: vi.fn(),
    webContents,
  };

  return {
    window: window as unknown as Electron.BrowserWindow,
    getBounds: window.getBounds,
    getNormalBounds: window.getNormalBounds,
    isCrashed: webContents.isCrashed,
    isDestroyed: window.isDestroyed,
    isFullScreen: window.isFullScreen,
    isMaximized: window.isMaximized,
    isMinimized: window.isMinimized,
    loadURL: window.loadURL,
    maximize: window.maximize,
    openDevTools: webContents.openDevTools,
    reload: webContents.reload,
    send: webContents.send,
    setAutoHideCursor: window.setAutoHideCursor,
    setPermissionRequestHandler: webContents.session.setPermissionRequestHandler,
    setPermissionCheckHandler: webContents.session.setPermissionCheckHandler,
    setWindowOpenHandler: webContents.setWindowOpenHandler,
    webContentsListeners,
    windowListeners,
  };
}

const desktopAssetsLayer = Layer.succeed(DesktopAssets.DesktopAssets, {
  iconPaths: Effect.succeed({
    ico: Option.none<string>(),
    icns: Option.none<string>(),
    png: Option.none<string>(),
  }),
  resolveResourcePath: () => Effect.succeed(Option.none<string>()),
} satisfies DesktopAssets.DesktopAssets["Service"]);

const desktopServerExposureLayer = Layer.succeed(DesktopServerExposure.DesktopServerExposure, {
  getState: Effect.die("unexpected getState"),
  backendConfig: Effect.succeed({
    port: 3773,
    bindHost: "127.0.0.1",
    httpBaseUrl: new URL("http://127.0.0.1:3773"),
    tailscaleServeEnabled: false,
    tailscaleServePort: 443,
  }),
  configureFromSettings: () => Effect.die("unexpected configureFromSettings"),
  setMode: () => Effect.die("unexpected setMode"),
  setTailscaleServeEnabled: () => Effect.die("unexpected setTailscaleServeEnabled"),
  reconcileTailscaleServe: Effect.die("unexpected reconcileTailscaleServe"),
  getAdvertisedEndpoints: Effect.die("unexpected getAdvertisedEndpoints"),
} satisfies DesktopServerExposure.DesktopServerExposure["Service"]);

const electronMenuLayer = Layer.succeed(ElectronMenu.ElectronMenu, {
  setApplicationMenu: () => Effect.void,
  popupTemplate: () => Effect.void,
  showContextMenu: () => Effect.succeed(Option.none()),
} satisfies ElectronMenu.ElectronMenu["Service"]);

const electronThemeLayer = Layer.succeed(ElectronTheme.ElectronTheme, {
  shouldUseDarkColors: Effect.succeed(false),
  setSource: () => Effect.void,
  onUpdated: () => Effect.void,
} satisfies ElectronTheme.ElectronTheme["Service"]);

const desktopEnvironmentLayer = DesktopEnvironment.layer(environmentInput).pipe(
  Layer.provide(
    Layer.mergeAll(
      NodeServices.layer,
      DesktopConfig.layerTest({
        T3CODE_PORT: "3773",
        VITE_DEV_SERVER_URL: "http://127.0.0.1:5733",
      }),
    ),
  ),
);

const desktopWindowBoundsEquivalence = Schema.toEquivalence(
  DesktopAppSettings.DesktopWindowBoundsSchema,
);

function makeTestLayer(input: {
  readonly window: Electron.BrowserWindow;
  readonly createCount: Ref.Ref<number>;
  readonly mainWindow: Ref.Ref<Option.Option<Electron.BrowserWindow>>;
  readonly createdWindowOptions?: Electron.BrowserWindowConstructorOptions[];
  readonly desktopSettings?: DesktopAppSettings.DesktopSettings;
  readonly mainWindowBoundsUpdates?: DesktopAppSettings.DesktopWindowBounds[];
  readonly mainWindowMaximizedUpdates?: boolean[];
  readonly beforeMainWindowBoundsUpdate?: (
    bounds: DesktopAppSettings.DesktopWindowBounds,
  ) => Effect.Effect<void>;
  readonly openedExternalUrls?: unknown[];
}) {
  let desktopSettings = input.desktopSettings ?? DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS;
  const desktopAppSettingsLayer = Layer.succeed(DesktopAppSettings.DesktopAppSettings, {
    get: Effect.sync(() => desktopSettings),
    load: Effect.sync(() => desktopSettings),
    setMainWindowBounds: (bounds, isMaximized) =>
      Effect.gen(function* () {
        if (input.beforeMainWindowBoundsUpdate) {
          yield* input.beforeMainWindowBoundsUpdate(bounds);
        }
        const changed =
          desktopSettings.mainWindowBounds === null ||
          !desktopWindowBoundsEquivalence(desktopSettings.mainWindowBounds, bounds) ||
          desktopSettings.mainWindowMaximized !== isMaximized;
        if (changed) {
          desktopSettings = {
            ...desktopSettings,
            mainWindowBounds: bounds,
            mainWindowMaximized: isMaximized,
          };
          input.mainWindowBoundsUpdates?.push(bounds);
          input.mainWindowMaximizedUpdates?.push(isMaximized);
        }
        return { settings: desktopSettings, changed };
      }),
    setOrchestratorBubblePosition: () => Effect.die("unexpected bubble position update"),
    setPermissionSetupVersion: () => Effect.die("unexpected permission setup update"),
    setLaunchAtStartup: () => Effect.die("unexpected launch-at-startup update"),
    setServerExposureMode: () => Effect.die("unexpected server exposure update"),
    setTailscaleServe: () => Effect.die("unexpected Tailscale Serve update"),
    setWslBackendEnabled: () => Effect.die("unexpected WSL backend toggle"),
    setWslDistro: () => Effect.die("unexpected WSL distro change"),
    setWslOnly: () => Effect.die("unexpected WSL-only toggle"),
    applyWslWindowsFallback: Effect.die("unexpected WSL Windows fallback"),
    applyWslWindowsFallbackInMemory: Effect.die("unexpected WSL Windows fallback"),
  } satisfies DesktopAppSettings.DesktopAppSettings["Service"]);

  const electronWindowLayer = Layer.succeed(ElectronWindow.ElectronWindow, {
    create: (options) =>
      Effect.sync(() => {
        input.createdWindowOptions?.push(options);
      }).pipe(
        Effect.andThen(Ref.update(input.createCount, (count) => count + 1)),
        Effect.as(input.window),
      ),
    main: Ref.get(input.mainWindow),
    currentMainOrFirst: Ref.get(input.mainWindow),
    focusedMainOrFirst: Ref.get(input.mainWindow),
    setMain: (window) => Ref.set(input.mainWindow, Option.some(window)),
    markAuxiliary: () => Effect.void,
    isAuxiliaryWindowId: () => false,
    isMainWindowId: () => false,
    clearMain: () => Ref.set(input.mainWindow, Option.none()),
    reveal: () => Effect.void,
    sendAll: () => Effect.void,
    destroyAll: Effect.void,
    syncAllAppearance: (sync) => sync(input.window),
  } satisfies ElectronWindow.ElectronWindow["Service"]);

  return DesktopWindow.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        desktopAssetsLayer,
        desktopEnvironmentLayer,
        desktopAppSettingsLayer,
        desktopServerExposureLayer,
        DesktopState.layer,
        electronMenuLayer,
        Layer.succeed(ElectronShell.ElectronShell, {
          openExternal: (url) =>
            Effect.sync(() => {
              input.openedExternalUrls?.push(url);
              return true;
            }),
          revealFile: () => Effect.void,
          openPath: () => Effect.succeed(""),
          copyText: () => Effect.void,
          writeComposerClipboard: () => Effect.succeed(true),
        } satisfies ElectronShell.ElectronShell["Service"]),
        electronThemeLayer,
        electronWindowLayer,
        Layer.mock(PreviewManager.PreviewManager)({
          getBrowserSession: () => Effect.succeed({} as Electron.Session),
          setMainWindow: () => Effect.void,
          isBrowserPartition: (partition) => partition.startsWith("persist:t3code-preview-"),
          ...noBrowserAccounts,
          getBrowserPartition: () => Effect.succeed("persist:t3code-preview-test"),
        }),
      ),
    ),
  );
}

// Builds a DesktopWindow over a fake ElectronWindow whose `create` returns the
// given outcomes in order (null => simulated open failure), and whose
// currentMainOrFirst mirrors the real fallback to the first live window (the
// splash, before any main is registered). Reveal targets are recorded so tests
// can assert what activation actually surfaced.
const makeSplashScenario = (createOutcomes: readonly (Electron.BrowserWindow | null)[]) =>
  Effect.gen(function* () {
    const createdWindows = yield* Ref.make<Electron.BrowserWindow[]>([]);
    const createCalls = yield* Ref.make(0);
    const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
    const revealedWindows = yield* Ref.make<Electron.BrowserWindow[]>([]);
    const fallbackWindow = createOutcomes.find(
      (window): window is Electron.BrowserWindow => window !== null,
    );

    const currentMainOrFirst = Effect.gen(function* () {
      const registered = yield* Ref.get(mainWindow);
      if (Option.isSome(registered)) {
        return registered;
      }
      const created = yield* Ref.get(createdWindows);
      return Option.fromNullishOr(created[0] ?? null);
    });

    const electronWindowShape = {
      create: () =>
        Effect.gen(function* () {
          const index = yield* Ref.getAndUpdate(createCalls, (count) => count + 1);
          const outcome = createOutcomes[index] ?? null;
          if (outcome === null) {
            return yield* new ElectronWindow.ElectronWindowCreateError({
              options: {
                title: null,
                width: null,
                height: null,
                minWidth: null,
                minHeight: null,
                show: null,
                modal: null,
                frame: null,
                transparent: null,
                backgroundColor: null,
                webPreferences: {
                  preload: null,
                  partition: null,
                  backgroundThrottling: null,
                  sandbox: null,
                  contextIsolation: null,
                  nodeIntegration: null,
                  webviewTag: null,
                },
              },
              cause: new Error("simulated window-open failure"),
            });
          }
          yield* Ref.update(createdWindows, (windows) => [...windows, outcome]);
          return outcome;
        }),
      main: Ref.get(mainWindow),
      currentMainOrFirst,
      focusedMainOrFirst: currentMainOrFirst,
      setMain: (window) => Ref.set(mainWindow, Option.some(window)),
      markAuxiliary: () => Effect.void,
      isAuxiliaryWindowId: () => false,
      isMainWindowId: () => false,
      clearMain: () => Ref.set(mainWindow, Option.none()),
      reveal: (window) => Ref.update(revealedWindows, (windows) => [...windows, window]),
      sendAll: () => Effect.void,
      destroyAll: Effect.void,
      syncAllAppearance: (sync) => (fallbackWindow ? sync(fallbackWindow) : Effect.void),
    } satisfies ElectronWindow.ElectronWindow["Service"];

    const layer = DesktopWindow.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          desktopAssetsLayer,
          desktopEnvironmentLayer,
          DesktopAppSettings.layerTest(),
          desktopServerExposureLayer,
          DesktopState.layer,
          electronMenuLayer,
          Layer.succeed(ElectronShell.ElectronShell, {
            openExternal: () => Effect.succeed(true),
            revealFile: () => Effect.void,
            openPath: () => Effect.succeed(""),
            copyText: () => Effect.void,
            writeComposerClipboard: () => Effect.succeed(true),
          } satisfies ElectronShell.ElectronShell["Service"]),
          electronThemeLayer,
          Layer.succeed(ElectronWindow.ElectronWindow, electronWindowShape),
          Layer.mock(PreviewManager.PreviewManager)({
            getBrowserSession: () => Effect.succeed({} as Electron.Session),
            setMainWindow: () => Effect.void,
            isBrowserPartition: (partition) => partition.startsWith("persist:t3code-preview-"),
            ...noBrowserAccounts,
            getBrowserPartition: () => Effect.succeed("persist:t3code-preview-test"),
          }),
        ),
      ),
    );

    return { layer, createCalls, mainWindow, revealedWindows } as const;
  });

/** The preview manager's plain members, none of which a window test reaches. */
const noBrowserAccounts = {
  setAccountPrompts: () => undefined,
  subscribeSignInSignals: () => () => undefined,
  browserAccounts: {} as BrowserAccountTracker,
  browserProfileKind: () => null,
  browserProfileCounts: () => Effect.succeed({ profiles: 0, retired: 0, encrypted: 0 }),
  subscribeAccountEvents: () => () => undefined,
};

describe("DesktopWindow", () => {
  it("builds a self-contained recovery overlay with restart and wait actions", () => {
    const url = DesktopWindow.buildRecoveryOverlayDataUrl(true, "Solla Code", "reload-failed");
    const html = decodeURIComponent(url.slice("data:text/html;charset=utf-8,".length));

    assert.include(html, "The window couldn&#39;t reload");
    assert.notInclude(html, "memory");
    assert.include(html, "solla-recovery://restart");
    assert.include(html, "solla-recovery://wait");
    assert.include(html, "Your threads are saved");
    assert.include(html, "default-src 'none'");
  });

  it("says the database is compacting on the starting splash when it is", () => {
    const decode = (url: string) =>
      decodeURIComponent(url.slice("data:text/html;charset=utf-8,".length));
    assert.include(
      decode(DesktopWindow.buildConnectingSplashDataUrl(false, "Solla Code")),
      "Starting Solla Code…",
    );
    const compacting = decode(
      DesktopWindow.buildConnectingSplashDataUrl(false, "Solla Code", {
        label: "Compacting the database…",
        detail: "Solla Code opens when it finishes.",
      }),
    );
    assert.include(compacting, "Compacting the database…");
    assert.include(compacting, "Solla Code opens when it finishes.");
    assert.notInclude(compacting, "Starting Solla Code");
  });

  it("forwards the explicit auto-resume argument to the renderer startup URL", () => {
    assert.equal(
      DesktopWindow.withStartupAutoResumeRequest("sollacode://app/", [
        "/Applications/Solla Code.app/Contents/MacOS/Solla Code",
        "--auto-resume",
      ]),
      "sollacode://app/?solla_auto_resume=1",
    );
    assert.equal(
      DesktopWindow.withStartupAutoResumeRequest("sollacode://app/", [
        "/Applications/Solla Code.app/Contents/MacOS/Solla Code",
      ]),
      "sollacode://app/",
    );
  });

  it("restores bounds only when the window fits within a connected display", () => {
    const persistedBounds = { x: 2040, y: 80, width: 1320, height: 880 };
    const displays = [
      { x: 0, y: 0, width: 1920, height: 1080 },
      { x: 1920, y: 0, width: 2560, height: 1440 },
    ];

    assert.deepEqual(
      DesktopWindow.resolveInitialMainWindowBounds(persistedBounds, displays),
      persistedBounds,
    );
    assert.deepEqual(
      DesktopWindow.resolveInitialMainWindowBounds(persistedBounds, [displays[0]!]),
      DesktopAppSettings.DEFAULT_MAIN_WINDOW_SIZE,
    );
  });

  it("recognizes only same-origin renderer navigations and blocks opaque-origin custom-scheme bypasses", () => {
    assert.isTrue(
      DesktopWindow.isSameOriginRendererNavigation({
        applicationUrl: "sollacode://app/",
        navigationUrl: "sollacode://app/settings/connections",
      }),
    );
    assert.isTrue(
      DesktopWindow.isSameOriginRendererNavigation({
        applicationUrl: "t3code-dev://app/",
        navigationUrl: "t3code-dev://app/#/orchestrator-bubble",
      }),
    );
    assert.isFalse(
      DesktopWindow.isSameOriginRendererNavigation({
        applicationUrl: "sollacode://app/",
        navigationUrl: "https://accounts.microsoft.com/oauth",
      }),
    );
    // Opaque-origin schemes (`file:`, `data:`, `javascript:`, foreign custom-scheme hosts)
    // all serialize `.origin` to `"null"` and MUST NOT match `sollacode://app/`.
    for (const blocked of [
      "file:///etc/passwd",
      "data:text/html,<h1>phish</h1>",
      "javascript:alert(1)",
      "sollacode://evil/",
      "t3code-dev://app/",
      "not a url",
    ]) {
      assert.isFalse(
        DesktopWindow.isSameOriginRendererNavigation({
          applicationUrl: "sollacode://app/",
          navigationUrl: blocked,
        }),
        blocked,
      );
    }
  });

  it.effect("does not open a development window until the backend is ready", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const createdWindowOptions: Electron.BrowserWindowConstructorOptions[] = [];
      const layer = makeTestLayer({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        createdWindowOptions,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.activate;
        assert.equal(yield* Ref.get(createCount), 0);

        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));
        assert.equal(yield* Ref.get(createCount), 1);
        assert.equal(createdWindowOptions[0]?.width, 1100);
        assert.equal(createdWindowOptions[0]?.height, 780);
        assert.equal(createdWindowOptions[0]?.title, "Solla Code");
        assert.isUndefined(createdWindowOptions[0]?.x);
        assert.isUndefined(createdWindowOptions[0]?.y);
        assert.isTrue(createdWindowOptions[0]?.disableAutoHideCursor);
        // Provider work is server-owned and still must not require an
        // unthrottled UI — but remote control is hosted *in* this renderer, and
        // throttling it stalls consent and screen capture exactly when the
        // window is minimized, which is when someone is driving this machine
        // from another device.
        assert.isFalse(createdWindowOptions[0]?.webPreferences?.backgroundThrottling);
        const attachPreview = fakeWindow.webContentsListeners.get("will-attach-webview");
        assert.isFunction(attachPreview);
        const guestPreferences: Electron.WebPreferences = { backgroundThrottling: true };
        attachPreview?.({ preventDefault: vi.fn() }, guestPreferences, {
          partition: "persist:t3code-preview-test",
        });
        assert.isFalse(guestPreferences.backgroundThrottling);
        assert.deepEqual(fakeWindow.setAutoHideCursor.mock.calls, [[false]]);
        assert.deepEqual(fakeWindow.loadURL.mock.calls[0], ["t3code-dev://app/"]);
        assert.equal(fakeWindow.openDevTools.mock.calls.length, 1);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("allows audio capture but denies every other renderer permission", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const layer = makeTestLayer({ window: fakeWindow.window, createCount, mainWindow });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        const handler = fakeWindow.setPermissionRequestHandler.mock.calls[0]?.[0] as (
          contents: unknown,
          permission: string,
          callback: (granted: boolean) => void,
          details: unknown,
        ) => void;
        assert.isFunction(handler);

        const decide = (permission: string, details: unknown, contents: unknown = null) => {
          let granted: boolean | undefined;
          handler(
            contents,
            permission,
            (value) => {
              granted = value;
            },
            details,
          );
          return granted;
        };

        const appUrl = "t3code-dev://app/chat";
        const mainFrameWebContents = { getURL: () => appUrl };
        // Dictation and the voice orchestrator both need audio on top-level app pages.
        assert.isTrue(
          decide("media", { isMainFrame: true, mediaTypes: ["audio"], requestingUrl: appUrl }),
        );
        // Non-app origins must be denied every permission, including audio & clipboard.
        assert.isFalse(
          decide("media", {
            isMainFrame: true,
            mediaTypes: ["audio"],
            requestingUrl: "https://example.com/",
          }),
        );
        assert.isFalse(
          decide("clipboard-read", { isMainFrame: true, requestingUrl: "https://example.com/" }),
        );
        assert.isFalse(
          decide("clipboard-sanitized-write", {
            isMainFrame: true,
            requestingUrl: "https://example.com/",
          }),
        );
        assert.isFalse(
          decide("fullscreen", { isMainFrame: true, requestingUrl: "https://example.com/" }),
        );
        assert.isFalse(
          decide("pointerLock", { isMainFrame: true, requestingUrl: "https://example.com/" }),
        );
        // Opaque srcDoc / subframe / untrusted same-origin file & artifact paths
        // must fail closed and never inherit the parent WebContents URL.
        assert.isFalse(
          decide(
            "media",
            { isMainFrame: true, mediaTypes: ["audio"], requestingUrl: "" },
            mainFrameWebContents,
          ),
        );
        assert.isFalse(
          decide(
            "clipboard-read",
            { isMainFrame: false, requestingUrl: appUrl },
            mainFrameWebContents,
          ),
        );
        assert.isFalse(
          decide(
            "media",
            { isMainFrame: false, mediaTypes: ["audio"], requestingUrl: appUrl },
            mainFrameWebContents,
          ),
        );
        assert.isFalse(
          decide("clipboard-read", {
            isMainFrame: true,
            requestingUrl: "t3code-dev://app/api/assets/tok/index.html",
          }),
        );
        assert.isFalse(
          decide("notifications", {
            isMainFrame: true,
            requestingUrl: "t3code-dev://app/__solla/remote-artifact/abc/index.html",
          }),
        );
        // The app never captures video; a video request means something
        // unexpected is asking.
        assert.isFalse(
          decide("media", {
            isMainFrame: true,
            mediaTypes: ["audio", "video"],
            requestingUrl: appUrl,
          }),
        );
        assert.isFalse(
          decide("media", { isMainFrame: true, mediaTypes: ["video"], requestingUrl: appUrl }),
        );
        // Electron would otherwise default to granting these.
        assert.isFalse(decide("geolocation", { isMainFrame: true, requestingUrl: appUrl }));
        // Agent alerts and incoming agent calls notify from the app's own
        // top-level pages; nothing else in the session may.
        assert.isTrue(
          decide("notifications", {
            isMainFrame: true,
            requestingUrl: "t3code-dev://app/agents/a/b",
          }),
        );
        assert.isFalse(
          decide("notifications", { isMainFrame: true, requestingUrl: "https://example.com/" }),
        );
        assert.isFalse(
          decide("notifications", { isMainFrame: true, requestingUrl: "sollacode://other/" }),
        );
        assert.isFalse(decide("notifications", { isMainFrame: true }));

        // navigator.clipboard.writeText() is gated on this permission — NOT on
        // "clipboard-write", which is not a valid Electron permission name.
        // Denying it broke every copy button in the app with "Write permission
        // denied".
        assert.isTrue(
          decide("clipboard-sanitized-write", { isMainFrame: true, requestingUrl: appUrl }),
        );
        assert.isTrue(decide("clipboard-read", { isMainFrame: true, requestingUrl: appUrl }));

        // The remote-control viewer needs both: element fullscreen for its
        // fullscreen button, pointer lock for the mouse-look mirror. Denied,
        // each request fails silently and the buttons read as dead clicks.
        assert.isTrue(decide("fullscreen", { isMainFrame: true, requestingUrl: appUrl }));
        assert.isTrue(decide("pointerLock", { isMainFrame: true, requestingUrl: appUrl }));

        // Async clipboard writes consult the check handler as well, so a
        // request handler that allows it on its own is not enough.
        const check = fakeWindow.setPermissionCheckHandler.mock.calls[0]?.[0] as (
          contents: unknown,
          permission: string,
          origin: string,
          details: unknown,
        ) => boolean;
        assert.isFunction(check);
        assert.isTrue(
          check(null, "clipboard-sanitized-write", "t3code-dev://app", { isMainFrame: true }),
        );
        assert.isTrue(
          check(null, "media", "t3code-dev://app", { isMainFrame: true, mediaType: "audio" }),
        );
        assert.isFalse(
          check(null, "media", "t3code-dev://app", { isMainFrame: true, mediaType: "video" }),
        );
        // Chromium runs this check with "unknown" for device enumeration.
        // Answering no there tells the app the microphone is unavailable.
        assert.isTrue(
          check(null, "media", "t3code-dev://app", { isMainFrame: true, mediaType: "unknown" }),
        );
        assert.isTrue(check(null, "media", "t3code-dev://app", { isMainFrame: true }));
        assert.isFalse(check(null, "geolocation", "t3code-dev://app", { isMainFrame: true }));
        assert.isTrue(check(null, "notifications", "t3code-dev://app", { isMainFrame: true }));
        assert.isFalse(check(null, "notifications", "https://example.com", { isMainFrame: true }));
        assert.isFalse(check(null, "clipboard-read", "https://example.com", { isMainFrame: true }));
        assert.isFalse(
          check(null, "media", "https://example.com", { isMainFrame: true, mediaType: "audio" }),
        );
        // Empty requestingOrigin, subframes, and untrusted proxy paths must be denied.
        assert.isFalse(check(mainFrameWebContents, "clipboard-read", "", { isMainFrame: true }));
        assert.isFalse(
          check(mainFrameWebContents, "clipboard-read", "t3code-dev://app", {
            isMainFrame: false,
          }),
        );
        assert.isFalse(
          check(mainFrameWebContents, "clipboard-read", "t3code-dev://app", {
            isMainFrame: true,
            requestingUrl: "t3code-dev://app/api/assets/tok/index.html",
          }),
        );
        assert.isFalse(
          check(mainFrameWebContents, "media", "t3code-dev://app", {
            isMainFrame: true,
            mediaType: "audio",
            requestingUrl: "t3code-dev://app/__solla/remote-artifact/abc/index.html",
          }),
        );

        // will-attach-webview must force sandbox=true, nodeIntegration=false, contextIsolation=true
        const attachListener = fakeWindow.webContentsListeners.get("will-attach-webview");
        assert.isFunction(attachListener);
        const prefs: Record<string, unknown> = {
          sandbox: false,
          nodeIntegration: true,
          nodeIntegrationInSubFrames: true,
          contextIsolation: false,
          backgroundThrottling: true,
        };
        const fakeEvent = { preventDefault: vi.fn() };
        attachListener?.(fakeEvent, prefs, { partition: "persist:t3code-preview-test" });
        assert.equal(fakeEvent.preventDefault.mock.calls.length, 0);
        assert.equal(prefs.sandbox, true);
        assert.equal(prefs.nodeIntegration, false);
        assert.equal(prefs.nodeIntegrationInSubFrames, false);
        assert.equal(prefs.contextIsolation, true);
        assert.equal(prefs.backgroundThrottling, false);

        const blockedEvent = { preventDefault: vi.fn() };
        attachListener?.(blockedEvent, {}, { partition: "persist:untrusted" });
        assert.equal(blockedEvent.preventDefault.mock.calls.length, 1);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("uses the persisted main window bounds when opening the window", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const createdWindowOptions: Electron.BrowserWindowConstructorOptions[] = [];
      const layer = makeTestLayer({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        createdWindowOptions,
        desktopSettings: {
          ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
          mainWindowBounds: { x: 120, y: 80, width: 1320, height: 880 },
        },
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        assert.equal(createdWindowOptions[0]?.width, 1320);
        assert.equal(createdWindowOptions[0]?.height, 880);
        assert.equal(createdWindowOptions[0]?.x, 120);
        assert.equal(createdWindowOptions[0]?.y, 80);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("restores the persisted maximized state", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const layer = makeTestLayer({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        desktopSettings: {
          ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
          mainWindowBounds: { x: 120, y: 80, width: 1320, height: 880 },
          mainWindowMaximized: true,
        },
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        assert.equal(fakeWindow.maximize.mock.calls.length, 0);
        const readyToShow = fakeWindow.windowListeners.get("ready-to-show");
        if (!readyToShow) {
          return yield* Effect.die("window ready-to-show listener was not registered");
        }
        readyToShow();
        assert.equal(fakeWindow.maximize.mock.calls.length, 1);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("debounces move and resize bounds updates", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const mainWindowBoundsUpdates: DesktopAppSettings.DesktopWindowBounds[] = [];
      const layer = makeTestLayer({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        mainWindowBoundsUpdates,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        const move = fakeWindow.windowListeners.get("move");
        const resize = fakeWindow.windowListeners.get("resize");
        if (!move || !resize) {
          return yield* Effect.die("window bounds listeners were not registered");
        }

        fakeWindow.getBounds.mockReturnValue({ x: 120, y: 80, width: 1280, height: 840 });
        move();
        yield* TestClock.adjust(250);

        fakeWindow.getBounds.mockReturnValue({ x: 160, y: 100, width: 1360, height: 900 });
        resize();
        yield* TestClock.adjust(499);
        assert.deepEqual(mainWindowBoundsUpdates, []);

        yield* TestClock.adjust(1);
        yield* Effect.promise(() => Promise.resolve());
        assert.deepEqual(mainWindowBoundsUpdates, [{ x: 160, y: 100, width: 1360, height: 900 }]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("persists normal bounds and state for a maximized window", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      fakeWindow.isMaximized.mockReturnValue(true);
      fakeWindow.getBounds.mockReturnValue({ x: 0, y: 0, width: 1920, height: 1080 });
      fakeWindow.getNormalBounds.mockReturnValue({ x: 220, y: 140, width: 1380, height: 920 });
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const mainWindowBoundsUpdates: DesktopAppSettings.DesktopWindowBounds[] = [];
      const mainWindowMaximizedUpdates: boolean[] = [];
      const layer = makeTestLayer({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        mainWindowBoundsUpdates,
        mainWindowMaximizedUpdates,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        const close = fakeWindow.windowListeners.get("close");
        if (!close) {
          return yield* Effect.die("window close listener was not registered");
        }
        close();
        yield* Effect.promise(() => Promise.resolve());

        assert.deepEqual(mainWindowBoundsUpdates, [{ x: 220, y: 140, width: 1380, height: 920 }]);
        assert.deepEqual(mainWindowMaximizedUpdates, [true]);
        assert.equal(fakeWindow.getNormalBounds.mock.calls.length, 1);
        assert.equal(fakeWindow.getBounds.mock.calls.length, 0);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("persists normal bounds and state from the native maximize event", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const mainWindowBoundsUpdates: DesktopAppSettings.DesktopWindowBounds[] = [];
      const mainWindowMaximizedUpdates: boolean[] = [];
      const layer = makeTestLayer({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        mainWindowBoundsUpdates,
        mainWindowMaximizedUpdates,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        const maximize = fakeWindow.windowListeners.get("maximize");
        if (!maximize) {
          return yield* Effect.die("window maximize listener was not registered");
        }

        fakeWindow.isMaximized.mockReturnValue(true);
        fakeWindow.getBounds.mockReturnValue({ x: 0, y: 0, width: 1920, height: 1080 });
        fakeWindow.getNormalBounds.mockReturnValue({ x: 220, y: 140, width: 1380, height: 920 });
        maximize();
        yield* TestClock.adjust(500);
        yield* Effect.promise(() => Promise.resolve());

        assert.deepEqual(mainWindowBoundsUpdates, [{ x: 220, y: 140, width: 1380, height: 920 }]);
        assert.deepEqual(mainWindowMaximizedUpdates, [true]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("does not persist bounds that fail the domain schema", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      fakeWindow.getBounds.mockReturnValue({ x: 100.4, y: 80.2, width: 839.4, height: 619.4 });
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const mainWindowBoundsUpdates: DesktopAppSettings.DesktopWindowBounds[] = [];
      const layer = makeTestLayer({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        mainWindowBoundsUpdates,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        const resize = fakeWindow.windowListeners.get("resize");
        if (!resize) {
          return yield* Effect.die("window resize listener was not registered");
        }
        resize();
        yield* TestClock.adjust(500);
        yield* Effect.promise(() => Promise.resolve());

        assert.deepEqual(mainWindowBoundsUpdates, []);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("preserves unrestorable bounds until the user changes the window", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const mainWindowBoundsUpdates: DesktopAppSettings.DesktopWindowBounds[] = [];
      const layer = makeTestLayer({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        mainWindowBoundsUpdates,
        desktopSettings: {
          ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
          mainWindowBounds: { x: 2040, y: 80, width: 1320, height: 880 },
        },
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        const close = fakeWindow.windowListeners.get("close");
        const move = fakeWindow.windowListeners.get("move");
        if (!close || !move) {
          return yield* Effect.die("window lifecycle listeners were not registered");
        }

        close();
        yield* Effect.promise(() => Promise.resolve());
        assert.deepEqual(mainWindowBoundsUpdates, []);

        fakeWindow.getBounds.mockReturnValue({ x: 80, y: 60, width: 1280, height: 840 });
        move();
        yield* TestClock.adjust(500);
        yield* Effect.promise(() => Promise.resolve());
        assert.deepEqual(mainWindowBoundsUpdates, [{ x: 80, y: 60, width: 1280, height: 840 }]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("flushes normal bounds when fullscreen before the debounce completes", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      fakeWindow.getBounds.mockReturnValue({ x: 0, y: 0, width: 1920, height: 1080 });
      fakeWindow.getNormalBounds.mockReturnValue({ x: 200, y: 130, width: 1400, height: 940 });
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const mainWindowBoundsUpdates: DesktopAppSettings.DesktopWindowBounds[] = [];
      const layer = makeTestLayer({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        mainWindowBoundsUpdates,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        const resize = fakeWindow.windowListeners.get("resize");
        if (!resize) {
          return yield* Effect.die("window resize listener was not registered");
        }
        resize();
        yield* TestClock.adjust(250);
        fakeWindow.isFullScreen.mockReturnValue(true);

        yield* desktopWindow.flushMainWindowBounds;

        assert.deepEqual(mainWindowBoundsUpdates, [{ x: 200, y: 130, width: 1400, height: 940 }]);
        assert.equal(fakeWindow.getBounds.mock.calls.length, 0);
        assert.equal(fakeWindow.getNormalBounds.mock.calls.length, 1);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("flushes normal bounds when minimized before the debounce completes", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      fakeWindow.getBounds.mockReturnValue({ x: -32_000, y: -32_000, width: 160, height: 28 });
      fakeWindow.getNormalBounds.mockReturnValue({ x: 180, y: 120, width: 1440, height: 960 });
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const mainWindowBoundsUpdates: DesktopAppSettings.DesktopWindowBounds[] = [];
      const layer = makeTestLayer({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        mainWindowBoundsUpdates,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        const resize = fakeWindow.windowListeners.get("resize");
        if (!resize) {
          return yield* Effect.die("window resize listener was not registered");
        }
        resize();
        yield* TestClock.adjust(250);
        fakeWindow.isMinimized.mockReturnValue(true);

        yield* desktopWindow.flushMainWindowBounds;

        assert.deepEqual(mainWindowBoundsUpdates, [{ x: 180, y: 120, width: 1440, height: 960 }]);
        assert.equal(fakeWindow.getBounds.mock.calls.length, 0);
        assert.equal(fakeWindow.getNormalBounds.mock.calls.length, 1);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("logs display lookup failures before falling back to the default size", () =>
    Effect.gen(function* () {
      const displayLookupFailure = new Error("screen API unavailable");
      vi.mocked(Electron.screen.getAllDisplays).mockImplementationOnce(() => {
        throw displayLookupFailure;
      });
      const logRecords: Array<{
        readonly message: unknown;
        readonly annotations: Readonly<Record<string, unknown>>;
      }> = [];
      const logger = Logger.make(({ fiber, message }) => {
        logRecords.push({
          message,
          annotations: { ...fiber.getRef(References.CurrentLogAnnotations) },
        });
      });
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const createdWindowOptions: Electron.BrowserWindowConstructorOptions[] = [];
      const layer = makeTestLayer({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        createdWindowOptions,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));
      }).pipe(
        Effect.provide(Layer.mergeAll(layer, Logger.layer([logger], { mergeWithExisting: false }))),
      );

      const warning = logRecords.find(
        (record) =>
          Array.isArray(record.message) &&
          record.message[0] === "failed to read connected displays; using defaults",
      );
      assert.isDefined(warning);
      assert.strictEqual(warning.annotations.cause, displayLookupFailure);
      assert.equal(createdWindowOptions[0]?.width, 1100);
      assert.equal(createdWindowOptions[0]?.height, 780);
      assert.isUndefined(createdWindowOptions[0]?.x);
      assert.isUndefined(createdWindowOptions[0]?.y);
    }),
  );

  it.effect("persists the current main window bounds before the window closes", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      fakeWindow.getBounds.mockReturnValue({ x: 240, y: 160, width: 1410, height: 930 });
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const mainWindowBoundsUpdates: DesktopAppSettings.DesktopWindowBounds[] = [];
      const writeStarted = yield* Deferred.make<void>();
      const allowWrite = yield* Deferred.make<void>();
      const flushCompleted = yield* Deferred.make<void>();
      const layer = makeTestLayer({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        mainWindowBoundsUpdates,
        beforeMainWindowBoundsUpdate: () =>
          Deferred.succeed(writeStarted, undefined).pipe(
            Effect.andThen(Deferred.await(allowWrite)),
            Effect.asVoid,
          ),
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        const close = fakeWindow.windowListeners.get("close");
        if (!close) {
          return yield* Effect.die("window close listener was not registered");
        }
        close();
        yield* Deferred.await(writeStarted);
        fakeWindow.isDestroyed.mockReturnValue(true);

        const flushFiber = yield* desktopWindow.flushMainWindowBounds.pipe(
          Effect.andThen(Deferred.succeed(flushCompleted, undefined)),
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Effect.yieldNow;
        assert.isFalse(yield* Deferred.isDone(flushCompleted));

        yield* Deferred.succeed(allowWrite, undefined);
        yield* Fiber.join(flushFiber);
        assert.isTrue(yield* Deferred.isDone(flushCompleted));

        assert.deepEqual(mainWindowBoundsUpdates, [
          {
            x: 240,
            y: 160,
            width: 1410,
            height: 930,
          },
        ]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("publishes native macOS fullscreen changes to the renderer", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const layer = makeTestLayer({
        window: fakeWindow.window,
        createCount,
        mainWindow,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        const enterFullscreen = fakeWindow.windowListeners.get("enter-full-screen");
        const leaveFullscreen = fakeWindow.windowListeners.get("leave-full-screen");
        if (!enterFullscreen || !leaveFullscreen) {
          return yield* Effect.die("fullscreen listeners were not registered");
        }

        enterFullscreen();
        leaveFullscreen();
        assert.deepEqual(fakeWindow.send.mock.calls, [
          [WINDOW_FULLSCREEN_STATE_CHANNEL, true],
          [WINDOW_FULLSCREEN_STATE_CHANNEL, false],
        ]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("recovers when the development renderer is temporarily unreachable", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const layer = makeTestLayer({
        window: fakeWindow.window,
        createCount,
        mainWindow,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        const didFailLoad = fakeWindow.webContentsListeners.get("did-fail-load");
        const didFinishLoad = fakeWindow.webContentsListeners.get("did-finish-load");
        if (!didFailLoad || !didFinishLoad) {
          return yield* Effect.die("renderer load listeners were not registered");
        }

        didFailLoad({}, -9, "ERR_UNEXPECTED", "t3code-dev://app/", true);
        assert.equal(fakeWindow.loadURL.mock.calls.length, 1);

        yield* TestClock.adjust(100);
        assert.deepEqual(fakeWindow.loadURL.mock.calls, [
          ["t3code-dev://app/"],
          ["t3code-dev://app/"],
        ]);
        assert.equal(fakeWindow.reload.mock.calls.length, 0);

        didFailLoad({}, -9, "ERR_UNEXPECTED", "t3code-dev://app/", true);
        didFinishLoad();
        yield* TestClock.adjust(250);
        assert.equal(fakeWindow.loadURL.mock.calls.length, 2);
        assert.equal(fakeWindow.reload.mock.calls.length, 0);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("reloads a lost page in place, without a click or a new window", () =>
    Effect.gen(function* () {
      for (const reason of ["crashed", "oom"]) {
        const fakeWindow = makeFakeBrowserWindow();
        const createCount = yield* Ref.make(0);
        const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
        const layer = makeTestLayer({ window: fakeWindow.window, createCount, mainWindow });
        yield* Effect.gen(function* () {
          const desktopWindow = yield* DesktopWindow.DesktopWindow;
          yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));
          yield* desktopWindow.reportPrimaryConnection("connected", 1);

          fakeWindow.webContentsListeners.get("render-process-gone")?.({}, { reason, exitCode: 5 });
          yield* TestClock.adjust(1_000);

          assert.equal(fakeWindow.reload.mock.calls.length, 1);
          // One window in all: the overlay would have been a second one.
          assert.equal(yield* Ref.get(createCount), 1);
        }).pipe(Effect.provide(layer));
      }
    }),
  );

  it.effect("recovers a dead page from the dock, the menu and the server coming back", () =>
    Effect.gen(function* () {
      const openers = {
        activate: (service: DesktopWindow.DesktopWindow["Service"]) => service.activate,
        menu: (service: DesktopWindow.DesktopWindow["Service"]) =>
          service.dispatchMenuAction("settings"),
        reveal: (service: DesktopWindow.DesktopWindow["Service"]) => service.revealOrCreateMain,
        server: (service: DesktopWindow.DesktopWindow["Service"]) =>
          service
            .handleBackendReady(new URL("http://127.0.0.1:3773"))
            .pipe(Effect.andThen(TestClock.adjust(1_000))),
      };
      for (const open of Object.values(openers)) {
        const fakeWindow = makeFakeBrowserWindow();
        const createCount = yield* Ref.make(0);
        const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
        const layer = makeTestLayer({ window: fakeWindow.window, createCount, mainWindow });
        yield* Effect.gen(function* () {
          const desktopWindow = yield* DesktopWindow.DesktopWindow;
          yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));
          // The page died without an event, so only its own state gives it away.
          fakeWindow.isCrashed.mockReturnValue(true);
          yield* open(desktopWindow);
          yield* Effect.yieldNow;
          assert.equal(fakeWindow.reload.mock.calls.length, 1);
          assert.equal(yield* Ref.get(createCount), 1);
        }).pipe(Effect.provide(layer));
      }
    }),
  );

  it("retries only transient failures for the development renderer", () => {
    assert.isTrue(
      DesktopWindow.isRetryableDevelopmentRendererLoadFailure({
        applicationUrl: "t3code-dev://app/",
        errorCode: -102,
        isMainFrame: true,
        validatedUrl: "t3code-dev://app/",
      }),
    );
    assert.isFalse(
      DesktopWindow.isRetryableDevelopmentRendererLoadFailure({
        applicationUrl: "t3code-dev://app/",
        errorCode: -3,
        isMainFrame: true,
        validatedUrl: "t3code-dev://app/",
      }),
    );
    assert.isFalse(
      DesktopWindow.isRetryableDevelopmentRendererLoadFailure({
        applicationUrl: "t3code-dev://app/",
        errorCode: -102,
        isMainFrame: true,
        validatedUrl: "https://example.com/",
      }),
    );
  });

  it.effect("opens safe off-origin renderer navigations in the system browser", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const openedExternalUrls: unknown[] = [];
      const layer = makeTestLayer({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        openedExternalUrls,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));

        const willNavigate = fakeWindow.webContentsListeners.get("will-navigate");
        if (!willNavigate) {
          return yield* Effect.die("will-navigate listener was not registered");
        }
        let prevented = false;
        willNavigate(
          {
            preventDefault: () => {
              prevented = true;
            },
          },
          "https://accounts.microsoft.com/oauth",
        );
        yield* Effect.promise(() => Promise.resolve());

        assert.isTrue(prevented);
        assert.deepEqual(openedExternalUrls, ["https://accounts.microsoft.com/oauth"]);

        const willRedirect = fakeWindow.webContentsListeners.get("will-redirect");
        if (!willRedirect) {
          return yield* Effect.die("will-redirect listener was not registered");
        }
        // Main-frame cross-origin redirect opens external browser and prevents navigation.
        let redirectPrevented = false;
        willRedirect(
          {
            isMainFrame: true,
            preventDefault: () => {
              redirectPrevented = true;
            },
          },
          "https://evil.example/redirect",
          false,
          true,
        );
        yield* Effect.promise(() => Promise.resolve());
        assert.isTrue(redirectPrevented);
        assert.deepEqual(openedExternalUrls, [
          "https://accounts.microsoft.com/oauth",
          "https://evil.example/redirect",
        ]);

        // Subframe cross-origin redirect (e.g. inside a sandboxed artifact iframe)
        // must be prevented WITHOUT ever invoking `shell.openExternal`.
        let subframeRedirectPrevented = false;
        willRedirect(
          {
            isMainFrame: false,
            preventDefault: () => {
              subframeRedirectPrevented = true;
            },
          },
          "https://subframe-evil.example/bounce",
          false,
          false,
        );
        yield* Effect.promise(() => Promise.resolve());
        assert.isTrue(subframeRedirectPrevented);
        assert.deepEqual(openedExternalUrls, [
          "https://accounts.microsoft.com/oauth",
          "https://evil.example/redirect",
        ]);

        // Subframe `will-frame-navigate` must allow sandboxed artifact/srcdoc
        // iframes while blocking cross-origin & disallowed schemes WITHOUT
        // calling `shell.openExternal`.
        const willFrameNavigate = fakeWindow.webContentsListeners.get("will-frame-navigate");
        if (!willFrameNavigate) {
          return yield* Effect.die("will-frame-navigate listener was not registered");
        }
        for (const allowedSubframeUrl of [
          "about:srcdoc",
          "about:blank",
          "t3code-dev://app/api/assets/tok/index.html",
          "blob:null/1234-5678",
        ]) {
          const event = {
            url: allowedSubframeUrl,
            isMainFrame: false,
            preventDefault: vi.fn(),
          };
          willFrameNavigate(event);
          assert.equal(event.preventDefault.mock.calls.length, 0, allowedSubframeUrl);
        }
        for (const blockedSubframeUrl of [
          "https://subframe-evil.example/iframe",
          "file:///etc/passwd",
          "javascript:alert(1)",
          "data:text/html,<script>alert(1)</script>",
          "blob:file:///etc/passwd",
          "sollacode://evil/",
        ]) {
          const event = {
            url: blockedSubframeUrl,
            isMainFrame: false,
            preventDefault: vi.fn(),
          };
          willFrameNavigate(event);
          assert.equal(event.preventDefault.mock.calls.length, 1, blockedSubframeUrl);
        }
        yield* Effect.promise(() => Promise.resolve());
        assert.deepEqual(openedExternalUrls, [
          "https://accounts.microsoft.com/oauth",
          "https://evil.example/redirect",
        ]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "retries opening the real main on activate when a failed post-readiness open left only the splash",
    () =>
      Effect.gen(function* () {
        const splash = makeFakeBrowserWindow();
        const main = makeFakeBrowserWindow();
        // create #1 -> splash, #2 -> fails (the pool swallows this post-readiness
        // window-open error), #3 -> the real main on activate's retry.
        const scenario = yield* makeSplashScenario([splash.window, null, main.window]);

        yield* Effect.gen(function* () {
          const desktopWindow = yield* DesktopWindow.DesktopWindow;

          // 1. WSL-only boot shows the connecting splash.
          yield* desktopWindow.showConnectingSplash;
          assert.equal(yield* Ref.get(scenario.createCalls), 1);

          // 2. Backend reports ready, but opening the real main fails. The pool
          //    swallows that error in production, so handleBackendReady fails
          //    here without a registered main window -- only the splash is open.
          const readyExit = yield* Effect.exit(
            desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773")),
          );
          assert.equal(readyExit._tag, "Failure");
          assert.equal(yield* Ref.get(scenario.createCalls), 2);
          assert.isTrue(Option.isNone(yield* Ref.get(scenario.mainWindow)));

          // 3. Activating must not mistake the splash for the main window: it
          //    retries the open and brings up the real main instead of leaving
          //    the user stranded on "Connecting to WSL".
          yield* desktopWindow.activate;
          assert.equal(yield* Ref.get(scenario.createCalls), 3);
          const registeredMain = yield* Ref.get(scenario.mainWindow);
          assert.isTrue(Option.isSome(registeredMain));
          assert.equal(Option.getOrThrow(registeredMain), main.window);
        }).pipe(Effect.provide(scenario.layer));
      }),
  );

  it.effect(
    "re-reveals the connecting splash on activate while the backend is still cold-booting",
    () =>
      Effect.gen(function* () {
        const splash = makeFakeBrowserWindow();
        // Only the splash is ever created; the backend never reports ready.
        const scenario = yield* makeSplashScenario([splash.window]);

        yield* Effect.gen(function* () {
          const desktopWindow = yield* DesktopWindow.DesktopWindow;

          yield* desktopWindow.showConnectingSplash;
          assert.equal(yield* Ref.get(scenario.createCalls), 1);

          // Taskbar/dock activation during cold boot must bring the splash back
          // rather than no-op and leave it hidden until the backend finishes.
          yield* desktopWindow.activate;
          assert.equal(yield* Ref.get(scenario.createCalls), 1);
          assert.deepEqual(yield* Ref.get(scenario.revealedWindows), [splash.window]);
        }).pipe(Effect.provide(scenario.layer));
      }),
  );

  it.effect("does not dispatch menu actions to the splash before the backend is ready", () =>
    Effect.gen(function* () {
      const splash = makeFakeBrowserWindow();
      const main = makeFakeBrowserWindow();
      const scenario = yield* makeSplashScenario([splash.window, main.window]);

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;

        yield* desktopWindow.showConnectingSplash;
        yield* desktopWindow.dispatchMenuAction("open-settings");

        assert.equal(yield* Ref.get(scenario.createCalls), 1);
        assert.equal(splash.send.mock.calls.length, 0);
        assert.equal(main.send.mock.calls.length, 0);
      }).pipe(Effect.provide(scenario.layer));
    }),
  );

  it.effect("dispatches menu actions after backend readiness when no main window exists", () =>
    Effect.gen(function* () {
      const splash = makeFakeBrowserWindow();
      const main = makeFakeBrowserWindow();
      const scenario = yield* makeSplashScenario([splash.window, null, main.window]);

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;

        yield* desktopWindow.showConnectingSplash;
        const readyExit = yield* Effect.exit(
          desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773")),
        );
        assert.equal(readyExit._tag, "Failure");

        yield* desktopWindow.dispatchMenuAction("open-settings");

        assert.equal(yield* Ref.get(scenario.createCalls), 3);
        assert.deepEqual(main.send.mock.calls, [[MENU_ACTION_CHANNEL, "open-settings"]]);
      }).pipe(Effect.provide(scenario.layer));
    }),
  );

  it("hardens preview webviews and rejects disallowed preloads, partitions, and non-http(s) src URLs", () => {
    const allowedPreloadPath = "/app/dist-electron/preview-pick-preload.cjs";
    const isBrowserPartition = (partition: string) =>
      partition.startsWith("persist:t3code-preview-");

    const run = (
      webPreferences: Electron.WebPreferences,
      params: Record<string, string>,
    ): { allowed: boolean; prevented: boolean; webPreferences: Electron.WebPreferences } => {
      let prevented = false;
      const allowed = DesktopWindow.guardPreviewWebviewAttachment({
        event: {
          preventDefault: () => {
            prevented = true;
          },
        },
        webPreferences,
        params,
        isBrowserPartition,
        allowedPreloadPath,
        platform: "darwin",
      });
      return { allowed, prevented, webPreferences };
    };

    const allowedWithPicker = run(
      { preload: `file://${allowedPreloadPath}`, nodeIntegration: true, contextIsolation: false },
      {
        partition: "persist:t3code-preview-abc",
        src: "https://example.com/app",
        preload: `file://${allowedPreloadPath}`,
      },
    );
    assert.equal(allowedWithPicker.allowed, true);
    assert.equal(allowedWithPicker.prevented, false);
    assert.equal(allowedWithPicker.webPreferences.sandbox, true);
    assert.equal(allowedWithPicker.webPreferences.nodeIntegration, false);
    assert.equal(allowedWithPicker.webPreferences.nodeIntegrationInSubFrames, false);
    assert.equal(allowedWithPicker.webPreferences.contextIsolation, true);
    assert.equal(allowedWithPicker.webPreferences.backgroundThrottling, false);

    const allowedBlank = run({}, { partition: "persist:t3code-preview-abc", src: "about:blank" });
    assert.equal(allowedBlank.allowed, true);
    assert.equal(allowedBlank.prevented, false);

    const badPreload = run(
      { preload: "/app/dist-electron/preload.cjs" },
      { partition: "persist:t3code-preview-abc", src: "http://127.0.0.1:3000" },
    );
    assert.equal(badPreload.allowed, false);
    assert.equal(badPreload.prevented, true);
    assert.equal(badPreload.webPreferences.preload, undefined);

    const badParamPreload = run(
      {},
      {
        partition: "persist:t3code-preview-abc",
        src: "http://127.0.0.1:3000",
        preload: "file:///app/dist-electron/preload.cjs",
      },
    );
    assert.equal(badParamPreload.allowed, false);
    assert.equal(badParamPreload.prevented, true);

    for (const disallowedSrc of [
      "file:///etc/passwd",
      "sollacode://app/index.html",
      "javascript:alert(1)",
    ]) {
      const badSrc = run(
        { preload: allowedPreloadPath },
        { partition: "persist:t3code-preview-abc", src: disallowedSrc },
      );
      assert.equal(badSrc.allowed, false);
      assert.equal(badSrc.prevented, true);
      assert.equal(badSrc.webPreferences.preload, undefined);
    }

    const badPartition = run(
      { preload: allowedPreloadPath },
      { partition: "persist:other", src: "https://example.com" },
    );
    assert.equal(badPartition.allowed, false);
    assert.equal(badPartition.prevented, true);
  });

  it("denies popups, webviews, and arbitrary navigations on auxiliary Electron windows", () => {
    const fake = makeFakeBrowserWindow();
    const blockedUrls: Array<string> = [];

    attachAuxiliaryWebContentsGuards(fake.window.webContents, {
      onBlockedNavigation: (url) => {
        blockedUrls.push(url);
      },
    });

    const openHandler = fake.setWindowOpenHandler.mock.calls[0]?.[0] as
      | ((details: { url: string }) => { action: string })
      | undefined;
    assert.isDefined(openHandler);
    assert.deepEqual(openHandler!({ url: "https://evil.example" }), { action: "deny" });

    const webviewEvent = { preventDefault: vi.fn() };
    fake.webContentsListeners.get("will-attach-webview")?.(
      webviewEvent,
      {},
      { src: "https://evil.example" },
    );
    assert.equal(webviewEvent.preventDefault.mock.calls.length, 1);

    const navEvent = { preventDefault: vi.fn() };
    fake.webContentsListeners.get("will-navigate")?.(navEvent, "https://evil.example/phish");
    assert.equal(navEvent.preventDefault.mock.calls.length, 1);
    assert.deepEqual(blockedUrls, ["https://evil.example/phish"]);

    const redirectEvent = { preventDefault: vi.fn() };
    fake.webContentsListeners.get("will-redirect")?.(
      redirectEvent,
      "https://evil.example/redirect",
    );
    assert.equal(redirectEvent.preventDefault.mock.calls.length, 1);

    const frameEvent = {
      url: "file:///etc/passwd",
      isMainFrame: false,
      preventDefault: vi.fn(),
    };
    fake.webContentsListeners.get("will-frame-navigate")?.(frameEvent);
    assert.equal(frameEvent.preventDefault.mock.calls.length, 1);
    assert.deepEqual(blockedUrls, [
      "https://evil.example/phish",
      "https://evil.example/redirect",
      "file:///etc/passwd",
    ]);
  });

  it("rejects protocol-relative paths in same-origin navigation and hardens preview child popup windows", () => {
    assert.equal(
      isSameOriginRendererNavigation({
        applicationUrl: "sollacode://app/",
        navigationUrl: "sollacode://app//evil.example/pwn",
      }),
      false,
    );
    assert.equal(
      isSameOriginRendererNavigation({
        applicationUrl: "sollacode://app/",
        navigationUrl: "sollacode://app/\\evil.example/pwn",
      }),
      false,
    );
    for (const untrustedNavUrl of [
      "sollacode://app/api/assets/tok/index.html",
      "sollacode://app/api/view/report.html",
      "sollacode://app/api/relay/env-1/api/assets/tok/index.html",
      "sollacode://app/api/relay/env-1/api/view/doc.html",
      "sollacode://app/__solla/remote-asset?url=http%3A%2F%2F192.0.2.10%3A3773%2Fapi%2Fassets%2Fa",
      "sollacode://app/__solla/remote-artifact/abc/index.html",
      "sollacode://app/%61pi/assets/tok/index.html",
      "sollacode://app/__solla/%72emote-artifact/abc/index.html",
    ]) {
      assert.equal(
        isSameOriginRendererNavigation({
          applicationUrl: "sollacode://app/",
          navigationUrl: untrustedNavUrl,
        }),
        false,
        `expected untrusted content navigation to be blocked: ${untrustedNavUrl}`,
      );
    }
    assert.equal(
      isSameOriginRendererNavigation({
        applicationUrl: "sollacode://app/",
        navigationUrl: "sollacode://app/settings/general",
      }),
      true,
    );

    assert.equal(isAllowedPopupNavigationUrl("https://accounts.example.com/oauth"), true);
    assert.equal(isAllowedPopupNavigationUrl("http://127.0.0.1:3000/callback"), true);
    assert.equal(isAllowedPopupNavigationUrl("about:blank"), true);
    assert.equal(isAllowedPopupNavigationUrl("ABOUT:BLANK"), true);
    for (const badUrl of [
      "file:///etc/passwd",
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "sollacode://app/settings",
      "t3code-dev://app/",
    ]) {
      assert.equal(isAllowedPopupNavigationUrl(badUrl), false);
    }

    assert.equal(isAllowedGuestFrameNavigationUrl("https://embed.example/frame"), true);
    assert.equal(isAllowedGuestFrameNavigationUrl("about:srcdoc"), true);
    assert.equal(isAllowedGuestFrameNavigationUrl("blob:https://embed.example/123"), true);
    assert.equal(isAllowedGuestFrameNavigationUrl("blob:null/123"), true);
    assert.equal(isAllowedGuestFrameNavigationUrl("data:text/html,ok"), true);
    for (const badSubframeUrl of [
      "file:///etc/passwd",
      "javascript:alert(1)",
      "sollacode://app/settings",
      "t3code-dev://app/",
      "blob:file:///etc/passwd",
      "blob:sollacode://app/123",
    ]) {
      assert.equal(isAllowedGuestFrameNavigationUrl(badSubframeUrl), false, badSubframeUrl);
    }

    assert.equal(
      isAllowedMainWindowSubframeNavigation({
        applicationUrl: "sollacode://app/",
        navigationUrl: "sollacode://app/__solla/remote-artifact/abc/index.html",
      }),
      true,
    );
    assert.equal(
      isAllowedMainWindowSubframeNavigation({
        applicationUrl: "sollacode://app/",
        navigationUrl: "sollacode://app//evil.example/pwn",
      }),
      false,
    );

    const fake = makeFakeBrowserWindow();
    const offMock = vi.fn();
    const popupWc = {
      setWindowOpenHandler: fake.setWindowOpenHandler,
      on: fake.window.webContents.on,
      off: offMock,
    } as unknown as Pick<Electron.WebContents, "setWindowOpenHandler" | "on" | "off">;
    const newTabs: Array<{ url: string; background: boolean }> = [];
    const detach = attachPopupSecurityGuards(popupWc, {
      onSafeNewTab: (url, background) => {
        newTabs.push({ url, background });
      },
    });

    const openHandler = fake.setWindowOpenHandler.mock.calls[0]?.[0] as
      | ((details: { url: string; disposition: string }) => { action: string })
      | undefined;
    assert.isDefined(openHandler);
    assert.deepEqual(
      openHandler!({ url: "https://nested.example/page", disposition: "foreground-tab" }),
      { action: "deny" },
    );
    assert.deepEqual(openHandler!({ url: "file:///etc/passwd", disposition: "new-window" }), {
      action: "deny",
    });
    assert.deepEqual(newTabs, [{ url: "https://nested.example/page", background: false }]);

    const webviewEvent = { preventDefault: vi.fn() };
    fake.webContentsListeners.get("will-attach-webview")?.(webviewEvent);
    assert.equal(webviewEvent.preventDefault.mock.calls.length, 1);

    const blockedNavEvent = { url: "file:///etc/passwd", preventDefault: vi.fn() };
    fake.webContentsListeners.get("will-navigate")?.(blockedNavEvent, blockedNavEvent.url);
    assert.equal(blockedNavEvent.preventDefault.mock.calls.length, 1);

    const allowedNavEvent = { url: "https://nested.example/ok", preventDefault: vi.fn() };
    fake.webContentsListeners.get("will-navigate")?.(allowedNavEvent, allowedNavEvent.url);
    assert.equal(allowedNavEvent.preventDefault.mock.calls.length, 0);

    const blockedRedirectEvent = { url: "file:///etc/passwd", preventDefault: vi.fn() };
    fake.webContentsListeners.get("will-redirect")?.(
      blockedRedirectEvent,
      blockedRedirectEvent.url,
    );
    assert.equal(blockedRedirectEvent.preventDefault.mock.calls.length, 1);

    const allowedRedirectEvent = {
      url: "https://nested.example/redirected",
      preventDefault: vi.fn(),
    };
    fake.webContentsListeners.get("will-redirect")?.(
      allowedRedirectEvent,
      allowedRedirectEvent.url,
    );
    assert.equal(allowedRedirectEvent.preventDefault.mock.calls.length, 0);

    const blockedSubframeEvent = {
      url: "file:///etc/passwd",
      isMainFrame: false,
      preventDefault: vi.fn(),
    };
    fake.webContentsListeners.get("will-frame-navigate")?.(blockedSubframeEvent);
    assert.equal(blockedSubframeEvent.preventDefault.mock.calls.length, 1);

    const blockedMainFrameDataEvent = {
      url: "data:text/html,<script>alert(1)</script>",
      isMainFrame: true,
      preventDefault: vi.fn(),
    };
    fake.webContentsListeners.get("will-frame-navigate")?.(blockedMainFrameDataEvent);
    assert.equal(blockedMainFrameDataEvent.preventDefault.mock.calls.length, 1);

    const allowedSubframeEvent = {
      url: "about:srcdoc",
      isMainFrame: false,
      preventDefault: vi.fn(),
    };
    fake.webContentsListeners.get("will-frame-navigate")?.(allowedSubframeEvent);
    assert.equal(allowedSubframeEvent.preventDefault.mock.calls.length, 0);

    detach();
    assert.equal(offMock.mock.calls.length, 4);

    // Calling detach when the popup WebContents is already destroyed must be a safe no-op.
    const destroyedOffMock = vi.fn();
    const destroyedPopupWc = {
      setWindowOpenHandler: vi.fn(),
      on: vi.fn(),
      off: destroyedOffMock,
      isDestroyed: () => true,
    } as unknown as Parameters<typeof attachPopupSecurityGuards>[0];
    const detachDestroyed = attachPopupSecurityGuards(destroyedPopupWc);
    detachDestroyed();
    assert.equal(destroyedOffMock.mock.calls.length, 0);
  });
});
