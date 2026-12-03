import {
  AuthSessionId,
  EnvironmentId,
  PreviewTabId,
  ThreadId,
  type PreviewAutomationStatus,
  type PreviewRemoteInputInput,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import type { PreviewAutomationInvokeInput } from "../mcp/PreviewAutomationBroker.ts";
import { READ_SELECTION_EXPRESSION, dispatchRemotePreviewInput } from "./RemotePreviewInput.ts";

const environmentId = EnvironmentId.make("environment-mobile-input");
const sessionId = AuthSessionId.make("session-mobile-input");
const threadId = ThreadId.make("thread-mobile-input");
const tabId = PreviewTabId.make("tab-mobile-input");

const status: PreviewAutomationStatus = {
  available: true,
  visible: true,
  tabId,
  url: "https://example.com/",
  title: "Example",
  loading: false,
  viewport: { width: 1280, height: 800 },
};

function run(
  action: PreviewRemoteInputInput["action"],
  options?: { readonly status?: PreviewAutomationStatus; readonly actionResult?: unknown },
) {
  const requests: PreviewAutomationInvokeInput[] = [];
  const effect = dispatchRemotePreviewInput({
    broker: {
      invoke: <A = unknown>(request: PreviewAutomationInvokeInput) => {
        requests.push(request);
        return Effect.succeed(
          (request.operation === "status"
            ? (options?.status ?? status)
            : (options?.actionResult ?? {})) as A,
        );
      },
    },
    environmentId,
    sessionId,
    request: { threadId, tabId, action },
    issuedAt: Date.parse("2026-08-31T00:00:00.000Z"),
  });
  return { effect, requests };
}

describe("dispatchRemotePreviewInput", () => {
  it.effect("sends only the chosen saved-login prompt to the exact browser tab", () =>
    Effect.gen(function* () {
      const { effect, requests } = run({ kind: "fillSavedLogin", promptId: "login-choice" });
      const result = yield* effect;
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({
        operation: "fillSavedLogin",
        tabId,
        scope: { threadId, providerInstanceId: "mobileBrowser" },
        input: { promptId: "login-choice" },
      });
      expect(result).toEqual({ deliveredAt: "2026-08-31T00:00:00.000Z" });
    }),
  );

  it.effect("turns a press-and-hold into a held drag in place", () =>
    Effect.gen(function* () {
      const { effect, requests } = run({
        kind: "drag",
        from: { x: 0.5, y: 0.5 },
        to: { x: 0.5, y: 0.5 },
        button: "right",
        holdMs: 900,
      });
      yield* effect;

      expect(requests[1]).toMatchObject({
        operation: "drag",
        input: { from: { x: 640, y: 400 }, to: { x: 640, y: 400 }, button: "right", holdMs: 900 },
      });
    }),
  );

  it.effect("returns the host's context menu target to the viewer", () =>
    Effect.gen(function* () {
      const menu = {
        pageUrl: "https://example.com/",
        linkUrl: "https://example.com/a",
        linkText: "A",
        srcUrl: "",
        mediaType: "none",
        isEditable: false,
        selectionText: "",
        canUndo: false,
        canRedo: false,
        canSelectAll: true,
        canGoBack: false,
        canGoForward: false,
      };
      const { effect, requests } = run(
        { kind: "contextMenu", position: { x: 0.25, y: 0.5 } },
        { actionResult: { menu } },
      );
      const result = yield* effect;

      expect(requests[1]).toMatchObject({ operation: "contextMenu", input: { x: 320, y: 400 } });
      expect(result).toEqual({ contextMenu: menu, deliveredAt: "2026-08-31T00:00:00.000Z" });
    }),
  );

  it.effect("runs an edit command without measuring the viewport", () =>
    Effect.gen(function* () {
      const { effect, requests } = run({ kind: "editCommand", command: "selectAll" });
      const result = yield* effect;

      expect(requests.map((request) => request.operation)).toEqual(["contextMenu"]);
      expect(requests[0]).toMatchObject({ input: { command: "selectAll" } });
      expect(result).toEqual({ deliveredAt: "2026-08-31T00:00:00.000Z" });
    }),
  );

  it.effect("converts click fractions to CSS pixels against the measured viewport", () =>
    Effect.gen(function* () {
      const { effect, requests } = run({ kind: "click", position: { x: 0.25, y: 0.5 } });
      const result = yield* effect;

      expect(requests.map((request) => request.operation)).toEqual(["status", "click"]);
      expect(requests[0]).toMatchObject({
        operation: "status",
        tabId,
        timeoutMs: 10_000,
        scope: {
          environmentId,
          threadId,
          providerInstanceId: "mobileBrowser",
        },
      });
      expect(requests[1]).toMatchObject({
        operation: "click",
        tabId,
        timeoutMs: 15_000,
        input: { x: 320, y: 400 },
      });
      expect(result).toEqual({ deliveredAt: "2026-08-31T00:00:00.000Z" });
    }),
  );

  it.effect("converts drag endpoints with the same mapping", () =>
    Effect.gen(function* () {
      const { effect, requests } = run({
        kind: "drag",
        from: { x: 0, y: 0.25 },
        to: { x: 1, y: 0.75 },
      });
      yield* effect;

      expect(requests[1]).toMatchObject({
        operation: "drag",
        input: { from: { x: 0, y: 200 }, to: { x: 1279.5, y: 600 } },
      });
    }),
  );

  it.effect("scales scroll deltas by the viewport, keeping their sign", () =>
    Effect.gen(function* () {
      const { effect, requests } = run({ kind: "scroll", deltaX: 0.5, deltaY: -0.25 });
      yield* effect;

      expect(requests[1]).toMatchObject({
        operation: "scroll",
        input: { deltaX: 640, deltaY: -200 },
      });
      expect(requests[1]?.input).not.toHaveProperty("x");
    }),
  );

  it.effect("scrolls at the finger so the panel under it moves, not just the page", () =>
    Effect.gen(function* () {
      const { effect, requests } = run({
        kind: "scroll",
        deltaX: 0,
        deltaY: 0.5,
        position: { x: 0.25, y: 1 },
      });
      yield* effect;

      expect(requests[1]).toMatchObject({
        operation: "scroll",
        input: { deltaX: 0, deltaY: 400, x: 320, y: 799.5 },
      });
    }),
  );

  it.effect("forwards typing to the focused element without a status round-trip", () =>
    Effect.gen(function* () {
      const { effect, requests } = run({ kind: "type", text: "hello from the phone" });
      yield* effect;

      expect(requests.map((request) => request.operation)).toEqual(["type"]);
      expect(requests[0]).toMatchObject({ input: { text: "hello from the phone" } });
    }),
  );

  it.effect("re-hit-tests the last remote tap while typing", () =>
    Effect.gen(function* () {
      const { effect, requests } = run({
        kind: "type",
        text: "stable text",
        position: { x: 0.25, y: 0.5 },
      });
      yield* effect;

      expect(requests.map((request) => request.operation)).toEqual(["status", "type"]);
      expect(requests[1]).toMatchObject({
        input: { text: "stable text", x: 320, y: 400 },
      });
    }),
  );

  it.effect("forwards key presses without a status round-trip", () =>
    Effect.gen(function* () {
      const { effect, requests } = run({ kind: "press", key: "Enter" });
      yield* effect;

      expect(requests.map((request) => request.operation)).toEqual(["press"]);
      expect(requests[0]).toMatchObject({ input: { key: "Enter" } });
    }),
  );

  it.effect("normalizes literal and legacy Space key presses for desktop hosts", () =>
    Effect.gen(function* () {
      for (const rawKey of [" ", "Spacebar", "Space"]) {
        const { effect, requests } = run({ kind: "press", key: rawKey });
        yield* effect;

        expect(requests.map((request) => request.operation)).toEqual(["press"]);
        expect(requests[0]).toMatchObject({ input: { key: "Space" } });
      }
    }),
  );

  it.effect("maps history actions onto fixed main-frame evaluate expressions", () =>
    Effect.gen(function* () {
      const back = run({ kind: "history", action: "back" });
      yield* back.effect;
      expect(back.requests.map((request) => request.operation)).toEqual(["evaluate"]);
      expect(back.requests[0]).toMatchObject({ input: { expression: "history.back()" } });

      const reload = run({ kind: "history", action: "reload" });
      yield* reload.effect;
      expect(reload.requests[0]).toMatchObject({ input: { expression: "location.reload()" } });
    }),
  );

  it.effect("reads the page's selection for the viewer's Copy, without measuring", () =>
    Effect.gen(function* () {
      const copied = run({ kind: "readSelection" }, { actionResult: "Selected words" });
      expect(yield* copied.effect).toEqual({
        selectionText: "Selected words",
        deliveredAt: "2026-08-31T00:00:00.000Z",
      });
      expect(copied.requests.map((request) => request.operation)).toEqual(["evaluate"]);
      expect(copied.requests[0]).toMatchObject({
        input: { expression: READ_SELECTION_EXPRESSION },
      });

      // Whatever the page returns, the viewer gets bounded text.
      const odd = run({ kind: "readSelection" }, { actionResult: { not: "text" } });
      expect((yield* odd.effect).selectionText).toBe("");
      const long = run({ kind: "readSelection" }, { actionResult: "x".repeat(30_000) });
      expect((yield* long.effect).selectionText).toHaveLength(20_000);
    }),
  );

  it.effect("navigates the environment owner's live tab without a status round-trip", () =>
    Effect.gen(function* () {
      const { effect, requests } = run({
        kind: "navigate",
        url: "https://example.com/account",
      });
      yield* effect;

      expect(requests.map((request) => request.operation)).toEqual(["navigate"]);
      expect(requests[0]).toMatchObject({
        tabId,
        input: { url: "https://example.com/account" },
      });
    }),
  );

  it.effect("refuses coordinate input when the host has no measured viewport", () =>
    Effect.gen(function* () {
      const { effect, requests } = run(
        { kind: "click", position: { x: 0.5, y: 0.5 } },
        { status: { ...status, viewport: undefined } },
      );
      const error = yield* Effect.flip(effect);

      expect(error._tag).toBe("PreviewAutomationViewportUnavailableError");
      expect(requests.map((request) => request.operation)).toEqual(["status"]);
    }),
  );
});

describe("READ_SELECTION_EXPRESSION", () => {
  class FakeField {
    readonly value: string;
    readonly selectionStart: number | null;
    readonly selectionEnd: number | null;
    readonly type: string;
    constructor(value: string, start: number | null, end: number | null, type = "text") {
      this.value = value;
      this.selectionStart = start;
      this.selectionEnd = end;
      this.type = type;
    }
  }
  class FakeTextArea extends FakeField {}
  class FakeInput extends FakeField {}
  const readSelection = (activeElement: unknown, pageSelection: string) =>
    new Function(
      "document",
      "window",
      "HTMLTextAreaElement",
      "HTMLInputElement",
      `return ${READ_SELECTION_EXPRESSION};`,
    )(
      { activeElement },
      { getSelection: () => ({ toString: () => pageSelection }) },
      FakeTextArea,
      FakeInput,
    ) as string;

  it("prefers the focused field's selection over the page's", () => {
    expect(readSelection(new FakeTextArea("hello world", 6, 11), "page text")).toBe("world");
    expect(readSelection(new FakeInput("abc", 1, 1), "page text")).toBe("page text");
    expect(readSelection(null, "page text")).toBe("page text");
  });

  it("follows focus into shadow roots", () => {
    const inner = new FakeInput("deep value", 0, 4);
    expect(readSelection({ shadowRoot: { activeElement: inner } }, "")).toBe("deep");
  });

  it("never copies out of a password field", () => {
    expect(readSelection(new FakeInput("hunter2", 0, 7, "password"), "page text")).toBe("");
  });

  it("cuts long text short in the page", () => {
    expect(readSelection(null, "y".repeat(25_000))).toHaveLength(20_000);
  });
});
