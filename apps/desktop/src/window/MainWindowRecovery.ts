import type { DesktopPrimaryConnectionPhase } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as SubscriptionRef from "effect/SubscriptionRef";

import type * as Electron from "electron";

import type { DesktopEventLogEnvironment } from "../app/desktopEventLog.ts";
import { recordDesktopProcessEvent } from "../app/DesktopProcessDiagnostics.ts";
import type * as DesktopState from "../app/DesktopState.ts";
import {
  initialRecoveryState,
  isLostPageLoad,
  mainWindowStatus,
  rendererLossReason,
  resolveReloadTarget,
  stepRecovery,
  type RecoveryAction,
  type RecoveryEvent,
} from "./MainWindowRecovery.logic.ts";

export interface MainWindowRecoveryDeps {
  readonly environment: DesktopEventLogEnvironment;
  readonly desktopState: DesktopState.DesktopState["Service"];
  readonly runFork: (effect: Effect.Effect<void>) => Fiber.Fiber<void>;
  readonly showOverlay: (
    window: Electron.BrowserWindow,
    reason: "reload-failed" | "server-down",
  ) => Effect.Effect<void>;
  readonly closeOverlay: Effect.Effect<void>;
}

/**
 * Brings the main window's page back when it dies or stays disconnected. It
 * only ever reloads the page: the server and its chats keep running, and a
 * hidden window stays hidden.
 */
export function makeMainWindowRecovery(deps: MainWindowRecoveryDeps) {
  const { environment, desktopState, runFork } = deps;
  let current:
    | { readonly window: Electron.BrowserWindow; readonly applicationUrl: string }
    | undefined;
  let hasBeenShown = false;
  let state = initialRecoveryState(false, 0);
  let timer: Fiber.Fiber<void> | undefined;
  let reloadOnceProcessEnds = false;

  const liveWindow = () =>
    current === undefined || current.window.isDestroyed() ? undefined : current;

  const clearTimer = () => {
    if (timer === undefined) return;
    const pending = timer;
    timer = undefined;
    runFork(Fiber.interrupt(pending));
  };

  const loadPage = () => {
    const live = liveWindow();
    if (live === undefined) return;
    const { webContents } = live.window;
    const target = resolveReloadTarget({
      currentUrl: webContents.getURL(),
      applicationUrl: live.applicationUrl,
      everConnected: state.everConnected,
    });
    if (target.type === "in-place") {
      webContents.reload();
    } else {
      // `did-fail-load` reports a failure, so it isn't handled a second time here.
      void live.window.loadURL(target.url).catch(() => undefined);
    }
  };

  const reload = (action: Extract<RecoveryAction, { readonly type: "reload" }>) => {
    const live = liveWindow();
    if (live === undefined) return;
    const { webContents } = live.window;
    // The first try lets a live page save its drafts. If that didn't help the
    // page may be stuck, so its process is ended before the next one.
    const endsProcess = action.attempt > 1 && !webContents.isCrashed();
    recordDesktopProcessEvent(environment, {
      event: "main-window-reload",
      attempt: action.attempt,
      reason: action.reason,
      endedProcess: endsProcess,
    });
    reloadOnceProcessEnds = endsProcess;
    if (endsProcess) {
      // Electron drops a reload that starts before the process has ended.
      webContents.forcefullyCrashRenderer();
    } else {
      loadPage();
    }
  };

  const perform = (action: RecoveryAction): Effect.Effect<void> => {
    switch (action.type) {
      case "clear-timer":
        return Effect.sync(clearTimer);
      case "set-timer":
        return Effect.sync(() => {
          clearTimer();
          timer = runFork(
            Effect.sleep(action.delayMs).pipe(
              Effect.andThen(
                Effect.suspend(() => {
                  timer = undefined;
                  return dispatch({ type: "timer-fired" });
                }),
              ),
            ),
          );
        });
      case "reload":
        return Effect.sync(() => reload(action));
      case "reload-result":
        return Effect.sync(() =>
          recordDesktopProcessEvent(environment, {
            event: "main-window-reload-result",
            attempt: action.attempt,
            result: action.result,
          }),
        );
      case "show-overlay":
        return Effect.suspend(() => {
          const live = liveWindow();
          // A window the person has put away is retried when they open it again.
          const shown = live !== undefined && (live.window.isVisible() || !hasBeenShown);
          if (action.reason === "reload-failed") {
            recordDesktopProcessEvent(environment, {
              event: "main-window-reload-stopped",
              attempts: state.attempts,
              overlayShown: shown,
            });
          }
          return shown ? deps.showOverlay(live.window, action.reason) : Effect.void;
        });
      case "close-overlay":
        return deps.closeOverlay;
    }
  };

  const publishStatus = Effect.suspend(() => {
    const next = liveWindow() === undefined ? Option.none() : Option.some(mainWindowStatus(state));
    return SubscriptionRef.update(desktopState.mainWindow, (previous) =>
      Option.isSome(previous) &&
      Option.isSome(next) &&
      previous.value.state === next.value.state &&
      previous.value.sinceUnixMs === next.value.sinceUnixMs &&
      previous.value.reason === next.value.reason
        ? previous
        : next,
    );
  });

  const dispatch = (event: RecoveryEvent): Effect.Effect<void> =>
    Effect.gen(function* () {
      // Windows and processes end one by one while the app quits or updates.
      if (yield* Ref.get(desktopState.quitting)) {
        clearTimer();
        return;
      }
      const nowMs = yield* Clock.currentTimeMillis;
      if (liveWindow() === undefined) {
        clearTimer();
        const serverReady =
          event.type === "server-ready" || (event.type !== "server-not-ready" && state.serverReady);
        state = { ...initialRecoveryState(serverReady, nowMs), everConnected: state.everConnected };
      } else {
        const step = stepRecovery(state, event, nowMs);
        state = step.state;
        for (const action of step.actions) yield* perform(action);
      }
      yield* publishStatus;
    });

  /** Catches a dead renderer whose event was missed. */
  const noticeDeadPage = Effect.suspend(() =>
    liveWindow()?.window.webContents.isCrashed() === true &&
    !state.pageLost &&
    state.phase !== "reloading"
      ? dispatch({ type: "page-lost", reason: "crashed" })
      : Effect.void,
  );

  return {
    /** Starts looking after a newly created main window. */
    attach: (window: Electron.BrowserWindow, applicationUrl: string): Effect.Effect<void> =>
      Effect.suspend(() => {
        current = { window, applicationUrl };
        hasBeenShown = false;
        reloadOnceProcessEnds = false;
        window.once("show", () => {
          hasBeenShown = true;
        });
        // A failed load never gets here, so this is always a new, living page.
        window.webContents.on("did-navigate", () => {
          reloadOnceProcessEnds = false;
          runFork(dispatch({ type: "page-committed" }));
        });
        window.webContents.on("render-process-gone", (_event, details) => {
          if (reloadOnceProcessEnds) {
            reloadOnceProcessEnds = false;
            // Not from inside the event: Electron is still taking the page down.
            runFork(
              Effect.yieldNow.pipe(
                Effect.andThen(Ref.get(desktopState.quitting)),
                Effect.map((quitting) => {
                  if (!quitting) loadPage();
                }),
              ),
            );
            return;
          }
          const reason = rendererLossReason(details.reason);
          if (reason !== null) runFork(dispatch({ type: "page-lost", reason }));
        });
        window.on("closed", () => {
          if (current?.window !== window) return;
          current = undefined;
          clearTimer();
          runFork(publishStatus);
        });
        return dispatch({ type: "window-opened" });
      }),
    /** The main frame failed to load and nothing else is retrying it. */
    loadFailed: (errorCode: number): Effect.Effect<void> =>
      Effect.suspend(() => {
        if (!isLostPageLoad(errorCode)) return Effect.void;
        recordDesktopProcessEvent(environment, { event: "main-window-load-failed", errorCode });
        return dispatch({ type: "page-lost", reason: "load-failed" });
      }),
    serverReady: noticeDeadPage.pipe(Effect.andThen(dispatch({ type: "server-ready" }))),
    serverNotReady: dispatch({ type: "server-not-ready" }),
    connectionReported: (
      connection: DesktopPrimaryConnectionPhase,
      senderId: number | undefined,
    ): Effect.Effect<void> =>
      Effect.suspend(() =>
        senderId === undefined || senderId === liveWindow()?.window.webContents.id
          ? dispatch({ type: "connection-reported", connection })
          : Effect.void,
      ),
    /** A person opened the window, so a page that needs it is reloaded at once. */
    activated: noticeDeadPage.pipe(Effect.andThen(dispatch({ type: "activated" }))),
  };
}
