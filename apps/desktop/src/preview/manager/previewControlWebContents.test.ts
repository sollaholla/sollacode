import { it as effectIt } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as SynchronizedRef from "effect/SynchronizedRef";
import * as Tracer from "effect/Tracer";
import { describe, expect, vi } from "vite-plus/test";

import { PreviewWebContentsNotFoundError } from "../PreviewErrors.ts";
import type { PreviewTabState } from "../previewManagerHelpers.ts";
import { makePreviewControlWebContentsLookup } from "./previewControlWebContents.ts";
import type { ManagedListeners, PreviewMutableState } from "./previewHelpers.ts";

const { fromId } = vi.hoisted(() => ({ fromId: vi.fn() }));

vi.mock("electron", () => ({ BrowserWindow: vi.fn(), webContents: { fromId } }));

const TAB_ID = "tab_1";
const WEB_CONTENTS_ID = 42;

const makeLookup = Effect.gen(function* () {
  const wc = { id: WEB_CONTENTS_ID, isDestroyed: () => false } as Electron.WebContents;
  fromId.mockReturnValue(wc);
  const managed: ManagedListeners = {
    scope: yield* Scope.make(),
    unavailable: yield* Deferred.make<void>(),
  };
  const tab = { tabId: TAB_ID, webContentsId: WEB_CONTENTS_ID } as PreviewTabState;
  const lookup = makePreviewControlWebContentsLookup({
    mutable: {} as PreviewMutableState,
    tabsRef: yield* SynchronizedRef.make<ReadonlyMap<string, PreviewTabState>>(
      new Map([[TAB_ID, tab]]),
    ),
    attachedRef: yield* Ref.make<ReadonlyMap<number, ManagedListeners>>(
      new Map([[WEB_CONTENTS_ID, managed]]),
    ),
    closingTabIdsRef: yield* Ref.make<ReadonlySet<string>>(new Set()),
    popupWindowsByTab: new Map(),
    popupTabByWebContentsId: new Map(),
    pendingBlankPopupIds: new Set(),
  });
  return { lookup, wc };
});

const recordSpans = () => {
  const ended: Array<{ readonly name: string; readonly exit: string }> = [];
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      const end = span.end.bind(span);
      span.end = (endTime, exit) => {
        end(endTime, exit);
        ended.push({
          name: span.name,
          exit: Exit.isSuccess(exit)
            ? "Success"
            : Exit.hasInterrupts(exit)
              ? "Interrupted"
              : "Failure",
        });
      };
      return span;
    },
  });
  return { ended, tracer };
};

describe("whileWebContentsAvailable", () => {
  effectIt.effect("leaves no interrupted span behind a successful action", () =>
    Effect.gen(function* () {
      const { lookup, wc } = yield* makeLookup;
      const { ended, tracer } = recordSpans();
      // Must suspend once: an action that finishes synchronously wins before the waiting side starts.
      const action = Effect.yieldNow.pipe(Effect.as("done"), Effect.withSpan("action"));

      const result = yield* lookup
        .whileWebContentsAvailable(TAB_ID, wc, action)
        .pipe(Effect.withTracer(tracer));

      expect(result).toBe("done");
      expect(ended).toContainEqual({ name: "action", exit: "Success" });
      expect(ended.filter((span) => span.exit === "Interrupted")).toEqual([]);
    }),
  );

  effectIt.effect("fails a running action when its page goes away", () =>
    Effect.gen(function* () {
      const { lookup, wc } = yield* makeLookup;
      const { ended, tracer } = recordSpans();
      const started = yield* Deferred.make<void>();
      const action = Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never));

      const running = yield* lookup
        .whileWebContentsAvailable(TAB_ID, wc, action)
        .pipe(
          Effect.withSpan("caller"),
          Effect.withTracer(tracer),
          Effect.flip,
          Effect.forkChild({ startImmediately: true }),
        );
      yield* Deferred.await(started);
      yield* lookup.markWebContentsUnavailable(WEB_CONTENTS_ID);

      expect(yield* Fiber.join(running)).toEqual(
        new PreviewWebContentsNotFoundError({ tabId: TAB_ID, webContentsId: WEB_CONTENTS_ID }),
      );
      expect(ended).toContainEqual({ name: "caller", exit: "Failure" });
    }),
  );
});
