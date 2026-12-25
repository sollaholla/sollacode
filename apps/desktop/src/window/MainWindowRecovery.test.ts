// @effect-diagnostics nodeBuiltinImport:off - Tests read the log file the recovery writes.
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import type * as Electron from "electron";

import { PROCESS_EVENT_LOG_FILE } from "../app/DesktopProcessDiagnostics.ts";
import * as DesktopState from "../app/DesktopState.ts";
import { makeMainWindowRecovery } from "./MainWindowRecovery.ts";

const APP_URL = "sollacode://app/";
const MINUTE = 60_000;

/** A window whose page dies, loads and connects only when the test says so. */
const makeScenario = Effect.gen(function* () {
  const logDir = yield* Effect.acquireRelease(
    Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "solla-recovery-test-"))),
    (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
  );
  const desktopState = yield* DesktopState.DesktopState;
  const reloads: string[] = [];
  const overlays: string[] = [];
  let overlayOpen = false;
  const page = { crashed: false, ending: false, visible: true, destroyed: false };

  const webContents = Object.assign(new NodeEvents.EventEmitter(), {
    id: 7,
    getURL: () => `${APP_URL}#/chat/1`,
    isCrashed: () => page.crashed,
    reload: () => {
      // Like Electron, which drops a reload while the old process is still ending.
      reloads.push(page.ending ? "dropped" : "reload");
    },
    forcefullyCrashRenderer: () => {
      page.ending = true;
      reloads.push("end-process");
    },
  });
  const window = Object.assign(new NodeEvents.EventEmitter(), {
    webContents,
    isDestroyed: () => page.destroyed,
    isVisible: () => page.visible,
    loadURL: () => Promise.resolve(),
  });
  const recovery = makeMainWindowRecovery({
    environment: { logDir, appVersion: "1.2.3" },
    desktopState,
    // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- The controller forks from Electron event callbacks; this hands it the test's own clock.
    runFork: Effect.runForkWith(yield* Effect.context<never>()),
    showOverlay: (_window, reason) =>
      Effect.sync(() => {
        overlays.push(reason);
        overlayOpen = true;
      }),
    closeOverlay: Effect.sync(() => {
      overlayOpen = false;
    }),
  });

  const crash = (reason = "crashed", exitCode = 5) =>
    Effect.sync(() => {
      page.crashed = true;
      page.ending = false;
      webContents.emit("render-process-gone", {}, { reason, exitCode });
    });
  const load = Effect.sync(() => {
    page.crashed = false;
    webContents.emit("did-navigate", {}, APP_URL, 200);
  });
  const report = (phase: "connected" | "waiting" | "offline" | "blocked") =>
    recovery.connectionReported(phase, webContents.id);
  const connect = load.pipe(Effect.andThen(report("connected")));

  yield* recovery.serverReady;
  yield* recovery.attach(window as unknown as Electron.BrowserWindow, APP_URL);
  window.emit("show");
  return {
    recovery,
    desktopState,
    page,
    window,
    webContents,
    reloads,
    overlays,
    isOverlayOpen: () => overlayOpen,
    crash,
    load,
    report,
    connect,
    log: () =>
      NodeFS.readFileSync(NodePath.join(logDir, PROCESS_EVENT_LOG_FILE), "utf8")
        .trim()
        .split("\n")
        .map((line) => {
          const {
            timestamp: _timestamp,
            pid: _pid,
            version: _version,
            ...event
          } = JSON.parse(line);
          return event;
        }),
    status: SubscriptionRef.get(desktopState.mainWindow).pipe(Effect.map(Option.getOrThrow)),
  };
});

const scenario = (
  name: string,
  test: (s: Effect.Success<typeof makeScenario>) => Effect.Effect<void>,
) =>
  it.effect(name, () =>
    makeScenario.pipe(Effect.flatMap(test), Effect.scoped, Effect.provide(DesktopState.layer)),
  );

describe("main window recovery", () => {
  scenario("reloads a crashed page after a short delay and reports it connected again", (s) =>
    Effect.gen(function* () {
      yield* s.connect;
      yield* s.crash("oom", 9);
      assert.deepEqual(s.reloads, []);
      assert.include(yield* s.status, { state: "reloading", reason: "out-of-memory" });

      yield* TestClock.adjust(1_000);
      assert.deepEqual(s.reloads, ["reload"]);
      yield* s.connect;
      assert.include(yield* s.status, { state: "connected" });
      yield* TestClock.adjust(5 * MINUTE);

      assert.deepEqual(s.reloads, ["reload"]);
      assert.deepEqual(s.overlays, []);
      assert.deepEqual(s.log(), [
        { event: "main-window-reload", attempt: 1, reason: "out-of-memory", endedProcess: false },
        { event: "main-window-reload-result", attempt: 1, result: "connected" },
      ]);
    }),
  );

  scenario("ignores a clean exit", (s) =>
    Effect.gen(function* () {
      yield* s.connect;
      yield* s.crash("clean-exit", 0);
      yield* TestClock.adjust(5 * MINUTE);
      assert.deepEqual(s.reloads, []);
    }),
  );

  scenario(
    "shows the overlay after three crashes, and closes it if a page connects after all",
    (s) =>
      Effect.gen(function* () {
        yield* s.connect;
        yield* s.crash();
        for (const delayMs of [1_000, 5_000, 15_000]) {
          assert.isFalse(s.isOverlayOpen());
          yield* TestClock.adjust(delayMs - 1);
          const before = s.reloads.length;
          yield* TestClock.adjust(1);
          assert.equal(s.reloads.length, before + 1);
          yield* s.crash();
        }
        assert.deepEqual(s.overlays, ["reload-failed"]);
        assert.include(yield* s.status, { state: "failed", reason: "crashed" });
        yield* TestClock.adjust(30 * MINUTE);
        assert.equal(s.reloads.length, 3);
        assert.deepEqual(s.log().at(-1), {
          event: "main-window-reload-stopped",
          attempts: 3,
          overlayShown: true,
        });

        yield* s.connect;
        assert.isFalse(s.isOverlayOpen());
      }),
  );

  scenario("gives the attempts back only after five minutes connected", (s) =>
    Effect.gen(function* () {
      const crashAndRecover = (delayMs: number, connectedMs: number) =>
        Effect.gen(function* () {
          const before = s.reloads.length;
          yield* s.crash();
          yield* TestClock.adjust(delayMs);
          assert.equal(s.reloads.length, before + 1);
          yield* s.connect;
          yield* TestClock.adjust(connectedMs);
        });
      yield* s.connect;
      yield* crashAndRecover(1_000, 5 * MINUTE - 1);
      yield* crashAndRecover(5_000, 5 * MINUTE);
      // Healthy for long enough, so this is a first attempt again.
      yield* crashAndRecover(1_000, 0);
      assert.deepEqual(s.overlays, []);
    }),
  );

  scenario("waits for the server, then reloads a page whose load failed while it was down", (s) =>
    Effect.gen(function* () {
      yield* s.connect;
      yield* s.recovery.serverNotReady;
      yield* s.recovery.loadFailed(-102);
      yield* TestClock.adjust(10 * MINUTE);
      assert.deepEqual(s.reloads, []);

      yield* s.recovery.serverReady;
      yield* TestClock.adjust(1_000);
      assert.deepEqual(s.reloads, ["reload"]);
      assert.deepInclude(s.log(), { event: "main-window-load-failed", errorCode: -102 });
    }),
  );

  scenario("reloads a page that stays silent for 30 seconds after a server restart", (s) =>
    Effect.gen(function* () {
      yield* s.connect;
      yield* s.recovery.serverNotReady;
      yield* s.report("waiting");
      yield* s.recovery.serverReady;
      yield* TestClock.adjust(30_000);
      assert.deepEqual(s.reloads, []);
      yield* TestClock.adjust(1_000);
      assert.deepEqual(s.reloads, ["reload"]);
    }),
  );

  scenario("leaves a page alone that reconnects before or after the server is ready", (s) =>
    Effect.gen(function* () {
      yield* s.connect;
      yield* s.recovery.serverNotReady;
      yield* s.report("connected");
      yield* s.recovery.serverReady;
      yield* TestClock.adjust(MINUTE);

      yield* s.recovery.serverNotReady;
      yield* s.report("waiting");
      yield* s.recovery.serverReady;
      yield* TestClock.adjust(29_999);
      yield* s.report("connected");
      yield* TestClock.adjust(MINUTE);
      assert.deepEqual(s.reloads, []);
    }),
  );

  scenario(
    "ends a stuck page's process before the second try, and reloads once it has ended",
    (s) =>
      Effect.gen(function* () {
        yield* s.connect;
        yield* s.crash();
        yield* TestClock.adjust(1_000);
        yield* s.load;
        yield* TestClock.adjust(30_000 + 5_000);
        assert.deepEqual(s.reloads, ["reload", "end-process"]);

        yield* s.crash("killed", 2);
        yield* Effect.yieldNow;
        yield* TestClock.adjust(1);
        assert.deepEqual(s.reloads, ["reload", "end-process", "reload"]);
        yield* s.connect;
        yield* TestClock.adjust(MINUTE);
        assert.equal(s.reloads.length, 3);
        assert.deepEqual(s.overlays, []);
      }),
  );

  scenario("reloads at once when a person opens a window whose attempts are used up", (s) =>
    Effect.gen(function* () {
      yield* s.connect;
      s.page.visible = false;
      yield* s.crash();
      for (const delayMs of [1_000, 5_000, 15_000]) {
        yield* TestClock.adjust(delayMs);
        yield* s.crash();
      }
      // Nobody is looking at a hidden window, so nothing pops up.
      assert.deepEqual(s.overlays, []);
      yield* s.recovery.activated;
      assert.equal(s.reloads.length, 4);
    }),
  );

  scenario("says the server is down when a person opens a dead window without one", (s) =>
    Effect.gen(function* () {
      yield* s.recovery.serverNotReady;
      yield* s.crash();
      yield* s.recovery.activated;
      assert.deepEqual(s.overlays, ["server-down"]);
      assert.deepEqual(s.reloads, []);
    }),
  );

  scenario("tries once more when the server restarts after every attempt was used", (s) =>
    Effect.gen(function* () {
      yield* s.crash();
      for (const delayMs of [1_000, 5_000, 15_000]) {
        yield* TestClock.adjust(delayMs);
        yield* s.crash();
      }
      yield* s.recovery.serverNotReady;
      yield* s.recovery.serverReady;
      yield* TestClock.adjust(15_000);
      assert.equal(s.reloads.length, 4);
      yield* s.crash();
      yield* TestClock.adjust(10 * MINUTE);
      assert.equal(s.reloads.length, 4);
    }),
  );

  scenario("never reloads while quitting, updating or after the window closed", (s) =>
    Effect.gen(function* () {
      yield* s.connect;
      yield* s.crash();
      yield* Ref.set(s.desktopState.quitting, true);
      yield* TestClock.adjust(MINUTE);
      yield* s.crash();
      yield* s.recovery.serverNotReady;
      yield* s.recovery.serverReady;
      yield* TestClock.adjust(MINUTE);
      assert.deepEqual(s.reloads, []);

      yield* Ref.set(s.desktopState.quitting, false);
      yield* s.crash();
      s.page.destroyed = true;
      s.window.emit("closed");
      yield* s.recovery.serverReady;
      yield* TestClock.adjust(MINUTE);
      assert.deepEqual(s.reloads, []);
      assert.isTrue(Option.isNone(yield* SubscriptionRef.get(s.desktopState.mainWindow)));
    }),
  );

  scenario("takes connection reports only from the main window's own page", (s) =>
    Effect.gen(function* () {
      yield* s.recovery.connectionReported("connected", 99);
      assert.include(yield* s.status, { state: "disconnected" });
    }),
  );
});
