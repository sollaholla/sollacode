import type {
  DesktopPreviewPointerEvent,
  PreviewAutomationClickInput,
  PreviewAutomationContextMenuInput,
  PreviewAutomationContextMenuResult,
  PreviewAutomationDragInput,
  PreviewAutomationScrollInput,
} from "@t3tools/contracts";
import { webContents } from "electron";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

import { REMOTE_CONTEXT_MENU_WAIT_MS, remoteContextMenuTarget } from "../../contextMenu.ts";
import { type FramePoint, toFramePoint } from "../../frameInputRouting.ts";
import {
  PreviewAutomationCoordinatesOutsideViewportError,
  PreviewAutomationInvalidSelectorError,
  PreviewAutomationTargetNotEditableError,
  PreviewAutomationTargetNotFoundError,
} from "../../PreviewErrors.ts";
import {
  AGENT_CURSOR_CLICK_LEAD_MS,
  AGENT_CURSOR_MOVE_MS,
  AGENT_DRAG_DEFAULT_STEPS,
  AGENT_DRAG_STEP_MS,
  DRAG_BUTTON_CODE,
  DRAG_BUTTON_MASK,
  interpolateDragMoves,
  type AutomationInputOptions,
} from "../../previewManagerHelpers.ts";

import type { BrowserControlSession, SendCommand } from "../previewHelpers.ts";
import type { PreviewControlContext } from "../previewControlContext.ts";
import type { AutomationInputTurn, PreviewAutomationAgentInput } from "./inputTurn.ts";

export function makePointerAutomationActions(
  ctx: PreviewControlContext,
  agentInput: PreviewAutomationAgentInput,
  withAutomationInputTurn: AutomationInputTurn,
) {
  const {
    runFork,
    pointerEventListenersRef,
    remoteContextMenuWaiters,
    pointerSequenceRef,
    attempt,
    currentIso,
    encodeJson,
    nextCounter,
    deliverEvent,
    requireWebContents,
    prepareAutomationInput,
    mouseInputTargetAt,
    withControlSession,
    evaluateWithDebugger,
    automationLocator,
    automationSelectorDiagnostics,
    ensurePlaywrightInjected,
  } = ctx;
  const { expectAgentInput } = agentInput;

  const resolveClickPoint = Effect.fn("PreviewManager.resolveClickPoint")(function* (
    tabId: string,
    send: SendCommand,
    input: PreviewAutomationClickInput,
  ) {
    if (!("selector" in input) && !("locator" in input)) {
      return { x: input.x!, y: input.y! };
    }
    const locator = automationLocator(input)!;
    const executionContextId = yield* ensurePlaywrightInjected(tabId, send);
    const locatorJson = yield* encodeJson(
      { operation: "automationClick.encodeLocator", tabId },
      locator,
    );
    const point = yield* evaluateWithDebugger<
      | { x: number; y: number }
      | { invalidSelector: true; message: string }
      | { notFound: true }
      | { nativeMenu: true }
    >(
      tabId,
      send,
      `(() => {
          try {
            const injected = globalThis.__t3PlaywrightInjected;
            const parsed = injected.parseSelector(${locatorJson});
            const element = injected.querySelector(parsed, document, true);
            if (!element) return { notFound: true };
            // selectOption does this in one step. An older page document can
            // still have the browser's own popup, which nothing here can dismiss.
            if (element instanceof HTMLSelectElement) return { nativeMenu: true };
            const visible = injected.elementState(element, "visible");
            const enabled = injected.elementState(element, "enabled");
            if (!visible.matches || !enabled.matches) return { notFound: true };
            element.scrollIntoView({ block: "center", inline: "center" });
            const rect = element.getBoundingClientRect();
            return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
          } catch (error) {
            return { invalidSelector: true, message: String(error) };
          }
        })()`,
      { returnByValue: true, contextId: executionContextId },
    );
    if ("invalidSelector" in point) {
      return yield* new PreviewAutomationInvalidSelectorError({
        operation: "click",
        tabId,
        ...automationSelectorDiagnostics(input),
        reasonLength: point.message.length,
        cause: point,
      });
    }
    if ("nativeMenu" in point) {
      return yield* new PreviewAutomationTargetNotEditableError({
        tabId,
        ...automationSelectorDiagnostics(input),
        nativeMenu: true,
      });
    }
    if ("notFound" in point) {
      return yield* new PreviewAutomationTargetNotFoundError({
        operation: "click",
        tabId,
        ...automationSelectorDiagnostics(input),
      });
    }
    return point;
  });

  const emitPointerEvent = Effect.fn("PreviewManager.emitPointerEvent")(function* (
    event: DesktopPreviewPointerEvent,
  ) {
    const listeners = yield* Ref.get(pointerEventListenersRef);
    yield* Effect.forEach(
      listeners,
      (listener) => deliverEvent("pointer-event", event.tabId, () => listener(event)),
      { discard: true },
    );
  });

  const animateAgentPointerPress = Effect.fn("PreviewManager.animateAgentPointerPress")(function* (
    tabId: string,
    point: FramePoint,
    viewport: { width: number; height: number },
  ) {
    const moveSequence = yield* nextCounter(pointerSequenceRef);
    const moveCreatedAt = yield* currentIso;
    yield* emitPointerEvent({
      tabId,
      phase: "move",
      ...point,
      viewportWidth: viewport.width,
      viewportHeight: viewport.height,
      sequence: moveSequence,
      createdAt: moveCreatedAt,
    });
    yield* Effect.sleep(AGENT_CURSOR_MOVE_MS);
    const clickSequence = yield* nextCounter(pointerSequenceRef);
    const clickCreatedAt = yield* currentIso;
    yield* emitPointerEvent({
      tabId,
      phase: "click",
      ...point,
      viewportWidth: viewport.width,
      viewportHeight: viewport.height,
      sequence: clickSequence,
      createdAt: clickCreatedAt,
    });
    yield* Effect.sleep(AGENT_CURSOR_CLICK_LEAD_MS);
  });

  const performAutomationClick = Effect.fn("PreviewManager.performAutomationClick")(function* (
    tabId: string,
    input: PreviewAutomationClickInput,
    send: SendCommand,
    sendCleanup: SendCommand,
    control: BrowserControlSession,
    remoteUserInput?: true,
  ) {
    yield* prepareAutomationInput(send, true);
    const point = yield* resolveClickPoint(tabId, send, input);
    const viewport = yield* evaluateWithDebugger<{ width: number; height: number }>(
      tabId,
      send,
      "({ width: window.innerWidth, height: window.innerHeight })",
      { returnByValue: true },
    );
    if (point.x < 0 || point.y < 0 || point.x > viewport.width || point.y > viewport.height) {
      return yield* new PreviewAutomationCoordinatesOutsideViewportError({
        tabId,
        x: point.x,
        y: point.y,
        viewportWidth: viewport.width,
        viewportHeight: viewport.height,
      });
    }
    if (!remoteUserInput) yield* animateAgentPointerPress(tabId, point, viewport);
    const target = yield* mouseInputTargetAt(control, send, point);
    const framePoint = toFramePoint(target.transform, point);
    // Register before the first dispatch: this leading mouseMoved used to be
    // emitted while no expectation and no window existed, so it was always
    // attributed to the human. An iframe's widget reports its own coordinates.
    yield* expectAgentInput(tabId, { kind: "pointer", ...point, button: 0 });
    if (target.sessionId !== undefined) {
      yield* expectAgentInput(tabId, { kind: "pointer", ...framePoint, button: 0 });
    }
    let mouseDown = false;
    const releaseMouse = Effect.gen(function* () {
      if (!mouseDown) return;
      mouseDown = false;
      yield* sendCleanup(
        "Input.dispatchMouseEvent",
        {
          type: "mouseReleased",
          ...framePoint,
          button: "left",
          clickCount: 1,
        },
        target.sessionId,
      ).pipe(Effect.ignore);
    });
    yield* Effect.gen(function* () {
      yield* send(
        "Input.dispatchMouseEvent",
        {
          type: "mouseMoved",
          ...framePoint,
          button: "none",
        },
        target.sessionId,
      );
      yield* send(
        "Input.dispatchMouseEvent",
        {
          type: "mousePressed",
          ...framePoint,
          button: "left",
          clickCount: 1,
        },
        target.sessionId,
      );
      mouseDown = true;
      yield* send(
        "Input.dispatchMouseEvent",
        {
          type: "mouseReleased",
          ...framePoint,
          button: "left",
          clickCount: 1,
        },
        target.sessionId,
      );
      mouseDown = false;
    }).pipe(Effect.ensuring(releaseMouse));
  });

  const automationClickUnlocked = Effect.fn("PreviewManager.automationClickUnlocked")(function* (
    tabId: string,
    input: PreviewAutomationClickInput,
    remoteUserInput?: true,
  ) {
    const wc = yield* requireWebContents(tabId);
    // A synthetic mouse press focuses the guest exactly like a real one, and
    // that focus outlives the click. Every agent click therefore moved the
    // user's caret out of the chat composer into the page, and their next
    // keystroke went to the site instead of their message. Put focus back
    // where they left it.
    const previouslyFocused = yield* attempt(
      { operation: "automationClick.getFocusedWebContents", tabId, webContentsId: wc.id },
      () => webContents.getFocusedWebContents(),
    ).pipe(Effect.catch(() => Effect.succeed(null)));
    yield* withControlSession(
      tabId,
      wc,
      "click",
      (send, sendCleanup, control) =>
        performAutomationClick(tabId, input, send, sendCleanup, control, remoteUserInput),
      remoteUserInput,
    );
    if (previouslyFocused && previouslyFocused.id !== wc.id && !previouslyFocused.isDestroyed()) {
      // Only if the click is what moved focus. If the user clicked into the
      // preview themselves meanwhile, leave their focus alone.
      const focusedNow = yield* attempt(
        {
          operation: "automationClick.getFocusedWebContentsAfterDispatch",
          tabId,
          webContentsId: wc.id,
        },
        () => webContents.getFocusedWebContents(),
      ).pipe(Effect.catch(() => Effect.succeed(null)));
      if (focusedNow === null || focusedNow.id === wc.id) {
        yield* attempt(
          {
            operation: "automationClick.restoreFocusedWebContents",
            tabId,
            webContentsId: previouslyFocused.id,
          },
          () => previouslyFocused.focus(),
        ).pipe(Effect.ignore);
      }
    }
  });

  const automationClick = Effect.fn("PreviewManager.automationClick")(function* (
    tabId: string,
    input: PreviewAutomationClickInput,
    options?: AutomationInputOptions,
  ) {
    yield* withAutomationInputTurn(
      "click",
      tabId,
      automationClickUnlocked(tabId, input, options?.remoteUserInput),
      options,
    );
  });

  /**
   * Dispatch a trusted click-and-drag: press at the first path point, drag
   * through interpolated moves with the button held, then release at the last.
   *
   * Mirrors {@link performAutomationClick}: it moves to the start (button
   * none), emits the same UI pointer events, honours expectAgentInput, and
   * dispatches real CDP mouse events so the guest sees `isTrusted` pointer
   * events with a correct target — the thing hand-rolled PointerEvents cannot
   * give a Phaser canvas. Every held move carries the `buttons` bitmask so the
   * page reads it as a drag rather than a hover.
   */
  const performAutomationDrag = Effect.fn("PreviewManager.performAutomationDrag")(function* (
    tabId: string,
    input: PreviewAutomationDragInput,
    send: SendCommand,
    sendCleanup: SendCommand,
    control: BrowserControlSession,
    remoteUserInput?: true,
  ) {
    yield* prepareAutomationInput(send, true);
    const vertices =
      input.path !== undefined && input.path.length >= 2
        ? input.path
        : input.from !== undefined && input.to !== undefined
          ? [input.from, input.to]
          : [];
    if (vertices.length < 2) {
      return yield* new PreviewAutomationCoordinatesOutsideViewportError({
        tabId,
        x: vertices[0]?.x ?? 0,
        y: vertices[0]?.y ?? 0,
        viewportWidth: 0,
        viewportHeight: 0,
      });
    }
    const viewport = yield* evaluateWithDebugger<{ width: number; height: number }>(
      tabId,
      send,
      "({ width: window.innerWidth, height: window.innerHeight })",
      { returnByValue: true },
    );
    for (const vertex of vertices) {
      if (vertex.x < 0 || vertex.y < 0 || vertex.x > viewport.width || vertex.y > viewport.height) {
        return yield* new PreviewAutomationCoordinatesOutsideViewportError({
          tabId,
          x: vertex.x,
          y: vertex.y,
          viewportWidth: viewport.width,
          viewportHeight: viewport.height,
        });
      }
    }
    const button = input.button ?? "left";
    const buttonMask = DRAG_BUTTON_MASK[button];
    const steps = input.steps ?? AGENT_DRAG_DEFAULT_STEPS;
    const start = vertices[0]!;
    const moves = interpolateDragMoves(vertices, steps);

    if (!remoteUserInput) yield* animateAgentPointerPress(tabId, start, viewport);
    // The whole drag goes where it starts, like a real pointer the pressed
    // frame has captured.
    const target = yield* mouseInputTargetAt(control, send, start);
    const inFrame = (point: FramePoint): FramePoint => toFramePoint(target.transform, point);
    let mouseDown = false;
    let last = start;
    const releaseMouse = Effect.gen(function* () {
      if (!mouseDown) return;
      mouseDown = false;
      yield* sendCleanup(
        "Input.dispatchMouseEvent",
        {
          type: "mouseReleased",
          ...inFrame(last),
          button,
          buttons: 0,
          clickCount: 1,
        },
        target.sessionId,
      ).pipe(Effect.ignore);
    });
    yield* Effect.gen(function* () {
      yield* send(
        "Input.dispatchMouseEvent",
        {
          type: "mouseMoved",
          ...inFrame(start),
          button: "none",
        },
        target.sessionId,
      );
      yield* expectAgentInput(tabId, {
        kind: "pointer",
        ...start,
        button: DRAG_BUTTON_CODE[button],
      });
      if (target.sessionId !== undefined) {
        yield* expectAgentInput(tabId, {
          kind: "pointer",
          ...inFrame(start),
          button: DRAG_BUTTON_CODE[button],
        });
      }
      yield* send(
        "Input.dispatchMouseEvent",
        {
          type: "mousePressed",
          ...inFrame(start),
          button,
          buttons: buttonMask,
          clickCount: 1,
        },
        target.sessionId,
      );
      mouseDown = true;
      for (const move of moves) {
        if (!remoteUserInput) {
          const dragSequence = yield* nextCounter(pointerSequenceRef);
          const dragCreatedAt = yield* currentIso;
          yield* emitPointerEvent({
            tabId,
            phase: "move",
            ...move,
            viewportWidth: viewport.width,
            viewportHeight: viewport.height,
            sequence: dragSequence,
            createdAt: dragCreatedAt,
          });
        }
        yield* send(
          "Input.dispatchMouseEvent",
          {
            type: "mouseMoved",
            ...inFrame(move),
            button,
            buttons: buttonMask,
          },
          target.sessionId,
        );
        last = move;
        if (!remoteUserInput) yield* Effect.sleep(AGENT_DRAG_STEP_MS);
      }
      if (input.holdMs !== undefined && input.holdMs > 0) {
        yield* Effect.sleep(input.holdMs);
      }
      yield* send(
        "Input.dispatchMouseEvent",
        {
          type: "mouseReleased",
          ...inFrame(last),
          button,
          buttons: 0,
          clickCount: 1,
        },
        target.sessionId,
      );
      mouseDown = false;
    }).pipe(Effect.ensuring(releaseMouse));
  });

  const automationDragUnlocked = Effect.fn("PreviewManager.automationDragUnlocked")(function* (
    tabId: string,
    input: PreviewAutomationDragInput,
    remoteUserInput?: true,
  ) {
    const wc = yield* requireWebContents(tabId);
    // A synthetic mouse press focuses the guest exactly like a real one, and
    // that focus outlives the drag. Put focus back where the user left it, the
    // same way automationClickUnlocked does.
    const previouslyFocused = yield* attempt(
      { operation: "automationDrag.getFocusedWebContents", tabId, webContentsId: wc.id },
      () => webContents.getFocusedWebContents(),
    ).pipe(Effect.catch(() => Effect.succeed(null)));
    // A right press makes the guest report a context menu, which would pop
    // natively on the desktop where neither an agent nor a remote viewer can
    // see or dismiss it. A remote right-click has already registered a waiter
    // that captures the menu; any other right drag swallows it. Windows reports
    // the menu after the release, so the swallow outlives the drag briefly.
    const swallowMenu =
      input.button === "right" && !remoteContextMenuWaiters.has(tabId)
        ? (): void => undefined
        : undefined;
    if (swallowMenu !== undefined) remoteContextMenuWaiters.set(tabId, swallowMenu);
    yield* withControlSession(
      tabId,
      wc,
      "drag",
      (send, sendCleanup, control) =>
        performAutomationDrag(tabId, input, send, sendCleanup, control, remoteUserInput),
      remoteUserInput,
    ).pipe(
      Effect.ensuring(
        swallowMenu === undefined
          ? Effect.void
          : Effect.sleep(REMOTE_CONTEXT_MENU_WAIT_MS).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  if (remoteContextMenuWaiters.get(tabId) === swallowMenu) {
                    remoteContextMenuWaiters.delete(tabId);
                  }
                }),
              ),
              Effect.forkDetach,
              Effect.asVoid,
            ),
      ),
    );
    if (previouslyFocused && previouslyFocused.id !== wc.id && !previouslyFocused.isDestroyed()) {
      // Only if the drag is what moved focus. If the user clicked into the
      // preview themselves meanwhile, leave their focus alone.
      const focusedNow = yield* attempt(
        {
          operation: "automationDrag.getFocusedWebContentsAfterDispatch",
          tabId,
          webContentsId: wc.id,
        },
        () => webContents.getFocusedWebContents(),
      ).pipe(Effect.catch(() => Effect.succeed(null)));
      if (focusedNow === null || focusedNow.id === wc.id) {
        yield* attempt(
          {
            operation: "automationDrag.restoreFocusedWebContents",
            tabId,
            webContentsId: previouslyFocused.id,
          },
          () => previouslyFocused.focus(),
        ).pipe(Effect.ignore);
      }
    }
  });

  const automationDrag = Effect.fn("PreviewManager.automationDrag")(function* (
    tabId: string,
    input: PreviewAutomationDragInput,
    options?: AutomationInputOptions,
  ) {
    yield* withAutomationInputTurn(
      "drag",
      tabId,
      automationDragUnlocked(tabId, input, options?.remoteUserInput),
      options,
    );
  });

  /**
   * Remote-viewer right-click: a trusted right-button press at the point,
   * with the guest's `context-menu` captured (see remoteContextMenuWaiters)
   * and returned as data for the viewer to draw. `menu` is null when the page
   * swallowed the event to show its own menu, which then appears in the frame.
   * With `command`, runs one of that menu's editing items instead.
   */
  const automationContextMenuUnlocked = Effect.fn("PreviewManager.automationContextMenuUnlocked")(
    function* (tabId: string, input: PreviewAutomationContextMenuInput, remoteUserInput?: true) {
      const wc = yield* requireWebContents(tabId);
      const command = input.command;
      if (command !== undefined) {
        yield* attempt(
          { operation: "automationContextMenu.command", tabId, webContentsId: wc.id },
          () => {
            switch (command) {
              case "undo":
                return wc.undo();
              case "redo":
                return wc.redo();
              case "delete":
                return wc.delete();
              case "selectAll":
                return wc.selectAll();
            }
          },
        );
        return { menu: null } satisfies PreviewAutomationContextMenuResult;
      }
      const point = { x: input.x ?? 0, y: input.y ?? 0 };
      const captured = yield* Deferred.make<Electron.ContextMenuParams>();
      const waiter = (params: Electron.ContextMenuParams): void => {
        runFork(Deferred.succeed(captured, params));
      };
      remoteContextMenuWaiters.set(tabId, waiter);
      const params = yield* Effect.gen(function* () {
        yield* automationDragUnlocked(
          tabId,
          { from: point, to: point, button: "right" },
          remoteUserInput,
        );
        return yield* Deferred.await(captured).pipe(
          Effect.timeoutOption(REMOTE_CONTEXT_MENU_WAIT_MS),
        );
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (remoteContextMenuWaiters.get(tabId) === waiter) {
              remoteContextMenuWaiters.delete(tabId);
            }
          }),
        ),
      );
      if (Option.isNone(params) || wc.isDestroyed()) {
        return { menu: null } satisfies PreviewAutomationContextMenuResult;
      }
      return {
        menu: remoteContextMenuTarget(params.value, {
          canGoBack: wc.navigationHistory.canGoBack(),
          canGoForward: wc.navigationHistory.canGoForward(),
        }),
      } satisfies PreviewAutomationContextMenuResult;
    },
  );

  const automationContextMenu = Effect.fn("PreviewManager.automationContextMenu")(function* (
    tabId: string,
    input: PreviewAutomationContextMenuInput,
    options?: AutomationInputOptions,
  ) {
    return yield* withAutomationInputTurn(
      "contextMenu",
      tabId,
      automationContextMenuUnlocked(tabId, input, options?.remoteUserInput),
      options,
    );
  });

  // Turns a real wheel at a point, so the panel under it scrolls the way it
  // would for a mouse: most web apps scroll an inner container, which
  // `window.scrollBy` never reaches. Wheels are never attributed to the human
  // (only presses and keys are), so no agent-input expectation is needed.
  const performAutomationWheel = Effect.fn("PreviewManager.performAutomationWheel")(function* (
    tabId: string,
    input: PreviewAutomationScrollInput & { readonly x: number; readonly y: number },
    send: SendCommand,
    control: BrowserControlSession,
  ) {
    yield* prepareAutomationInput(send, true);
    const viewport = yield* evaluateWithDebugger<{ width: number; height: number }>(
      tabId,
      send,
      "({ width: window.innerWidth, height: window.innerHeight })",
      { returnByValue: true },
    );
    if (input.x < 0 || input.y < 0 || input.x > viewport.width || input.y > viewport.height) {
      return yield* new PreviewAutomationCoordinatesOutsideViewportError({
        tabId,
        x: input.x,
        y: input.y,
        viewportWidth: viewport.width,
        viewportHeight: viewport.height,
      });
    }
    const target = yield* mouseInputTargetAt(control, send, input);
    yield* send(
      "Input.dispatchMouseEvent",
      {
        type: "mouseWheel",
        ...toFramePoint(target.transform, input),
        deltaX: input.deltaX ?? 0,
        deltaY: input.deltaY ?? 0,
      },
      target.sessionId,
    );
    // The compositor applies the scroll on its next frame; wait for it so the
    // capture that follows shows where the page landed. Capped, because a
    // hidden guest may not produce frames at all.
    yield* evaluateWithDebugger(
      tabId,
      send,
      "new Promise((resolve) => { const done = () => resolve(true); requestAnimationFrame(() => requestAnimationFrame(done)); setTimeout(done, 120); })",
      { returnByValue: true },
    ).pipe(Effect.ignore);
  });

  const performAutomationScroll = Effect.fn("PreviewManager.performAutomationScroll")(function* (
    tabId: string,
    input: PreviewAutomationScrollInput,
    send: SendCommand,
    control: BrowserControlSession,
  ) {
    if (input.x !== undefined && input.y !== undefined) {
      return yield* performAutomationWheel(
        tabId,
        { ...input, x: input.x, y: input.y },
        send,
        control,
      );
    }
    yield* send("Runtime.enable");
    const locator = automationLocator(input);
    const executionContextId = locator ? yield* ensurePlaywrightInjected(tabId, send) : undefined;
    const locatorJson = locator
      ? yield* encodeJson({ operation: "automationScroll.encodeLocator", tabId }, locator)
      : null;
    const result = yield* evaluateWithDebugger<
      { ok: true } | { invalidSelector: true; message: string } | { notFound: true }
    >(
      tabId,
      send,
      `(() => {
        try {
          const target = ${locatorJson ? `(() => { const injected = globalThis.__t3PlaywrightInjected; return injected.querySelector(injected.parseSelector(${locatorJson}), document, true); })()` : "window"};
          if (!target) return { notFound: true };
          target.scrollBy({ left: ${input.deltaX ?? 0}, top: ${input.deltaY ?? 0}, behavior: "instant" });
          return { ok: true };
        } catch (error) {
          return { invalidSelector: true, message: String(error) };
        }
      })()`,
      { returnByValue: true, contextId: executionContextId },
    );
    if ("invalidSelector" in result) {
      return yield* new PreviewAutomationInvalidSelectorError({
        operation: "scroll",
        tabId,
        ...automationSelectorDiagnostics(input),
        reasonLength: result.message.length,
        cause: result,
      });
    }
    if ("notFound" in result) {
      return yield* new PreviewAutomationTargetNotFoundError({
        operation: "scroll",
        tabId,
        ...automationSelectorDiagnostics(input),
      });
    }
  });

  const automationScroll = Effect.fn("PreviewManager.automationScroll")(function* (
    tabId: string,
    input: PreviewAutomationScrollInput,
  ) {
    const wc = yield* requireWebContents(tabId);
    yield* withControlSession(tabId, wc, "scroll", (send, _sendCleanup, control) =>
      performAutomationScroll(tabId, input, send, control),
    );
  });

  return {
    automationClick,
    automationDrag,
    automationContextMenu,
    automationScroll,
  };
}
