import type { PreviewAutomationPressInput } from "@t3tools/contracts";
import { webContents } from "electron";
import * as Effect from "effect/Effect";

import {
  makePreviewAutomationKeySequence,
  makePreviewDirectKeyEvents,
} from "../../PreviewKeyboard.ts";
import { PreviewOperationError } from "../../PreviewErrors.ts";
import type { AutomationInputOptions } from "../../previewManagerHelpers.ts";

import type { BrowserControlSession, PreviewInputSignal, SendCommand } from "../previewHelpers.ts";
import type { PreviewControlContext } from "../previewControlContext.ts";
import type { AutomationInputTurn, PreviewAutomationAgentInput } from "./inputTurn.ts";

export function makeKeyboardAutomationActions(
  ctx: PreviewControlContext,
  agentInput: PreviewAutomationAgentInput,
  withAutomationInputTurn: AutomationInputTurn,
) {
  const {
    hostPlatform,
    attempt,
    requireWebContents,
    prepareAutomationInput,
    focusedFrameSession,
    withControlSession,
    mutable,
  } = ctx;
  const {
    expectAgentInput,
    registerSynchronousAgentKey,
    unregisterSynchronousAgentKey,
    directAgentKeyTabs,
  } = agentInput;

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

  return {
    automationPress,
  };
}
