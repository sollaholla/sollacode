import type { DesktopOrchestratorBubbleState } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Electron from "electron";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { getDesktopUrl } from "../electron/ElectronProtocol.ts";
import { ORCHESTRATOR_BUBBLE_STATE_CHANNEL } from "../ipc/channels.ts";
import { makeComponentLogger } from "../app/DesktopObservability.ts";
import { isSameOriginRendererNavigation } from "./DesktopWindowSecurity.ts";

/**
 * The floating always-on-top voice orb.
 *
 * One frameless transparent window that outlives the main window: it stays on
 * every workspace (macOS panel, like the preview picture-in-picture window) so
 * the orchestrator is reachable and its speech visible no matter what the user
 * is doing. The renderer is the ordinary web bundle deep-linked to the
 * dedicated bubble entry (`#/orchestrator-bubble`), so it ships with the app
 * like every other surface.
 *
 * The window is deliberately dumb: all voice state arrives from the main
 * window's renderer (the only place the WebRTC session can live) through the
 * relay in `ipc/methods/orchestratorBubble.ts`.
 */

/**
 * Keep the transparent window's existing dimensions so saved positions do not
 * move during the visual redesign. The compact galaxy occupies under 90px,
 * and the remaining click-through space holds its short-lived hover hint.
 */
const BUBBLE_WINDOW_SIZE = 288;
/** Conservative edge clearance, including the galaxy's glow and thread control. */
const BUBBLE_ORB_MAX_RADIUS = 56;
const BUBBLE_SCREEN_MARGIN = 24;
const DEV_LOAD_RETRY_DELAY_MS = 1_500;
const DEV_LOAD_RETRY_LIMIT = 10;

export interface OrchestratorBubblePosition {
  readonly x: number;
  readonly y: number;
}

export class OrchestratorBubbleWindow extends Context.Service<
  OrchestratorBubbleWindow,
  {
    /** Create or destroy the window. Idempotent in both directions. */
    readonly setVisible: (visible: boolean) => Effect.Effect<void>;
    /** Latch the newest voice state and forward it to the bubble window. */
    readonly publishState: (state: DesktopOrchestratorBubbleState) => Effect.Effect<void>;
    /** Move the window while dragging (absolute screen coordinates). */
    readonly move: (position: OrchestratorBubblePosition) => Effect.Effect<void>;
    /**
     * Latch the cursor-to-window grab offset from the OS cursor, so Windows
     * DPI and `window.screenX` cannot freeze or jump the orb.
     */
    readonly beginDrag: Effect.Effect<void>;
    /** Persist the current window position as the resting spot. */
    readonly persistPosition: Effect.Effect<void>;
    /**
     * Take or release OS clicks. The window is mostly empty transparent space
     * around the orb; the renderer turns this on only while the cursor is
     * actually over the orb, so the rest stays click-through.
     */
    readonly setInteractive: (interactive: boolean) => Effect.Effect<void>;
    readonly destroy: Effect.Effect<void>;
  }
>()("@t3tools/desktop/window/OrchestratorBubbleWindow") {}

const { logInfo, logWarning } = makeComponentLogger("orchestrator-bubble");

type BubbleArea = Pick<Electron.Rectangle, "x" | "y" | "width" | "height">;

/** Cursor minus grab offset, rounded — Electron rejects float positions. */
export function resolveBubbleDragPosition(
  cursor: OrchestratorBubblePosition,
  grabOffset: OrchestratorBubblePosition,
): OrchestratorBubblePosition {
  return {
    x: Math.round(cursor.x - grabOffset.x),
    y: Math.round(cursor.y - grabOffset.y),
  };
}

/**
 * The window position that keeps the orb whole inside `area`.
 *
 * Judged on the orb, not the window: the window is mostly transparent
 * padding around the orb at its centre, so the window itself must be allowed
 * past the edge for the orb to reach it (on macOS that needs
 * `enableLargerThanScreen`, or the top stops the orb half a window below the
 * menu bar).
 */
export function clampBubbleToArea(
  position: OrchestratorBubblePosition,
  area: BubbleArea,
): OrchestratorBubblePosition {
  const centerX = position.x + BUBBLE_WINDOW_SIZE / 2;
  const centerY = position.y + BUBBLE_WINDOW_SIZE / 2;
  // An area narrower than the orb would invert these bounds; clamp the span
  // first so the centre stays inside it either way.
  const spanX = Math.max(0, area.width - BUBBLE_ORB_MAX_RADIUS * 2);
  const spanY = Math.max(0, area.height - BUBBLE_ORB_MAX_RADIUS * 2);
  const clampedX = Math.min(
    Math.max(centerX, area.x + BUBBLE_ORB_MAX_RADIUS),
    area.x + BUBBLE_ORB_MAX_RADIUS + spanX,
  );
  const clampedY = Math.min(
    Math.max(centerY, area.y + BUBBLE_ORB_MAX_RADIUS),
    area.y + BUBBLE_ORB_MAX_RADIUS + spanY,
  );
  return {
    x: Math.round(clampedX - BUBBLE_WINDOW_SIZE / 2),
    y: Math.round(clampedY - BUBBLE_WINDOW_SIZE / 2),
  };
}

/**
 * Where a saved spot should open, or null when the orb's centre is on no live
 * display. `displays` are work areas (no menu bar or Dock). A spot partly off
 * its display is nudged back on rather than discarded, so a moved monitor or
 * a smaller window from an older release does not fling the orb to a corner.
 */
export function resolveInitialBubblePosition(
  persisted: OrchestratorBubblePosition | null,
  displays: ReadonlyArray<BubbleArea>,
): OrchestratorBubblePosition | null {
  if (persisted === null) return null;
  const centerX = persisted.x + BUBBLE_WINDOW_SIZE / 2;
  const centerY = persisted.y + BUBBLE_WINDOW_SIZE / 2;
  const display = displays.find(
    (candidate) =>
      centerX >= candidate.x &&
      centerX <= candidate.x + candidate.width &&
      centerY >= candidate.y &&
      centerY <= candidate.y + candidate.height,
  );
  return display === undefined ? null : clampBubbleToArea(persisted, display);
}

/** The usable area of the display under `point`, or null when Electron cannot say. */
function workAreaAt(point: OrchestratorBubblePosition): BubbleArea | null {
  try {
    return Electron.screen.getDisplayNearestPoint(point).workArea;
  } catch {
    return null;
  }
}

/**
 * Restricts the auxiliary orchestrator bubble window to same-origin renderer
 * navigations and denies all popup windows and `<webview>` attachments.
 */
export function attachOrchestratorBubbleWebContentsPolicies(
  webContents: Pick<Electron.WebContents, "setWindowOpenHandler" | "on">,
  applicationUrl: string,
): void {
  webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  webContents.on("will-attach-webview", (event) => {
    event.preventDefault();
  });
  const handleBubbleNavigation = (event: Electron.Event, navigationUrl: string) => {
    if (isSameOriginRendererNavigation({ applicationUrl, navigationUrl })) {
      return;
    }
    event.preventDefault();
  };
  webContents.on("will-navigate", handleBubbleNavigation);
  webContents.on("will-redirect", handleBubbleNavigation);
  webContents.on("will-frame-navigate", (details) => {
    if (isSameOriginRendererNavigation({ applicationUrl, navigationUrl: details.url })) {
      return;
    }
    details.preventDefault();
  });
}

export const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const desktopSettings = yield* DesktopAppSettings.DesktopAppSettings;
  // Electron event callbacks land outside any fiber; run follow-up effects
  // with the construction context, the same way DesktopWindow does.
  const context = yield* Effect.context<never>();
  const runFork = Effect.runForkWith(context);
  const runPromise = Effect.runPromiseWith(context);

  const windowRef = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
  const dragGrabRef = yield* Ref.make<Option.Option<OrchestratorBubblePosition>>(Option.none());
  const latchedStateRef = yield* Ref.make<DesktopOrchestratorBubbleState>({
    status: "idle",
    micLevel: 0,
    assistantLevel: 0,
  });

  const liveWindow = Ref.get(windowRef).pipe(
    Effect.map(Option.filter((window) => !window.isDestroyed())),
  );

  const defaultPosition = Effect.sync((): OrchestratorBubblePosition => {
    try {
      const workArea = Electron.screen.getPrimaryDisplay().workArea;
      return {
        x: workArea.x + workArea.width - BUBBLE_WINDOW_SIZE - BUBBLE_SCREEN_MARGIN,
        y: workArea.y + workArea.height - BUBBLE_WINDOW_SIZE - BUBBLE_SCREEN_MARGIN,
      };
    } catch {
      return { x: 80, y: 80 };
    }
  });

  const setInteractive = (interactive: boolean) =>
    liveWindow.pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.void,
          onSome: (window) =>
            Effect.sync(() => {
              // `forward` keeps mousemove flowing to the renderer while the
              // window is click-through, which is the only way it can notice
              // the cursor arriving over the orb and take clicks back.
              window.setIgnoreMouseEvents(!interactive, { forward: true });
            }),
        }),
      ),
    );

  const sendLatchedState = (window: Electron.BrowserWindow) =>
    Ref.get(latchedStateRef).pipe(
      Effect.flatMap((state) =>
        Effect.sync(() => {
          if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
            window.webContents.send(ORCHESTRATOR_BUBBLE_STATE_CHANNEL, state);
          }
        }),
      ),
    );

  const createWindow = Effect.gen(function* () {
    const persistedSettings = yield* desktopSettings.get;
    const displays = yield* Effect.sync(() => {
      try {
        return Electron.screen.getAllDisplays().map((display) => display.workArea);
      } catch {
        return [];
      }
    });
    const position =
      resolveInitialBubblePosition(persistedSettings.orchestratorBubblePosition, displays) ??
      (yield* defaultPosition);

    const window = yield* electronWindow
      .create({
        x: position.x,
        y: position.y,
        width: BUBBLE_WINDOW_SIZE,
        height: BUBBLE_WINDOW_SIZE,
        show: false,
        frame: false,
        transparent: true,
        hasShadow: false,
        resizable: false,
        movable: true,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        skipTaskbar: true,
        autoHideMenuBar: true,
        // macOS panel + focusable:false still receives clicks via
        // acceptFirstMouse. Windows silently drops pointer-move (and capture)
        // on unfocusable transparent windows, so the orb cannot be dragged.
        focusable: environment.platform !== "darwin",
        acceptFirstMouse: true,
        // macOS keeps a window's top below the menu bar; the orb sits half a
        // window below the top, so without this it could not be dragged up.
        enableLargerThanScreen: true,
        backgroundColor: "#00000000",
        ...(environment.platform === "darwin" ? { type: "panel" as const } : {}),
        webPreferences: {
          preload: environment.preloadPath,
          // The orb animates with live audio levels; throttling a hidden or
          // occluded window would freeze it exactly when it is most useful.
          backgroundThrottling: false,
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
        },
      })
      .pipe(
        Effect.tapCause((cause) => logWarning("failed to create bubble window", { cause })),
        Effect.option,
      );
    if (Option.isNone(window)) return;

    const bubble = window.value;
    const applicationUrl = getDesktopUrl(environment.isDevelopment);
    attachOrchestratorBubbleWebContentsPolicies(bubble.webContents, applicationUrl);
    // The bubble must never stand in for the main window (dock activations,
    // menu actions) and must be skipped by appearance syncing, which would
    // paint its transparent background opaque.
    yield* electronWindow.markAuxiliary(bubble);
    // Same visibility contract as the preview picture-in-picture window: on
    // top of everything, on every workspace, without yanking the app out of
    // its regular activation policy.
    bubble.setAlwaysOnTop(true, environment.platform === "darwin" ? "floating" : "normal");
    // Click-through until the renderer says the cursor is over the orb. The
    // window is mostly transparent padding, and without this it would sit on
    // top of everything swallowing clicks meant for what is behind it.
    bubble.setIgnoreMouseEvents(true, { forward: true });
    if (environment.platform === "darwin") {
      bubble.setVisibleOnAllWorkspaces(true, {
        visibleOnFullScreen: true,
        skipTransformProcessType: true,
      });
    }

    let devLoadRetries = 0;
    bubble.webContents.on(
      "did-fail-load",
      (_event, errorCode, _errorDescription, _validatedUrl, isMainFrame) => {
        // The dev server may still be compiling when the bubble races it up.
        // Only retry main-frame failures (ignore subframe loads and user/nav aborts).
        if (
          !isMainFrame ||
          errorCode === -3 ||
          !environment.isDevelopment ||
          devLoadRetries >= DEV_LOAD_RETRY_LIMIT
        ) {
          return;
        }
        devLoadRetries += 1;
        runFork(
          Effect.sleep(DEV_LOAD_RETRY_DELAY_MS).pipe(
            Effect.andThen(
              Effect.sync(() => {
                if (!bubble.isDestroyed()) {
                  void bubble
                    .loadURL(`${getDesktopUrl(environment.isDevelopment)}#/orchestrator-bubble`)
                    .catch(() => undefined);
                }
              }),
            ),
          ),
        );
      },
    );
    bubble.webContents.once("did-finish-load", () => {
      if (!bubble.isDestroyed()) {
        bubble.showInactive();
      }
    });

    yield* Ref.set(windowRef, Option.some(bubble));
    // A monitor unplugged or rescaled under the orb would strand it off
    // screen; pull it back onto the display nearest its centre.
    const keepOnScreen = () => {
      if (bubble.isDestroyed()) return;
      const [x = 0, y = 0] = bubble.getPosition();
      const area = workAreaAt({
        x: x + BUBBLE_WINDOW_SIZE / 2,
        y: y + BUBBLE_WINDOW_SIZE / 2,
      });
      if (area === null) return;
      const next = clampBubbleToArea({ x, y }, area);
      if (next.x !== x || next.y !== y) bubble.setPosition(next.x, next.y, false);
    };
    Electron.screen.on("display-removed", keepOnScreen);
    Electron.screen.on("display-metrics-changed", keepOnScreen);
    bubble.once("closed", () => {
      Electron.screen.removeListener("display-removed", keepOnScreen);
      Electron.screen.removeListener("display-metrics-changed", keepOnScreen);
      // Clearing only if the ref still points at this window keeps a
      // close-then-recreate race from destroying the fresh window's handle.
      void runPromise(
        Ref.update(windowRef, (current) =>
          Option.isSome(current) && current.value === bubble ? Option.none() : current,
        ),
      );
    });
    // Push the latched state as soon as the renderer is able to receive it.
    bubble.webContents.once("did-finish-load", () => {
      void runPromise(sendLatchedState(bubble));
    });

    yield* Effect.sync(() => {
      // Load failures surface through `did-fail-load` above; the promise
      // rejection is the same signal twice.
      void bubble
        .loadURL(`${getDesktopUrl(environment.isDevelopment)}#/orchestrator-bubble`)
        .catch(() => undefined);
    });
    yield* logInfo("bubble window created", { x: position.x, y: position.y });
  });

  const destroy = Effect.gen(function* () {
    const window = yield* liveWindow;
    yield* Ref.set(windowRef, Option.none());
    if (Option.isSome(window)) {
      yield* Effect.sync(() => window.value.destroy());
    }
  });

  return OrchestratorBubbleWindow.of({
    setVisible: (visible) =>
      Effect.gen(function* () {
        const existing = yield* liveWindow;
        if (visible && Option.isNone(existing)) {
          yield* createWindow;
          return;
        }
        if (!visible && Option.isSome(existing)) {
          yield* destroy;
        }
      }),
    publishState: (state) =>
      Effect.gen(function* () {
        yield* Ref.set(latchedStateRef, state);
        const window = yield* liveWindow;
        if (Option.isSome(window)) {
          yield* sendLatchedState(window.value);
        }
      }),
    beginDrag: liveWindow.pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Ref.set(dragGrabRef, Option.none()),
          onSome: (window) =>
            Effect.sync(() => {
              const cursor = Electron.screen.getCursorScreenPoint();
              const [wx, wy] = window.getPosition();
              return { x: cursor.x - (wx ?? 0), y: cursor.y - (wy ?? 0) };
            }).pipe(Effect.flatMap((grab) => Ref.set(dragGrabRef, Option.some(grab)))),
        }),
      ),
    ),
    move: (position) =>
      liveWindow.pipe(
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.void,
            onSome: (window) =>
              Effect.gen(function* () {
                const grab = yield* Ref.get(dragGrabRef);
                const cursor = Electron.screen.getCursorScreenPoint();
                const requested = Option.match(grab, {
                  onNone: () => ({ x: Math.round(position.x), y: Math.round(position.y) }),
                  onSome: (offset) => resolveBubbleDragPosition(cursor, offset),
                });
                // Kept on the display the cursor is on, so the orb can reach
                // every edge of it but never leave it.
                const area = workAreaAt(cursor);
                const next = area === null ? requested : clampBubbleToArea(requested, area);
                window.setPosition(next.x, next.y, false);
              }),
          }),
        ),
      ),
    persistPosition: Effect.gen(function* () {
      yield* Ref.set(dragGrabRef, Option.none());
      const window = yield* liveWindow;
      if (Option.isNone(window)) return;
      const [x, y] = window.value.getPosition();
      yield* desktopSettings
        .setOrchestratorBubblePosition({ x: x ?? 0, y: y ?? 0 })
        .pipe(Effect.catchCause((cause) => logWarning("failed to persist position", { cause })));
    }),
    setInteractive,
    destroy,
  });
});

export const layer = Layer.effect(OrchestratorBubbleWindow, make);
