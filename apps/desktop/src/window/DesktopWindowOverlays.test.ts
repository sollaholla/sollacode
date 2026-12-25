import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

import type * as Electron from "electron";
import { vi } from "vite-plus/test";

vi.mock("electron", () => ({}));

import {
  makeDesktopWindowOverlays,
  type DesktopWindowOverlaysDeps,
} from "./DesktopWindowOverlays.ts";

const makeOverlay = Effect.gen(function* () {
  const pages: Array<{ readonly html: string; readonly end: (error?: Error) => void }> = [];
  const overlay = {
    id: 2,
    isDestroyed: () => false,
    on: vi.fn(),
    once: vi.fn(),
    show: vi.fn(),
    focus: vi.fn(),
    webContents: { on: vi.fn(), setWindowOpenHandler: vi.fn() },
    loadURL: (url: string) =>
      new Promise<void>((resolve, reject) => {
        // Like Electron, which ends a load that a newer one replaces.
        pages.at(-1)?.end(new Error("ERR_ABORTED"));
        pages.push({
          html: decodeURIComponent(url),
          end: (error) => (error === undefined ? resolve() : reject(error)),
        });
      }),
  };
  const create = vi.fn(() => Effect.succeed(overlay));
  const overlays = makeDesktopWindowOverlays({
    environment: { displayName: "Solla Code", platform: "linux" },
    electronTheme: { shouldUseDarkColors: Effect.succeed(true) },
    electronWindow: { create, markAuxiliary: () => Effect.void },
    splashWindowRef: yield* Ref.make(Option.none()),
    recoveryWindowRef: yield* Ref.make(Option.none()),
    runPromise: () => Promise.resolve(),
    logWindowInfo: () => Effect.void,
    logWindowWarning: () => Effect.void,
  } as unknown as DesktopWindowOverlaysDeps);
  const show = (reason: "server-down" | "reload-failed") =>
    overlays.showRecoveryOverlay({} as Electron.BrowserWindow, reason);
  return { pages, create, show };
});

describe("recovery message", () => {
  it.effect("changes its text when the reason changes while it is open", () =>
    Effect.gen(function* () {
      const { pages, create, show } = yield* makeOverlay;
      const first = yield* Effect.forkChild(show("server-down"), { startImmediately: true });
      const second = yield* Effect.forkChild(show("reload-failed"), { startImmediately: true });
      assert.equal(pages.length, 2);
      pages[1]?.end();

      // Neither fails, so the plain system dialog isn't opened as well.
      yield* Fiber.join(first);
      yield* Fiber.join(second);
      assert.include(pages[0]?.html, "The server isn&#39;t running");
      assert.include(pages[1]?.html, "The window couldn&#39;t reload");
      assert.equal(create.mock.calls.length, 1);

      yield* show("reload-failed");
      assert.equal(pages.length, 2, "the same reason isn't loaded again");
    }),
  );
});
