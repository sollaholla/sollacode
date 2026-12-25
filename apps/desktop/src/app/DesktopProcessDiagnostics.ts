import type { DesktopMainWindowLossReason } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as Electron from "electron";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import { appendDesktopEvent, type DesktopEventLogEnvironment } from "./desktopEventLog.ts";
import { makeComponentLogger } from "./DesktopObservability.ts";

export const PROCESS_EVENT_LOG_FILE = "desktop-process-events.ndjson";

const { logWarning } = makeComponentLogger("desktop-processes");

/** Never carries an address, a title or a tab id: people share this file. */
export type DesktopProcessEvent =
  | {
      readonly event: "process-gone";
      readonly process: string;
      readonly reason: string;
      readonly exitCode: number;
      readonly serviceName?: string;
    }
  | {
      readonly event: "renderer-gone";
      readonly page: "main-window" | "browser-tab" | "other-window";
      readonly reason: string;
      readonly exitCode: number;
    }
  | { readonly event: "main-window-load-failed"; readonly errorCode: number }
  | {
      readonly event: "main-window-reload";
      readonly attempt: number;
      readonly reason: DesktopMainWindowLossReason;
      /** The old page's process was ended first, in case it was stuck. */
      readonly endedProcess: boolean;
    }
  | {
      readonly event: "main-window-reload-result";
      readonly attempt: number;
      readonly result: string;
    }
  | {
      readonly event: "main-window-reload-stopped";
      readonly attempts: number;
      readonly overlayShown: boolean;
    };

export function recordDesktopProcessEvent(
  environment: DesktopEventLogEnvironment,
  event: DesktopProcessEvent,
): void {
  appendDesktopEvent(environment, PROCESS_EVENT_LOG_FILE, event);
}

/**
 * Records every renderer or child process that ends for any reason except a
 * clean exit. Without it a GPU, network or page process can die and take
 * features with it while the logs stay quiet.
 */
export const registerProcessLossLog = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const electronApp = yield* ElectronApp.ElectronApp;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const runFork = Effect.runForkWith(yield* Effect.context<never>());

  const record = (event: Extract<DesktopProcessEvent, { readonly reason: string }>) => {
    recordDesktopProcessEvent(environment, event);
    runFork(
      logWarning("process gone", { ...event }).pipe(Effect.withSpan("desktop.processes.gone")),
    );
  };

  yield* electronApp.on(
    "child-process-gone",
    (_event: Electron.Event, details: Electron.Details) => {
      if (details.reason === "clean-exit") return;
      record({
        event: "process-gone",
        process: details.type,
        reason: details.reason,
        exitCode: details.exitCode,
        ...(details.serviceName === undefined ? {} : { serviceName: details.serviceName }),
      });
    },
  );
  yield* electronApp.on(
    "render-process-gone",
    (
      _event: Electron.Event,
      webContents: Electron.WebContents,
      details: Electron.RenderProcessGoneDetails,
    ) => {
      if (details.reason === "clean-exit") return;
      const windowId = Electron.BrowserWindow.fromWebContents(webContents)?.id;
      record({
        event: "renderer-gone",
        page:
          webContents.getType() === "webview"
            ? "browser-tab"
            : windowId !== undefined && electronWindow.isMainWindowId(windowId)
              ? "main-window"
              : "other-window",
        reason: details.reason,
        exitCode: details.exitCode,
      });
    },
  );
});
