import { webContents } from "electron";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as SynchronizedRef from "effect/SynchronizedRef";

import {
  PreviewAutomationControlInterruptedError,
  PreviewAutomationDeferredToUserInputError,
} from "../../PreviewErrors.ts";
import { resolveUserInputDeferral } from "../../userInputDeferral.ts";
import {
  APP_FOCUS_MARKER_ATTRIBUTE,
  USER_INPUT_DEFERRAL_POLL_MS,
  type AutomationInputOptions,
} from "../../previewManagerHelpers.ts";

import type { PreviewInputSignal } from "../previewHelpers.ts";
import type { PreviewControlContext } from "../previewControlContext.ts";

export interface PreviewAutomationAgentInput {
  readonly expectAgentInput: (tabId: string, signal: PreviewInputSignal) => Effect.Effect<void>;
  readonly registerSynchronousAgentKey: (tabId: string, signal: PreviewInputSignal) => void;
  readonly unregisterSynchronousAgentKey: (tabId: string, signal: PreviewInputSignal) => void;
  readonly directAgentKeyTabs: Set<string>;
}

export function makeAutomationInputTurn(ctx: PreviewControlContext) {
  const {
    mainWindowRef,
    tabsRef,
    controlEpochRef,
    automationInputMutex,
    remotePreviewInputMutex,
    attemptPromise,
    currentMillis,
    replaceMap,
    update,
    recheckSignInPage,
    mutable,
    tabControllers,
  } = ctx;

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

  return {
    setTabController,
    withAutomationInputTurn,
  };
}

export type AutomationInputTurn = ReturnType<
  typeof makeAutomationInputTurn
>["withAutomationInputTurn"];
