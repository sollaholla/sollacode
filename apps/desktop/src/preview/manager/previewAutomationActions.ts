import type {
  DesktopPreviewPointerEvent,
  PreviewAutomationClickInput,
  PreviewAutomationContextMenuInput,
  PreviewAutomationContextMenuResult,
  PreviewAutomationDragInput,
  PreviewAutomationEvaluateInput,
  PreviewAutomationPressInput,
  PreviewAutomationScrollInput,
  PreviewAutomationTypeInput,
  PreviewAutomationSelectOptionInput,
  PreviewAutomationSelectOptionResult,
  PreviewAutomationUploadInput,
  PreviewAutomationUploadResult,
  PreviewAutomationWaitForInput,
} from "@t3tools/contracts";
import { PreviewCredentialKind, PREVIEW_EVALUATE_SAVE_MAX_BYTES } from "@t3tools/contracts";
import { REMOTE_CONTEXT_MENU_WAIT_MS, remoteContextMenuTarget } from "../contextMenu.ts";
import { clipboard, nativeImage, shell, webContents } from "electron";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as SynchronizedRef from "effect/SynchronizedRef";

import { validateDesktopAutomationUploadPath } from "../uploadPathPolicy.ts";
import { type FramePoint, toFramePoint } from "../frameInputRouting.ts";
import {
  makePreviewAutomationKeySequence,
  makePreviewDirectKeyEvents,
} from "../PreviewKeyboard.ts";

import {
  previewAutomationEvaluationDetail,
  PreviewTabNotFoundError,
  PreviewOperationError,
  PreviewArtifactImageLoadError,
  PreviewAutomationEvaluationError,
  PreviewAutomationTargetNotFoundError,
  PreviewAutomationTargetNotEditableError,
  PreviewCredentialTargetRejectedError,
  PreviewAutomationTargetInCrossOriginFrameError,
  PreviewAutomationCoordinatesOutsideViewportError,
  PreviewAutomationInvalidSelectorError,
  PreviewAutomationResultTooLargeError,
  PreviewAutomationTimeoutError,
  PreviewAutomationDeferredToUserInputError,
  PreviewAutomationControlInterruptedError,
} from "../PreviewErrors.ts";
import { PREVIEW_EDIT_TARGET_JS, PREVIEW_INSERT_TEXT_JS } from "../PreviewInjectedScripts.ts";
import { resolveUserInputDeferral } from "../userInputDeferral.ts";
import {
  AGENT_CURSOR_CLICK_LEAD_MS,
  AGENT_CURSOR_MOVE_MS,
  AGENT_DRAG_DEFAULT_STEPS,
  AGENT_DRAG_STEP_MS,
  APP_FOCUS_MARKER_ATTRIBUTE,
  CODE_CREDENTIAL_INPUT_TYPES,
  DRAG_BUTTON_CODE,
  DRAG_BUTTON_MASK,
  HELD_FILE_CHOOSER_TTL_MS,
  MAX_EVALUATION_BYTES,
  USER_INPUT_DEFERRAL_POLL_MS,
  USERNAME_CREDENTIAL_INPUT_TYPES,
  interpolateDragMoves,
  redactFilledSecrets,
  splitFrameLocator,
  type AutomationInputOptions,
  type EditTargetRule,
} from "../previewManagerHelpers.ts";

import {
  type CdpEvaluationResult,
  type PreviewInputSignal,
  type BrowserControlSession,
  type SendCommand,
} from "./previewHelpers.ts";
import type { PreviewControlContext } from "./previewControlContext.ts";

export function makePreviewAutomationActionOperations(
  ctx: PreviewControlContext,
  agentInput: {
    readonly expectAgentInput: (tabId: string, signal: PreviewInputSignal) => Effect.Effect<void>;
    readonly registerSynchronousAgentKey: (tabId: string, signal: PreviewInputSignal) => void;
    readonly unregisterSynchronousAgentKey: (tabId: string, signal: PreviewInputSignal) => void;
    readonly directAgentKeyTabs: Set<string>;
  },
) {
  const {
    fileSystem,
    environment,
    browserSession,
    hostPlatform,
    path,
    runFork,
    mainWindowRef,
    tabsRef,
    pointerEventListenersRef,
    pendingFileChoosers,
    remoteContextMenuWaiters,
    controlEpochRef,
    filledSecretsByTab,
    pointerSequenceRef,
    automationInputMutex,
    remotePreviewInputMutex,
    attempt,
    attemptPromise,
    currentIso,
    currentMillis,
    encodeJson,
    nextCounter,
    replaceMap,
    deliverEvent,
    update,
    WAIT_FOR_DOWNLOAD_POLL_MS,
    recheckSignInPage,
    requireWebContents,
    resolveArtifactPath,
    prepareAutomationInput,
    mouseInputTargetAt,
    focusedFrameSession,
    withControlSession,
    evaluateWithDebugger,
    automationLocator,
    automationSelectorDiagnostics,
    ensurePlaywrightInjected,
    mutable,
    tabControllers,
  } = ctx;
  const {
    expectAgentInput,
    registerSynchronousAgentKey,
    unregisterSynchronousAgentKey,
    directAgentKeyTabs,
  } = agentInput;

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
  /**
   * When the person last took each tab over, per the server (the renderer
   * relays it through `setTabController`). An agent action admitted before
   * that moment may still be queued behind the input turn or held by the
   * typing deferral; it must not land on a page the person now holds.
   */
  const personTakeoverAtByTab = new Map<string, number>();
  const setTabController = Effect.fn("PreviewManager.setTabController")(function* (
    tabId: string,
    controller: "agent" | "user" | null,
  ) {
    const previous = tabControllers.get(tabId);
    if (controller === null) tabControllers.delete(tabId);
    else tabControllers.set(tabId, controller);
    if (controller === "user" && previous !== "user") {
      personTakeoverAtByTab.set(tabId, yield* currentMillis);
      // Interrupts a command already running, at its next CDP step.
      yield* Ref.update(controlEpochRef, (epochs) =>
        replaceMap(epochs, (copy) => {
          copy.set(tabId, (epochs.get(tabId) ?? 0) + 1);
        }),
      );
    }
    if (controller !== "agent" && controller !== previous) {
      const tab = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
      const wc = tab?.webContentsId != null ? webContents.fromId(tab.webContentsId) : undefined;
      if (wc) recheckSignInPage(wc);
    }
    if (
      controller === "agent" &&
      mutable.userFocusIntent.kind === "guest" &&
      mutable.userFocusIntent.tabId === tabId
    ) {
      // The page is covered while an agent drives it; keys the person types
      // go back to the app instead of into the page (see
      // shouldReclaimGuestKeyForApp).
      mutable.userFocusIntent = { kind: "app" };
    }
    if (controller === null) personTakeoverAtByTab.delete(tabId);
  });

  /** Drop the "waiting for you" badge once the wait ends, however it ended. */
  const clearWaitingForUser = Effect.fn("PreviewManager.clearWaitingForUser")(function* (
    tabId: string,
    deferred: boolean,
  ) {
    if (!deferred) return;
    const tabs = yield* SynchronizedRef.get(tabsRef);
    if (tabs.get(tabId)?.controller === "waiting-for-user") {
      yield* update(tabId, { controller: "none" });
    }
  });

  const rememberAppFocusTarget = Effect.fn("PreviewManager.rememberAppFocusTarget")(function* (
    tabId: string,
  ) {
    if (mutable.userFocusIntent.kind !== "app") return;
    const mainWindow = yield* Ref.get(mainWindowRef);
    if (Option.isNone(mainWindow) || mainWindow.value.isDestroyed()) return;
    const target = mainWindow.value.webContents;
    yield* attemptPromise(
      { operation: "rememberAppFocusTarget", tabId, webContentsId: target.id },
      () =>
        target.executeJavaScript(`(() => {
          // The renderer marks the user's own last-clicked editor; that choice
          // always wins over this per-turn fallback snapshot.
          const existing = document.querySelector('[${APP_FOCUS_MARKER_ATTRIBUTE}]');
          if (existing instanceof HTMLElement && existing.isConnected) return true;
          const active = document.activeElement;
          const activeEditable = active instanceof HTMLElement && (
            active.matches('input:not([type="button"]):not([type="submit"]), textarea') ||
            active.isContentEditable
          );
          const composer = document.querySelector('[data-testid="composer-editor"][contenteditable="true"]');
          const candidate = activeEditable
            ? active
            : composer instanceof HTMLElement
              ? composer
              : null;
          if (!candidate) return false;
          document.querySelectorAll('[${APP_FOCUS_MARKER_ATTRIBUTE}]').forEach((element) => {
            if (element !== candidate) element.removeAttribute('${APP_FOCUS_MARKER_ATTRIBUTE}');
          });
          candidate.setAttribute('${APP_FOCUS_MARKER_ATTRIBUTE}', 'true');
          return true;
        })()`),
    ).pipe(Effect.ignore);
  });

  /**
   * Hold automation off the keyboard while the user is actively using it.
   *
   * The action waits its turn rather than failing: taking the caret out from
   * under someone mid-sentence cannot be undone, whereas waiting costs a
   * moment. Their typing inside a guest counts too, which is what makes this
   * hold after an agent click has moved their focus into a page.
   */
  const deferToUserInput = Effect.fn("PreviewManager.deferToUserInput")(function* (
    operation: string,
    tabId: string,
    expiresAt?: number,
  ) {
    const startedAt = yield* currentMillis;
    const armCountAtStart = mutable.userInputHold.armCount;
    let deferred = false;
    while (true) {
      const now = yield* currentMillis;
      if (
        resolveUserInputDeferral({
          lastUserInputAtMs: mutable.userInputHold.lastArmAtMs,
          nowMs: now,
          pushToTalkActive: mutable.pushToTalkInputActive,
        }) === "proceed"
      ) {
        break;
      }
      // Say so before the caller's deadline cuts the wait off: an interrupted
      // wait reports as a generic expiry, and the model cannot tell "the user
      // was typing" from "the page hung". Failing here, one poll ahead of the
      // deadline, keeps the reason.
      if (deferred && expiresAt !== undefined && now + USER_INPUT_DEFERRAL_POLL_MS >= expiresAt) {
        return yield* new PreviewAutomationDeferredToUserInputError({
          operation,
          tabId,
          waitedMs: now - startedAt,
          source: mutable.userInputHold.lastSource,
          renewals: mutable.userInputHold.armCount - armCountAtStart,
          lastInputAgoMs: now - mutable.userInputHold.lastArmAtMs,
          pushToTalkActive: mutable.pushToTalkInputActive,
        });
      }
      if (!deferred) {
        // Say why nothing is happening: waiting silently looks identical to the
        // agent being stuck.
        yield* Effect.logInfo("Preview automation waiting for user input.", {
          operation,
          tabId,
          source: mutable.userInputHold.lastSource,
          lastInputAgoMs: now - mutable.userInputHold.lastArmAtMs,
          pushToTalkActive: mutable.pushToTalkInputActive,
        });
        const tabs = yield* SynchronizedRef.get(tabsRef);
        if (tabs.has(tabId)) yield* update(tabId, { controller: "waiting-for-user" });
      }
      deferred = true;
      yield* Effect.sleep(USER_INPUT_DEFERRAL_POLL_MS);
    }
    if (deferred) {
      const settledAt = yield* currentMillis;
      yield* Effect.logInfo("Preview automation deferred to user input.", {
        operation,
        tabId,
        waitedMs: settledAt - startedAt,
        source: mutable.userInputHold.lastSource,
        renewals: mutable.userInputHold.armCount - armCountAtStart,
      });
    }
  });

  /**
   * Serialises everything that takes the caret so queued actions run one at a
   * time in arrival order, and the wait for the user happens inside that turn.
   * Without this, two agents racing the same window fight over focus.
   */
  const withAutomationInputTurn = <A, E, R>(
    operation: string,
    tabId: string,
    action: Effect.Effect<A, E, R>,
    options?: AutomationInputOptions,
  ) =>
    // The agent can hold its queue while waiting on a person. Remote viewer
    // input uses its own queue and still serializes with other commands in the tab.
    options?.remoteUserInput
      ? remotePreviewInputMutex.withPermits(1)(action)
      : Effect.flatMap(currentMillis, (admittedAt) =>
          automationInputMutex.withPermits(1)(
            Effect.gen(function* () {
              yield* deferToUserInput(operation, tabId, options?.expiresAt);
              yield* rememberAppFocusTarget(tabId);
              // The renderer round trip may overlap the first physical keystroke.
              yield* deferToUserInput(operation, tabId, options?.expiresAt);
              // Taken over while this waited its turn: the person holds the page now.
              if ((personTakeoverAtByTab.get(tabId) ?? Number.NEGATIVE_INFINITY) >= admittedAt) {
                return yield* new PreviewAutomationControlInterruptedError({
                  operation,
                  tabId,
                  webContentsId: -1,
                });
              }
              return yield* action;
            }).pipe(
              // Also runs when the wait is interrupted, so the badge can never
              // outlive the thing it describes.
              Effect.ensuring(clearWaitingForUser(tabId, true)),
            ),
          ),
        );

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

  const typeIntoAutomationTarget = Effect.fn("PreviewManager.typeIntoAutomationTarget")(function* (
    tabId: string,
    send: SendCommand,
    input: PreviewAutomationTypeInput,
    rule: EditTargetRule = "any",
    control?: BrowserControlSession,
  ) {
    const locator = automationLocator(input);
    const executionContextId = locator ? yield* ensurePlaywrightInjected(tabId, send) : undefined;
    let point = input.x !== undefined && input.y !== undefined ? { x: input.x, y: input.y } : null;
    // A field inside a cross-origin iframe (Azure's blades) is edited in that
    // frame's own session. Saved credentials never are: they are filed under
    // the tab's site, and another site's frame must not receive them.
    let sessionId: string | undefined;
    if (!locator && control !== undefined && rule === "any") {
      if (point) {
        const target = yield* mouseInputTargetAt(control, send, point);
        sessionId = target.sessionId;
        point = toFramePoint(target.transform, point);
      } else {
        sessionId = yield* focusedFrameSession(control, send);
      }
    }
    const targetJson = yield* encodeJson(
      { operation: "automationType.encodeTarget", tabId },
      locator
        ? { kind: "locator", parts: splitFrameLocator(locator) }
        : point
          ? { kind: "point", x: point.x, y: point.y }
          : { kind: "focused" },
    );
    const textJson = yield* encodeJson(
      { operation: "automationType.encodeText", tabId },
      input.text.replace(/\r\n?/g, "\n"),
    );
    const allowedInputTypes =
      rule === "password"
        ? ["password"]
        : rule === "code"
          ? CODE_CREDENTIAL_INPUT_TYPES
          : rule === "username"
            ? USERNAME_CREDENTIAL_INPUT_TYPES
            : null;
    const allowedInputTypesJson = yield* encodeJson(
      { operation: "automationType.encodeRule", tabId },
      allowedInputTypes,
    );
    const result = yield* evaluateWithDebugger<
      | { ok: true }
      | { insertionFailed: true }
      | { invalidSelector: true; message: string }
      | { notEditable: true }
      | { notFound: true }
      | { crossOriginFrame: true }
      | { credentialFieldRejected: true }
    >(
      tabId,
      send,
      `(async () => {
          try {
            const target = ${PREVIEW_EDIT_TARGET_JS}(${targetJson}, (part, root) => {
              const injected = globalThis.__t3PlaywrightInjected;
              return injected.querySelector(injected.parseSelector(part), root, true);
            });
            if (!target.element) return target;
            const element = target.element;
            // Tag names, not instanceof: a field in an iframe is from that frame's realm.
            const allowedInputTypes = ${allowedInputTypesJson};
            if (allowedInputTypes && !(element.tagName === "INPUT" && allowedInputTypes.includes(element.type))) {
              return { credentialFieldRejected: true };
            }
            const textControl =
              element.tagName === "TEXTAREA" ||
              (element.tagName === "INPUT" &&
                !new Set(["button", "checkbox", "color", "file", "hidden", "image", "radio", "range", "reset", "submit"]).has(element.type));
            const editable = textControl || element.isContentEditable;
            if (!editable || element.disabled || element.readOnly) return { notEditable: true };
            const doc = element.ownerDocument;
            element.focus();
            if (doc.activeElement !== element) return { notEditable: true };
            const clear = ${input.clear ?? false};
            if (clear) {
              if (textControl) {
                element.select();
              } else {
                const range = doc.createRange();
                range.selectNodeContents(element);
                const selection = doc.getSelection();
                selection?.removeAllRanges();
                selection?.addRange(range);
              }
            }
            // Insert once inside this document, then observe the editor commit.
            // Native keyboard dispatch can target a different focused widget.
            const text = ${textJson};
            if (!await ${PREVIEW_INSERT_TEXT_JS}(element, text, clear, textControl)) {
              return { insertionFailed: true };
            }
            return { ok: true };
          } catch (error) {
            return { invalidSelector: true, message: String(error) };
          }
        })()`,
      { returnByValue: true, contextId: executionContextId, sessionId },
    );
    if ("insertionFailed" in result) {
      return yield* new PreviewOperationError({
        operation: "automationType.textDidNotReachGuest",
        tabId,
        cause: new Error("The target rejected document-scoped text insertion."),
      });
    }
    if ("invalidSelector" in result) {
      return yield* new PreviewAutomationInvalidSelectorError({
        operation: "type",
        tabId,
        ...automationSelectorDiagnostics(input),
        reasonLength: result.message.length,
        cause: result,
      });
    }
    if ("notFound" in result) {
      return yield* new PreviewAutomationTargetNotFoundError({
        operation: "type",
        tabId,
        ...automationSelectorDiagnostics(input),
      });
    }
    if ("notEditable" in result) {
      return yield* new PreviewAutomationTargetNotEditableError({
        tabId,
        ...automationSelectorDiagnostics(input),
      });
    }
    if ("crossOriginFrame" in result) {
      return yield* new PreviewAutomationTargetInCrossOriginFrameError({
        tabId,
        credentialFill: rule !== "any",
        ...automationSelectorDiagnostics(input),
      });
    }
    if ("credentialFieldRejected" in result && rule !== "any") {
      return yield* new PreviewCredentialTargetRejectedError({
        tabId,
        credentialKind: rule,
        ...automationSelectorDiagnostics(input),
      });
    }
  });

  const performAutomationType = Effect.fn("PreviewManager.performAutomationType")(function* (
    tabId: string,
    input: PreviewAutomationTypeInput,
    send: SendCommand,
    rule: EditTargetRule = "any",
    control?: BrowserControlSession,
  ) {
    // No native focus, mouse events, or keyboard packets: the renderer owns
    // this edit atomically even if the user is typing in the app at the same time.
    yield* send("Runtime.enable");
    yield* typeIntoAutomationTarget(tabId, send, input, rule, control);
  });

  const automationType = Effect.fn("PreviewManager.automationType")(function* (
    tabId: string,
    input: PreviewAutomationTypeInput,
    options?: AutomationInputOptions,
  ) {
    yield* withAutomationInputTurn(
      "type",
      tabId,
      Effect.gen(function* () {
        const wc = yield* requireWebContents(tabId);
        yield* withControlSession(
          tabId,
          wc,
          "type",
          (send, _sendCleanup, control) =>
            performAutomationType(tabId, input, send, "any", control),
          options?.remoteUserInput,
        );
      }),
      options,
    );
  });

  /**
   * Types a saved secret. A password goes only into an `<input type="password">`,
   * since any other target leaves it in plain view; a PIN or code may also go
   * into a single-line text, tel, number, or search input, because sites
   * collect those in plain view themselves. The tab remembers the secret, so
   * evaluations and snapshots return it masked.
   */
  const automationFillCredential = Effect.fn("PreviewManager.automationFillCredential")(function* (
    tabId: string,
    kind: PreviewCredentialKind,
    input: PreviewAutomationTypeInput,
    options?: AutomationInputOptions,
  ) {
    if (input.text.length > 0) {
      const secrets = filledSecretsByTab.get(tabId) ?? new Set<string>();
      secrets.add(input.text);
      filledSecretsByTab.set(tabId, secrets);
    }
    yield* withAutomationInputTurn(
      "type",
      tabId,
      Effect.gen(function* () {
        const wc = yield* requireWebContents(tabId);
        yield* withControlSession(tabId, wc, "type", (send) =>
          performAutomationType(tabId, input, send, kind),
        );
      }),
      options,
    );
  });

  const performAutomationUpload = Effect.fn("PreviewManager.performAutomationUpload")(function* (
    tabId: string,
    webContentsId: number,
    input: PreviewAutomationUploadInput,
    send: SendCommand,
  ) {
    const files = yield* Effect.forEach(
      input.paths,
      (filePath) =>
        validateDesktopAutomationUploadPath({
          filePath,
          tabId,
          fileSystem,
          path,
          environment,
        }),
      { concurrency: 4 },
    );

    const uploaded = {
      fileCount: files.length,
      fileNames: files.map((filePath) => path.basename(filePath)),
    } satisfies PreviewAutomationUploadResult;
    const locator = automationLocator(input);
    // Without a target, fill the picker the page just opened for the agent:
    // that is the input it meant, and it may never have been in the document.
    const held = locator ? undefined : pendingFileChoosers.get(tabId);
    if (held) {
      pendingFileChoosers.delete(tabId);
      const now = yield* currentMillis;
      if (held.webContentsId === webContentsId && now - held.openedAt <= HELD_FILE_CHOOSER_TTL_MS) {
        const filled = yield* Effect.exit(
          send("DOM.setFileInputFiles", { files, backendNodeId: held.backendNodeId }),
        );
        if (Exit.isSuccess(filled)) return uploaded;
        // The page has dropped that input since; use its first file input.
      }
    }
    const executionContextId = locator ? yield* ensurePlaywrightInjected(tabId, send) : undefined;
    const locatorJson = locator
      ? yield* encodeJson({ operation: "automationUpload.encodeLocator", tabId }, locator)
      : null;
    const elementExpression = locatorJson
      ? `(() => { const injected = globalThis.__t3PlaywrightInjected; return injected.querySelector(injected.parseSelector(${locatorJson}), document, true); })()`
      : `document.querySelector('input[type="file"]')`;
    const validation = yield* evaluateWithDebugger<
      | { ok: true }
      | { invalidSelector: true; message: string }
      | { notFileInput: true }
      | { notFound: true }
    >(
      tabId,
      send,
      `(() => {
          try {
            const element = ${elementExpression};
            if (!element) return { notFound: true };
            if (!(element instanceof HTMLInputElement) || element.type !== "file" || element.disabled) {
              return { notFileInput: true };
            }
            return { ok: true };
          } catch (error) {
            return { invalidSelector: true, message: String(error) };
          }
        })()`,
      { returnByValue: true, contextId: executionContextId },
    );
    if ("invalidSelector" in validation) {
      return yield* new PreviewAutomationInvalidSelectorError({
        operation: "upload",
        tabId,
        ...automationSelectorDiagnostics(input),
        reasonLength: validation.message.length,
        cause: validation,
      });
    }
    if ("notFound" in validation) {
      return yield* new PreviewAutomationTargetNotFoundError({
        operation: "upload",
        tabId,
        ...automationSelectorDiagnostics(input),
      });
    }
    if ("notFileInput" in validation) {
      return yield* new PreviewAutomationTargetNotEditableError({
        tabId,
        ...automationSelectorDiagnostics(input),
      });
    }

    const rawTarget = (yield* send("Runtime.evaluate", {
      expression: elementExpression,
      awaitPromise: true,
      returnByValue: false,
      userGesture: false,
      ...(executionContextId === undefined ? {} : { contextId: executionContextId }),
    })) as CdpEvaluationResult;
    if (rawTarget.exceptionDetails || typeof rawTarget.result?.objectId !== "string") {
      const detail = previewAutomationEvaluationDetail(rawTarget.exceptionDetails ?? rawTarget);
      return yield* new PreviewAutomationEvaluationError({
        tabId,
        detailKind: detail.detailKind,
        detailLength: detail.detail?.length ?? 0,
        cause: rawTarget.exceptionDetails ?? rawTarget,
      });
    }
    yield* send("DOM.setFileInputFiles", {
      files,
      objectId: rawTarget.result.objectId,
    });
    // Whatever picker was held is answered now; a later upload without a
    // target must not land on it.
    pendingFileChoosers.delete(tabId);
    return uploaded;
  });

  const automationUpload = Effect.fn("PreviewManager.automationUpload")(function* (
    tabId: string,
    input: PreviewAutomationUploadInput,
  ) {
    const wc = yield* requireWebContents(tabId);
    return yield* withControlSession(tabId, wc, "upload", (send) =>
      performAutomationUpload(tabId, wc.id, input, send),
    );
  });

  const performAutomationSelectOption = Effect.fn("PreviewManager.performAutomationSelectOption")(
    function* (tabId: string, input: PreviewAutomationSelectOptionInput, send: SendCommand) {
      const locator = automationLocator(input);
      const executionContextId = locator ? yield* ensurePlaywrightInjected(tabId, send) : undefined;
      const locatorJson = locator
        ? yield* encodeJson({ operation: "automationSelectOption.encodeLocator", tabId }, locator)
        : null;
      const elementExpression = locatorJson
        ? `(() => { const injected = globalThis.__t3PlaywrightInjected; return injected.querySelector(injected.parseSelector(${locatorJson}), document, true); })()`
        : `document.querySelector("select")`;
      const choiceJson = yield* encodeJson(
        { operation: "automationSelectOption.encodeChoice", tabId },
        { value: input.value, label: input.label, index: input.index },
      );
      // Resolve, match and commit in one page turn. Splitting them would let the
      // option list change between deciding and choosing.
      const outcome = yield* evaluateWithDebugger<
        | { ok: true; value: string; label: string; index: number }
        | { invalidSelector: true; message: string }
        | { notSelect: true }
        | { notFound: true }
        | { noSuchOption: true; available: ReadonlyArray<string> }
      >(
        tabId,
        send,
        `(() => {
          try {
            const element = ${elementExpression};
            if (!element) return { notFound: true };
            if (!(element instanceof HTMLSelectElement) || element.disabled) return { notSelect: true };
            const choice = ${choiceJson};
            const options = Array.from(element.options);
            const labelOf = (option) => (option.label || option.text || "").trim();
            let index = -1;
            if (choice.index !== undefined && choice.index !== null) {
              index = choice.index < options.length ? choice.index : -1;
            } else if (choice.value !== undefined && choice.value !== null) {
              index = options.findIndex((option) => option.value === choice.value);
            } else {
              index = options.findIndex((option) => labelOf(option) === String(choice.label).trim());
            }
            const option = index >= 0 ? options[index] : undefined;
            if (!option || option.disabled) {
              return { noSuchOption: true, available: options.map(labelOf).slice(0, 50) };
            }
            if (element.selectedIndex !== index) {
              element.selectedIndex = index;
              // What a real choice fires. Frameworks listen for one or both,
              // so a bare value assignment leaves their state stale.
              element.dispatchEvent(new Event("input", { bubbles: true }));
              element.dispatchEvent(new Event("change", { bubbles: true }));
            }
            return { ok: true, value: option.value, label: labelOf(option), index };
          } catch (error) {
            return { invalidSelector: true, message: String(error) };
          }
        })()`,
        { returnByValue: true, contextId: executionContextId },
      );
      if ("invalidSelector" in outcome) {
        return yield* new PreviewAutomationInvalidSelectorError({
          operation: "selectOption",
          tabId,
          ...automationSelectorDiagnostics(input),
          reasonLength: outcome.message.length,
          cause: outcome,
        });
      }
      if ("notFound" in outcome) {
        return yield* new PreviewAutomationTargetNotFoundError({
          operation: "selectOption",
          tabId,
          ...automationSelectorDiagnostics(input),
        });
      }
      if ("notSelect" in outcome || "noSuchOption" in outcome) {
        return yield* new PreviewAutomationTargetNotEditableError({
          tabId,
          ...automationSelectorDiagnostics(input),
        });
      }
      return {
        value: outcome.value,
        label: outcome.label,
        index: outcome.index,
      } satisfies PreviewAutomationSelectOptionResult;
    },
  );

  const automationSelectOption = Effect.fn("PreviewManager.automationSelectOption")(function* (
    tabId: string,
    input: PreviewAutomationSelectOptionInput,
  ) {
    const wc = yield* requireWebContents(tabId);
    return yield* withControlSession(tabId, wc, "selectOption", (send) =>
      performAutomationSelectOption(tabId, input, send),
    );
  });

  /**
   * Presses a key on the tab's own page with `sendInputEvent`, which delivers
   * to that page whatever holds focus in the window, so the person can keep
   * working in the app while an agent types into a sign-in.
   */
  const pressOnGuestPage = Effect.fn("PreviewManager.pressOnGuestPage")(function* (
    tabId: string,
    wc: Electron.WebContents,
    signal: PreviewInputSignal,
    events: ReturnType<typeof makePreviewDirectKeyEvents> & {},
    send: SendCommand,
    sendCleanup: SendCommand,
  ) {
    yield* Effect.gen(function* () {
      // The page behaves as focused, so it takes the key while the window's
      // focus is elsewhere.
      yield* send("Emulation.setFocusEmulationEnabled", { enabled: true });
      yield* expectAgentInput(tabId, signal);
      yield* attempt(
        { operation: "automationPress.sendToPage", tabId, webContentsId: wc.id },
        () => {
          directAgentKeyTabs.add(tabId);
          let keyIsDown = false;
          try {
            for (const event of events) {
              wc.sendInputEvent({
                type: event.type,
                keyCode: event.keyCode,
                modifiers: [...event.modifiers],
              });
              if (event.type === "keyDown") keyIsDown = true;
              if (event.type === "keyUp") keyIsDown = false;
            }
          } finally {
            const keyUp = events.at(-1);
            if (keyIsDown && keyUp !== undefined) {
              try {
                wc.sendInputEvent({ ...keyUp, modifiers: [...keyUp.modifiers] });
              } catch {
                // The page is gone; nothing is left holding the key.
              }
            }
            directAgentKeyTabs.delete(tabId);
          }
        },
      );
    }).pipe(
      Effect.ensuring(
        sendCleanup("Emulation.setFocusEmulationEnabled", {
          enabled: mutable.automationForegroundActive,
        }).pipe(Effect.ignore),
      ),
    );
  });

  /**
   * Presses a key in a focused cross-origin frame on that frame's own session.
   * Chromium hands a frame's key straight to that frame, never to whatever
   * holds focus in the window.
   */
  const pressInFrame = Effect.fn("PreviewManager.pressInFrame")(function* (
    tabId: string,
    keySequence: ReturnType<typeof makePreviewAutomationKeySequence>,
    sessionId: string,
    send: SendCommand,
    sendCleanup: SendCommand,
  ) {
    let keyIsDown = false;
    yield* Effect.gen(function* () {
      yield* send("Emulation.setFocusEmulationEnabled", { enabled: true });
      yield* expectAgentInput(tabId, keySequence.signal);
      yield* Effect.sync(() => registerSynchronousAgentKey(tabId, keySequence.signal));
      keyIsDown = true;
      yield* send("Input.dispatchKeyEvent", keySequence.keyDown, sessionId);
      yield* sendCleanup("Input.dispatchKeyEvent", keySequence.keyUp, sessionId);
      keyIsDown = false;
    }).pipe(
      Effect.ensuring(
        Effect.gen(function* () {
          if (keyIsDown) {
            yield* sendCleanup("Input.dispatchKeyEvent", keySequence.keyUp, sessionId).pipe(
              Effect.ignore,
            );
          }
          yield* Effect.sync(() => unregisterSynchronousAgentKey(tabId, keySequence.signal));
          yield* sendCleanup("Emulation.setFocusEmulationEnabled", {
            enabled: mutable.automationForegroundActive,
          }).pipe(Effect.ignore);
        }),
      ),
    );
  });

  const performAutomationPress = Effect.fn("PreviewManager.performAutomationPress")(function* (
    tabId: string,
    wc: Electron.WebContents,
    input: PreviewAutomationPressInput,
    send: SendCommand,
    sendCleanup: SendCommand,
    control: BrowserControlSession,
  ) {
    yield* prepareAutomationInput(send, false);
    const keySequence = makePreviewAutomationKeySequence(input, {
      isMac: hostPlatform === "darwin",
    });
    // A CDP key on the tab's main session goes to whichever page holds focus
    // in the window, which is the composer once the person clicks back into
    // the app. So a key never takes that route unless the tab holds the
    // keyboard: a field in a cross-origin frame gets it on that frame's own
    // session, and while the person is in the app any key without Meta,
    // Control, or Alt is handed to the tab's page directly.
    const frameSessionId = yield* focusedFrameSession(control, send);
    if (frameSessionId !== undefined) {
      return yield* pressInFrame(tabId, keySequence, frameSessionId, send, sendCleanup);
    }
    const tabHoldsKeyboard = yield* attempt(
      { operation: "automationPress.checkTabKeyboard", tabId, webContentsId: wc.id },
      () => webContents.getFocusedWebContents()?.id === wc.id,
    );
    const directEvents = tabHoldsKeyboard ? null : makePreviewDirectKeyEvents(input);
    if (directEvents !== null) {
      return yield* pressOnGuestPage(
        tabId,
        wc,
        keySequence.signal,
        directEvents,
        send,
        sendCleanup,
      );
    }
    const previouslyFocused = yield* attempt(
      { operation: "automationPress.getFocusedWebContents", tabId, webContentsId: wc.id },
      () => webContents.getFocusedWebContents(),
    );
    let keyDownAttempted = false;
    const releaseInput = Effect.gen(function* () {
      if (keyDownAttempted) {
        yield* sendCleanup("Input.dispatchKeyEvent", keySequence.keyUp).pipe(
          Effect.catch(() =>
            Effect.logWarning("Preview automation could not release its dispatched key.", {
              tabId,
              webContentsId: wc.id,
              inputOrigin: "preview-automation",
              // No text or key value: the dispatch origin is sufficient to
              // distinguish this failure from observed user activity.
              operation: "automationPress.keyUp",
            }),
          ),
        );
      }
      yield* Effect.sync(() => unregisterSynchronousAgentKey(tabId, keySequence.signal));
      yield* sendCleanup("Emulation.setFocusEmulationEnabled", {
        enabled: mutable.automationForegroundActive,
      }).pipe(Effect.ignore);
      if (previouslyFocused && previouslyFocused.id !== wc.id && !previouslyFocused.isDestroyed()) {
        // Only hand focus back if the guest we borrowed still holds it. When the
        // user moves focus mid-dispatch — typically by clicking into the visible
        // preview — restoring would pull the caret out from under them, and the
        // next thing they type or paste lands in the composer instead of the
        // page they are looking at.
        const focusedNow = yield* attempt(
          {
            operation: "automationPress.getFocusedWebContentsAfterDispatch",
            tabId,
            webContentsId: wc.id,
          },
          () => webContents.getFocusedWebContents(),
        ).pipe(Effect.catch(() => Effect.succeed(null)));
        if (focusedNow === null || focusedNow.id === wc.id) {
          yield* attempt(
            {
              operation: "automationPress.restoreFocusedWebContents",
              tabId,
              webContentsId: previouslyFocused.id,
            },
            () => previouslyFocused.focus(),
          ).pipe(Effect.ignore);
        }
      }
    });

    // Focus the guest WebContents itself, not its containing BrowserWindow. This
    // activates native keyboard behavior for hidden/background previews without
    // changing which thread is mounted in the UI. Focus emulation alone does not
    // substitute for it: without this call native keyboard input lands nowhere.
    // Focus is handed back after the dispatch.
    yield* Effect.gen(function* () {
      yield* attempt(
        { operation: "automationPress.focusWebContents", tabId, webContentsId: wc.id },
        () => wc.focus(),
      );
      // Focusing a tab brings its window forward; it does not move the
      // window's keyboard into the tab. If the person is in the app, the
      // shortcut would land there, so it is not sent at all.
      const focusedGuest = yield* attempt(
        { operation: "automationPress.checkGuestFocus", tabId, webContentsId: wc.id },
        () => webContents.getFocusedWebContents(),
      );
      if (focusedGuest?.id !== wc.id) {
        return yield* new PreviewOperationError({
          operation: "automationPress.shortcutWithoutFocus",
          tabId,
          webContentsId: wc.id,
          cause: new Error(
            "Nothing was pressed: the page does not have the keyboard right now (the person is using the app), and a shortcut sent now would land in the app instead. To replace a field's text use preview_type with clear: true; otherwise click into the page with preview_click and press again.",
          ),
        });
      }
      yield* send("Page.bringToFront");
      yield* send("Emulation.setFocusEmulationEnabled", { enabled: true });
      yield* expectAgentInput(tabId, keySequence.signal);
      keyDownAttempted = true;
      yield* Effect.sync(() => registerSynchronousAgentKey(tabId, keySequence.signal));
      yield* send("Input.dispatchKeyEvent", keySequence.keyDown);
      // Releasing is part of a successful press. If it fails, the finalizer
      // retries this owned key once and the caller still receives the failure.
      yield* sendCleanup("Input.dispatchKeyEvent", keySequence.keyUp);
      keyDownAttempted = false;
    }).pipe(Effect.ensuring(releaseInput));
  });

  const automationPress = Effect.fn("PreviewManager.automationPress")(function* (
    tabId: string,
    input: PreviewAutomationPressInput,
    options?: AutomationInputOptions,
  ) {
    yield* withAutomationInputTurn(
      "press",
      tabId,
      Effect.gen(function* () {
        const wc = yield* requireWebContents(tabId);
        yield* withControlSession(
          tabId,
          wc,
          "press",
          (send, sendCleanup, control) =>
            performAutomationPress(tabId, wc, input, send, sendCleanup, control),
          options?.remoteUserInput,
        );
      }),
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

  const performAutomationEvaluate = Effect.fn("PreviewManager.performAutomationEvaluate")(
    function* (tabId: string, input: PreviewAutomationEvaluateInput, send: SendCommand) {
      yield* send("Runtime.enable");
      const value = redactFilledSecrets(
        yield* evaluateWithDebugger(tabId, send, input.expression, {
          returnByValue: input.returnByValue ?? true,
          awaitPromise: input.awaitPromise ?? true,
        }),
        filledSecretsByTab.get(tabId),
      );
      const serialized = yield* encodeJson(
        { operation: "automationEvaluate.encodeResult", tabId },
        value,
      );
      const actualBytes = Buffer.byteLength(serialized, "utf8");
      // A result the server writes to a file never reaches the model, so it
      // may be a whole render; `saveTo` itself is the server's to act on.
      const maximumBytes =
        input.saveTo === undefined
          ? MAX_EVALUATION_BYTES
          : // A data: URL's base64 is 4/3 of the bytes the server writes.
            Math.ceil((PREVIEW_EVALUATE_SAVE_MAX_BYTES * 4) / 3) + 1_024;
      if (actualBytes > maximumBytes) {
        return yield* new PreviewAutomationResultTooLargeError({
          tabId,
          actualBytes,
          maximumBytes,
        });
      }
      return value;
    },
  );

  const automationEvaluate = Effect.fn("PreviewManager.automationEvaluate")(function* (
    tabId: string,
    input: PreviewAutomationEvaluateInput,
  ) {
    const wc = yield* requireWebContents(tabId);
    return yield* withControlSession(tabId, wc, "evaluate", (send) =>
      performAutomationEvaluate(tabId, input, send),
    );
  });

  const performAutomationWaitFor = Effect.fn("PreviewManager.performAutomationWaitFor")(function* (
    tabId: string,
    input: PreviewAutomationWaitForInput,
    send: SendCommand,
  ) {
    const timeoutMs = input.timeoutMs ?? 15_000;
    yield* send("Runtime.enable");
    const locator = automationLocator(input);
    const [locatorJson, textJson, urlIncludesJson] = yield* Effect.all([
      locator
        ? encodeJson({ operation: "automationWaitFor.encodeLocator", tabId }, locator)
        : Effect.succeed(null),
      input.text
        ? encodeJson({ operation: "automationWaitFor.encodeText", tabId }, input.text)
        : Effect.succeed(null),
      input.urlIncludes
        ? encodeJson({ operation: "automationWaitFor.encodeUrl", tabId }, input.urlIncludes)
        : Effect.succeed(null),
    ]);
    const deadline = (yield* currentMillis) + timeoutMs;
    while ((yield* currentMillis) <= deadline) {
      const executionContextId = locator ? yield* ensurePlaywrightInjected(tabId, send) : undefined;
      const result = yield* evaluateWithDebugger<
        { matched: boolean } | { invalidSelector: true; message: string }
      >(
        tabId,
        send,
        `(() => {
              try {
                const selectorMatched = ${locatorJson ? `(() => { const injected = globalThis.__t3PlaywrightInjected; return injected.querySelector(injected.parseSelector(${locatorJson}), document, false) !== null; })()` : "true"};
                const textMatched = ${
                  textJson ? `(document.body?.innerText || "").includes(${textJson})` : "true"
                };
                const urlMatched = ${
                  urlIncludesJson ? `location.href.includes(${urlIncludesJson})` : "true"
                };
                return { matched: selectorMatched && textMatched && urlMatched };
              } catch (error) {
                return { invalidSelector: true, message: String(error) };
              }
            })()`,
        { returnByValue: true, contextId: executionContextId },
      );
      if ("invalidSelector" in result) {
        return yield* new PreviewAutomationInvalidSelectorError({
          operation: "waitFor",
          tabId,
          ...automationSelectorDiagnostics(input),
          reasonLength: result.message.length,
          cause: result,
        });
      }
      if (result.matched) return;
      yield* Effect.sleep(100);
    }
    return yield* new PreviewAutomationTimeoutError({
      tabId,
      timeoutMs,
    });
  });

  const automationWaitFor = Effect.fn("PreviewManager.automationWaitFor")(function* (
    tabId: string,
    input: PreviewAutomationWaitForInput,
  ) {
    const wc = yield* requireWebContents(tabId);
    yield* withControlSession(tabId, wc, "waitFor", (send) =>
      performAutomationWaitFor(tabId, input, send),
    );
  });

  /**
   * Waits for a download this tab started to finish, including the time a
   * held one spends waiting for the user to allow it.
   *
   * Without this an agent has to poll snapshots, and a hold looks the same as
   * a slow server on every poll. Waiting on a person is why the bound is
   * minutes rather than the seconds the page-condition waits use.
   */
  const automationWaitForDownload = Effect.fn("PreviewManager.automationWaitForDownload")(
    function* (tabId: string, input: { readonly timeoutMs?: number | undefined }) {
      const deadlineMs = Math.min(Math.max(input.timeoutMs ?? 120_000, 1), 600_000);
      const readTab = Effect.map(SynchronizedRef.get(tabsRef), (tabs) => tabs.get(tabId));
      const initial = yield* readTab;
      if (!initial) return yield* new PreviewTabNotFoundError({ tabId });
      const known = new Set(initial.downloads.map((download) => download.path));
      const startedAtMs = yield* Clock.currentTimeMillis;
      // Empty pending at t=0 is the gap between click and the hold appearing,
      // not a denial. Wait until a hold shows, a file lands, or the bound runs
      // out — otherwise click-then-wait looks like "settled, nothing happened"
      // and the agent fetches again.
      let seenHold = initial.pendingDownloadApprovals.length > 0;

      while (true) {
        const tab = yield* readTab;
        if (!tab) return yield* new PreviewTabNotFoundError({ tabId });
        if (tab.pendingDownloadApprovals.length > 0) seenHold = true;
        const arrived = tab.downloads.filter((download) => !known.has(download.path));
        if (arrived.length > 0) {
          return {
            tabId,
            settled: true,
            outcome: "downloaded" as const,
            downloads: arrived,
            pendingDownloadApprovals: [...tab.pendingDownloadApprovals],
          };
        }
        if (seenHold && tab.pendingDownloadApprovals.length === 0) {
          return {
            tabId,
            settled: true,
            outcome: "denied" as const,
            downloads: [],
            pendingDownloadApprovals: [],
            accountPrompts: [],
          };
        }
        if ((yield* Clock.currentTimeMillis) - startedAtMs >= deadlineMs) {
          const waiting = tab.pendingDownloadApprovals.length > 0 || seenHold;
          return {
            tabId,
            settled: false,
            outcome: waiting ? ("waiting" as const) : ("none" as const),
            ...(waiting
              ? {
                  message:
                    "The user still has to Allow or Deny this download. Do not retry the fetch. End the turn now; in Agent mode emit AGENT_STOP.",
                }
              : {}),
            downloads: [],
            pendingDownloadApprovals: [...tab.pendingDownloadApprovals],
          };
        }
        yield* Effect.sleep(WAIT_FOR_DOWNLOAD_POLL_MS);
      }
    },
  );

  const revealArtifact = Effect.fn("PreviewManager.revealArtifact")(function* (
    artifactPath: string,
  ) {
    const resolvedPath = yield* resolveArtifactPath(artifactPath);
    yield* attempt({ operation: "revealArtifact", artifactPath: resolvedPath }, () =>
      shell.showItemInFolder(resolvedPath),
    );
  });

  /**
   * Reveals a finished download in the OS file manager.
   *
   * Separate from `revealArtifact`, which sandboxes to the artifacts folder:
   * downloads now land in the thread's own workspace, so that check would
   * refuse them. Rather than widen it to a directory prefix, only paths this
   * manager actually recorded as completed downloads are accepted — an
   * allow-list of known files rather than a writable region.
   */
  const revealDownload = Effect.fn("PreviewManager.revealDownload")(function* (
    downloadPath: string,
  ) {
    const known = browserSession.recentDownloads().some((entry) => entry.path === downloadPath);
    if (!known) {
      return yield* new PreviewOperationError({
        operation: "revealDownload.unknownPath",
        cause: downloadPath,
      });
    }
    yield* attempt({ operation: "revealDownload", artifactPath: downloadPath }, () =>
      shell.showItemInFolder(downloadPath),
    );
  });

  const copyArtifactToClipboard = Effect.fn("PreviewManager.copyArtifactToClipboard")(function* (
    artifactPath: string,
  ) {
    const resolvedPath = yield* resolveArtifactPath(artifactPath);
    const image = yield* attempt(
      { operation: "copyArtifactToClipboard.load", artifactPath: resolvedPath },
      () => nativeImage.createFromPath(resolvedPath),
    );
    if (image.isEmpty()) {
      return yield* new PreviewArtifactImageLoadError({ artifactPath: resolvedPath });
    }
    yield* attempt({ operation: "copyArtifactToClipboard.write", artifactPath: resolvedPath }, () =>
      clipboard.writeImage(image),
    );
  });

  return {
    setTabController,
    automationClick,
    automationDrag,
    automationContextMenu,
    automationType,
    automationFillCredential,
    automationUpload,
    automationSelectOption,
    automationPress,
    automationScroll,
    automationEvaluate,
    automationWaitFor,
    automationWaitForDownload,
    revealArtifact,
    revealDownload,
    copyArtifactToClipboard,
  };
}
