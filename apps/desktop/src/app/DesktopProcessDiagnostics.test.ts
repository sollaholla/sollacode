// @effect-diagnostics nodeBuiltinImport:off - Tests inspect files written by native callbacks.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import type * as Electron from "electron";
import { vi } from "vite-plus/test";

vi.mock("electron", () => ({
  BrowserWindow: { fromWebContents: (page: { windowId?: number }) => ({ id: page.windowId }) },
}));

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import {
  PROCESS_EVENT_LOG_FILE,
  recordDesktopProcessEvent,
  registerProcessLossLog,
} from "./DesktopProcessDiagnostics.ts";
import { MAX_EVENT_LOG_BYTES } from "./desktopEventLog.ts";

const makeLogDir = Effect.acquireRelease(
  Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "solla-process-test-"))),
  (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
);

describe("process event log", () => {
  it.effect("records each lost process with its reason and exit code, on every platform", () =>
    Effect.gen(function* () {
      const logDir = yield* makeLogDir;
      const listeners = new Map<string, (...args: ReadonlyArray<unknown>) => void>();
      yield* registerProcessLossLog.pipe(
        Effect.provideService(DesktopEnvironment.DesktopEnvironment, {
          platform: "linux",
          logDir,
          appVersion: "1.2.3",
        } as DesktopEnvironment.DesktopEnvironment["Service"]),
        Effect.provideService(ElectronApp.ElectronApp, {
          on: (name: string, listener: (...args: ReadonlyArray<unknown>) => void) =>
            Effect.sync(() => listeners.set(name, listener)),
        } as unknown as ElectronApp.ElectronApp["Service"]),
        Effect.provideService(ElectronWindow.ElectronWindow, {
          isMainWindowId: (id: number) => id === 1,
        } as unknown as ElectronWindow.ElectronWindow["Service"]),
      );

      const rendererGone = (type: string, windowId: number, reason: string, exitCode: number) =>
        listeners.get("render-process-gone")?.(
          {},
          {
            windowId,
            getType: () => type,
            getURL: () => "https://private.example/",
          } as unknown as Electron.WebContents,
          { reason, exitCode },
        );
      rendererGone("window", 1, "oom", 9);
      rendererGone("webview", 1, "crashed", 11);
      rendererGone("window", 1, "clean-exit", 0);
      const childGone = listeners.get("child-process-gone");
      childGone?.({}, { type: "GPU", reason: "killed", exitCode: 2 });
      childGone?.({}, { type: "Utility", reason: "clean-exit", exitCode: 0 });

      const text = NodeFS.readFileSync(NodePath.join(logDir, PROCESS_EVENT_LOG_FILE), "utf8");
      const rows = text
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      assert.lengthOf(rows, 3);
      assert.deepInclude(rows[0], {
        event: "renderer-gone",
        page: "main-window",
        reason: "oom",
        exitCode: 9,
        version: "1.2.3",
      });
      assert.deepInclude(rows[1], { page: "browser-tab", reason: "crashed", exitCode: 11 });
      assert.deepInclude(rows[2], { event: "process-gone", process: "GPU", exitCode: 2 });
      assert.notInclude(text, "private.example");
    }).pipe(Effect.scoped),
  );

  it.effect("stays within its size limit and tolerates a folder it can't write", () =>
    Effect.gen(function* () {
      const logDir = yield* makeLogDir;
      const environment = { logDir, appVersion: "1.2.3" };
      const event = { event: "main-window-load-failed", errorCode: -102 } as const;
      for (let index = 0; index < 2_000; index += 1) recordDesktopProcessEvent(environment, event);

      const files = NodeFS.readdirSync(logDir);
      assert.sameMembers(files, [PROCESS_EVENT_LOG_FILE, `${PROCESS_EVENT_LOG_FILE}.1`]);
      for (const file of files) {
        assert.isAtMost(NodeFS.statSync(NodePath.join(logDir, file)).size, MAX_EVENT_LOG_BYTES);
      }
      const notAFolder = NodePath.join(logDir, PROCESS_EVENT_LOG_FILE);
      assert.doesNotThrow(() =>
        recordDesktopProcessEvent({ ...environment, logDir: notAFolder }, event),
      );
    }).pipe(Effect.scoped),
  );
});
