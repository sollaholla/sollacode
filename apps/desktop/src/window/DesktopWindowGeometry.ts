import type * as Electron from "electron";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";

import type * as DesktopAssets from "../app/DesktopAssets.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";

const TITLEBAR_HEIGHT = 40;
const TITLEBAR_COLOR = "#01000000"; // #00000000 does not work correctly on Linux
const TITLEBAR_LIGHT_SYMBOL_COLOR = "#1f2937";
const TITLEBAR_DARK_SYMBOL_COLOR = "#f8fafc";
const MAIN_WINDOW_BOUNDS_PERSIST_DEBOUNCE_MS = 500;

export type WindowTitleBarOptions = Pick<
  Electron.BrowserWindowConstructorOptions,
  "titleBarOverlay" | "titleBarStyle" | "trafficLightPosition"
>;

export type DisplayBounds = Pick<Electron.Rectangle, "x" | "y" | "width" | "height">;

export function getIconOption(
  iconPaths: DesktopAssets.DesktopIconPaths,
  platform: NodeJS.Platform,
): { icon: string } | Record<string, never> {
  if (platform === "darwin") return {}; // macOS uses .icns from app bundle
  const ext = platform === "win32" ? "ico" : "png";
  return Option.match(iconPaths[ext], {
    onNone: () => ({}),
    onSome: (icon) => ({ icon }),
  });
}

export function getInitialWindowBackgroundColor(shouldUseDarkColors: boolean): string {
  return shouldUseDarkColors ? "#0a0a0a" : "#ffffff";
}

function windowFitsWithinDisplay(
  windowBounds: DesktopAppSettings.DesktopWindowBounds,
  displayBounds: DisplayBounds,
): boolean {
  return (
    windowBounds.x >= displayBounds.x &&
    windowBounds.y >= displayBounds.y &&
    windowBounds.x + windowBounds.width <= displayBounds.x + displayBounds.width &&
    windowBounds.y + windowBounds.height <= displayBounds.y + displayBounds.height
  );
}

function windowBoundsEqual(
  left: DesktopAppSettings.DesktopWindowBounds,
  right: DesktopAppSettings.DesktopWindowBounds,
): boolean {
  return (
    left.x === right.x &&
    left.y === right.y &&
    left.width === right.width &&
    left.height === right.height
  );
}

export function resolveInitialMainWindowBounds(
  persistedBounds: DesktopAppSettings.DesktopWindowBounds | null,
  displays: readonly DisplayBounds[],
): DesktopAppSettings.DesktopWindowBounds | typeof DesktopAppSettings.DEFAULT_MAIN_WINDOW_SIZE {
  if (
    persistedBounds !== null &&
    displays.some((display) => windowFitsWithinDisplay(persistedBounds, display))
  ) {
    return persistedBounds;
  }
  return DesktopAppSettings.DEFAULT_MAIN_WINDOW_SIZE;
}

export function getWindowTitleBarOptions(
  shouldUseDarkColors: boolean,
  platform: NodeJS.Platform,
): WindowTitleBarOptions {
  // Keep the entire renderer (including portals and native preview views) inside
  // the client area. The OS owns the caption through zoom and window state changes.
  if (platform === "darwin" || platform === "win32") {
    return { titleBarStyle: "default" };
  }

  return {
    titleBarStyle: "hidden",
    titleBarOverlay: {
      color: TITLEBAR_COLOR,
      height: TITLEBAR_HEIGHT,
      symbolColor: shouldUseDarkColors ? TITLEBAR_DARK_SYMBOL_COLOR : TITLEBAR_LIGHT_SYMBOL_COLOR,
    },
  };
}

export function syncWindowAppearance(
  window: Electron.BrowserWindow,
  shouldUseDarkColors: boolean,
  platform: NodeJS.Platform,
): Effect.Effect<void> {
  return Effect.sync(() => {
    if (window.isDestroyed()) {
      return;
    }

    window.setBackgroundColor(getInitialWindowBackgroundColor(shouldUseDarkColors));
    const { titleBarOverlay } = getWindowTitleBarOptions(shouldUseDarkColors, platform);
    if (typeof titleBarOverlay === "object") {
      window.setTitleBarOverlay(titleBarOverlay);
    }
  });
}

export type RevealSubscription = (listener: () => void) => void;

export function bindFirstRevealTrigger(
  subscribers: readonly RevealSubscription[],
  reveal: () => void,
): void {
  let revealed = false;
  const fire = () => {
    if (revealed) return;
    revealed = true;
    reveal();
  };
  for (const subscribe of subscribers) {
    subscribe(fire);
  }
}

export function attachMainWindowBoundsPersistence(input: {
  readonly window: Electron.BrowserWindow;
  readonly persistedBounds: DesktopAppSettings.DesktopWindowBounds | null;
  readonly restoredPersistedBounds: boolean;
  readonly persistedMaximized: boolean;
  readonly desktopSettings: Effect.Success<typeof DesktopAppSettings.DesktopAppSettings>;
  readonly runFork: <A, E>(effect: Effect.Effect<A, E>) => Fiber.Fiber<A, E>;
  readonly logWindowWarning: (
    message: string,
    annotations?: Record<string, unknown>,
  ) => Effect.Effect<void>;
}) {
  const {
    window,
    persistedBounds,
    restoredPersistedBounds,
    persistedMaximized,
    desktopSettings,
    runFork,
    logWindowWarning,
  } = input;

  let boundsPersistFiber: Fiber.Fiber<void, never> | undefined;
  let pendingBoundsPersistFiber: Fiber.Fiber<void, never> | undefined;
  let boundsPersistenceEnabled = persistedBounds === null || restoredPersistedBounds;

  const readPersistableBounds = (): DesktopAppSettings.DesktopWindowBounds | null => {
    if (window.isDestroyed()) {
      return null;
    }
    const bounds =
      window.isFullScreen() || window.isMaximized() || window.isMinimized()
        ? window.getNormalBounds()
        : window.getBounds();
    return DesktopAppSettings.normalizeMainWindowBounds({
      x: Math.round(bounds.x),
      y: Math.round(bounds.y),
      width: Math.round(bounds.width),
      height: Math.round(bounds.height),
    });
  };

  const fallbackWindowBounds = boundsPersistenceEnabled ? null : readPersistableBounds();
  const fallbackWindowMaximized = persistedMaximized;

  const persistCurrentBounds = (): Fiber.Fiber<void, never> | undefined => {
    if (!boundsPersistenceEnabled) {
      return pendingBoundsPersistFiber;
    }
    const bounds = readPersistableBounds();
    if (bounds === null) {
      return pendingBoundsPersistFiber;
    }
    pendingBoundsPersistFiber = runFork(
      desktopSettings.setMainWindowBounds(bounds, window.isMaximized()).pipe(
        Effect.asVoid,
        Effect.catch((error) =>
          logWindowWarning("failed to persist main window bounds", {
            message: error.message,
          }),
        ),
      ),
    );
    return pendingBoundsPersistFiber;
  };

  const scheduleBoundsPersist = () => {
    if (!boundsPersistenceEnabled) {
      const currentBounds = readPersistableBounds();
      if (
        currentBounds === null ||
        (fallbackWindowBounds !== null &&
          windowBoundsEqual(currentBounds, fallbackWindowBounds) &&
          window.isMaximized() === fallbackWindowMaximized)
      ) {
        return;
      }
    }
    boundsPersistenceEnabled = true;
    if (boundsPersistFiber !== undefined) {
      const fiber = boundsPersistFiber;
      boundsPersistFiber = undefined;
      runFork(Fiber.interrupt(fiber));
    }
    boundsPersistFiber = runFork(
      Effect.sleep(MAIN_WINDOW_BOUNDS_PERSIST_DEBOUNCE_MS).pipe(
        Effect.andThen(
          Effect.sync(() => {
            boundsPersistFiber = undefined;
            void persistCurrentBounds();
          }),
        ),
      ),
    );
  };

  const clearBoundsPersist = () => {
    if (boundsPersistFiber === undefined) {
      return;
    }
    const fiber = boundsPersistFiber;
    boundsPersistFiber = undefined;
    runFork(Fiber.interrupt(fiber));
  };

  const flushBoundsPersist = Effect.sync(() => {
    clearBoundsPersist();
    return persistCurrentBounds();
  }).pipe(
    Effect.flatMap((fiber) =>
      fiber === undefined ? Effect.void : Fiber.join(fiber).pipe(Effect.asVoid),
    ),
  );

  window.on("resize", scheduleBoundsPersist);
  window.on("move", scheduleBoundsPersist);
  window.on("maximize", scheduleBoundsPersist);
  window.on("unmaximize", scheduleBoundsPersist);
  window.on("close", () => {
    runFork(flushBoundsPersist);
  });

  return {
    clearBoundsPersist,
    flushBoundsPersist,
  };
}
