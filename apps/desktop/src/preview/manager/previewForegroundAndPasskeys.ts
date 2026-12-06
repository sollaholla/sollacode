import type { DesktopPreviewColorScheme } from "@t3tools/contracts";
import { isPersonOnlySignInOrigin } from "@t3tools/shared/credentialRequest";
import { webContents } from "electron";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as SynchronizedRef from "effect/SynchronizedRef";

import { desktopPasskeyApprovalGate } from "../../app/PasskeyApprovalGate.ts";
import { PreviewActivityConsumer } from "../ActivityLeases.ts";
import { installPasskeyAuthenticator, pickPasskeyAccount } from "../passkeyAuthenticator.ts";
import {
  PreviewTabNotFoundError,
  PreviewOperationError,
  isPreviewOperationError,
  PreviewAutomationDevToolsOpenError,
  PreviewAutomationDebuggerAttachedError,
} from "../PreviewErrors.ts";
import {
  AUTOMATION_FOREGROUND_IDLE_MS,
  AUTOMATION_FOREGROUND_LEASE_ID,
  AUTOMATION_SNAPSHOT_COMMAND_TIMEOUT_MS,
  passkeyLeaseId,
} from "../previewManagerHelpers.ts";
import type { PreviewControlContext } from "./previewControlContext.ts";

/**
 * How long one guest may take to be foregrounded before it is treated as
 * unavailable.
 *
 * Generous relative to the work (a CDP round trip to a healthy guest is
 * milliseconds) and small relative to the damage: this runs under a global
 * mutex, so the wait is paid by every other tab.
 */
const AUTOMATION_FOREGROUND_ACTIVATION_TIMEOUT_MS = 4_000;

export function makePreviewForegroundAndPasskeyOperations(ctx: PreviewControlContext) {
  const {
    passkeyVault,
    parentScope,
    tabsRef,
    popupWindowsByTab,
    popupTabByWebContentsId,
    controlSessionsRef,
    activityLeases,
    recordActivityLeaseMetrics,
    automationForegroundMutationMutex,
    passkeyGuestTabs,
    passkeyPickerSessions,
    automationForegroundWebContentsIds,
    attempt,
    attemptPromise,
    attemptPromiseWithin,
    update,
    currentWebContentsForTab,
    isCurrentWebContentsForTab,
    ensureCurrentWebContents,
    detachControlSession,
    hasControlActivity,
    detachControlSessionIfIdle,
    ensureControlSession,
    isAutomationDebuggerOwnershipConflict,
    mutable,
  } = ctx;

  // Emulated media lives on the CDP debugger session, not the WebContents, so
  // it is lost whenever the session detaches (webview swap, DevTools
  // open/close) and must be re-applied after every (re)attach.
  const applyColorScheme = Effect.fn("PreviewManager.applyColorScheme")(function* (
    tabId: string,
    wc: Electron.WebContents,
    colorScheme: DesktopPreviewColorScheme,
  ) {
    yield* ensureControlSession(tabId, wc);
    yield* attemptPromise({ operation: "applyColorScheme", tabId, webContentsId: wc.id }, () =>
      wc.debugger.sendCommand("Emulation.setEmulatedMedia", {
        features: [
          {
            name: "prefers-color-scheme",
            // An empty value clears the override so the page follows the OS.
            value: colorScheme === "system" ? "" : colorScheme,
          },
        ],
      }),
    );
  });

  // Re-establish the control session after a detach, restoring any
  // color-scheme override the tab carries. The scheme is read after the
  // session attaches so a concurrent setColorScheme is not overwritten with
  // a stale snapshot.
  const restoreControlSession = (tabId: string, wc: Electron.WebContents) =>
    Effect.gen(function* () {
      const beforeAttach = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
      if (!beforeAttach || !isCurrentWebContentsForTab(beforeAttach, wc.id)) return;
      if (beforeAttach.colorScheme === "system" && !hasControlActivity(tabId)) return;
      yield* ensureControlSession(tabId, wc);
      const afterAttach = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
      if (!afterAttach || !isCurrentWebContentsForTab(afterAttach, wc.id)) {
        yield* detachControlSession(wc.id);
        return;
      }
      if (afterAttach.colorScheme !== "system") {
        yield* attemptPromise({ operation: "applyColorScheme", tabId, webContentsId: wc.id }, () =>
          wc.debugger.sendCommand("Emulation.setEmulatedMedia", {
            features: [
              {
                name: "prefers-color-scheme",
                value: afterAttach.colorScheme,
              },
            ],
          }),
        );
      }
    }).pipe(Effect.ignore);

  /**
   * Makes one live guest behave like a foreground page without moving the
   * user's keyboard focus or surfacing its thread. Disabling background
   * throttling also keeps the Page Visibility API foreground-visible, which
   * is required by auth SDKs that defer session hydration while hidden.
   */
  const activateAutomationForegroundForTab = Effect.fn(
    "PreviewManager.activateAutomationForegroundForTab",
  )(function* (tabId: string, wc: Electron.WebContents) {
    yield* ensureCurrentWebContents(tabId, wc);
    if (automationForegroundWebContentsIds.has(wc.id)) return;
    // Every touch of `wc` below happens after an await, and a guest can be
    // torn down at any point in between — a thread switch, a closed tab, a
    // crashed renderer, or our own remount. Calling into a destroyed
    // WebContents is a use-after-free in the browser process, not an
    // exception: it took the app down with SIGSEGV at 0x10 on CrBrowserMain
    // on 0.1.332 and again on 0.1.399, both times moments after an agent
    // connected and woke the whole guest fleet at once. A dead guest simply
    // has no foreground to activate, so bail rather than fail.
    if (wc.isDestroyed()) return;
    // No agent is using this guest, and the fleet would otherwise put a debugger
    // on it: any agent working anywhere made Google refuse a person's sign-in.
    if (isPersonOnlySignInOrigin(wc.getURL())) return;
    yield* attempt(
      {
        operation: "automationForeground.setBackgroundThrottling",
        tabId,
        webContentsId: wc.id,
      },
      () => {
        if (wc.isDestroyed()) return;
        wc.setBackgroundThrottling(false);
      },
    );
    activityLeases.acquire(
      tabId,
      AUTOMATION_FOREGROUND_LEASE_ID,
      PreviewActivityConsumer.Automation,
    );

    const control = yield* ensureControlSession(tabId, wc);
    if (wc.isDestroyed()) return;
    const focused = yield* Effect.exit(
      control.semaphore
        .withPermit(
          attemptPromiseWithin(
            {
              operation: "automationForeground.enableFocusEmulation",
              tabId,
              webContentsId: wc.id,
            },
            async () => {
              // Attaching the debugger is what makes this reachable at all;
              // upstream electron#43452 reports the same fault from
              // setFocusEmulationEnabled racing teardown.
              if (wc.isDestroyed()) return undefined;
              return await wc.debugger.sendCommand("Emulation.setFocusEmulationEnabled", {
                enabled: true,
              });
            },
            AUTOMATION_SNAPSHOT_COMMAND_TIMEOUT_MS,
          ),
        )
        .pipe(
          Effect.timeout(AUTOMATION_SNAPSHOT_COMMAND_TIMEOUT_MS),
          Effect.mapError((cause) =>
            isPreviewOperationError(cause)
              ? cause
              : new PreviewOperationError({
                  operation: "automationForeground.waitForControlSession",
                  tabId,
                  webContentsId: wc.id,
                  cause,
                }),
          ),
        ),
    );
    if (wc.isDestroyed()) return;
    if (Exit.isFailure(focused)) {
      if (wc.isDevToolsOpened()) {
        return yield* new PreviewAutomationDevToolsOpenError({ webContentsId: wc.id });
      }
      if (!control.debuggerAttachedByManager) {
        return yield* new PreviewAutomationDebuggerAttachedError({ webContentsId: wc.id });
      }
      return yield* Effect.failCause(focused.cause);
    }
    yield* attempt(
      {
        operation: "automationForeground.invalidateGuest",
        tabId,
        webContentsId: wc.id,
      },
      () => {
        if (wc.isDestroyed()) return;
        wc.invalidate();
      },
    );
    // Detach can fire during focus emulation or invalidate even when the
    // Chromium command itself resolves. Check after the last callback-capable
    // operation and publish readiness in the same JavaScript turn. A later
    // detach synchronously removes the id again in onDetach.
    if (wc.isDestroyed()) return;
    if (wc.isDevToolsOpened()) {
      return yield* new PreviewAutomationDevToolsOpenError({ webContentsId: wc.id });
    }
    if (!control.debuggerAttachedByManager) {
      return yield* new PreviewAutomationDebuggerAttachedError({ webContentsId: wc.id });
    }
    automationForegroundWebContentsIds.add(wc.id);
  });

  /**
   * Tabs can attach or regain their debugger while the one-minute foreground
   * lease is expiring. Serialize that handoff with fleet renewal/release so a
   * late activation cannot leave a stale id behind after the lease was
   * cleared. The active flag is deliberately checked inside the permit.
   */
  const activateAutomationForegroundIfActiveForTab = Effect.fn(
    "PreviewManager.activateAutomationForegroundIfActiveForTab",
  )(function* (tabId: string, wc: Electron.WebContents) {
    yield* automationForegroundMutationMutex.withPermit(
      Effect.gen(function* () {
        if (!mutable.automationForegroundActive) return;
        yield* activateAutomationForegroundForTab(tabId, wc);
        yield* recordActivityLeaseMetrics();
      }),
    );
  });

  const activateAutomationForegroundFleet = Effect.fn(
    "PreviewManager.activateAutomationForegroundFleet",
  )(function* () {
    const tabs = yield* SynchronizedRef.get(tabsRef);
    const results = yield* Effect.forEach(
      tabs.values(),
      (tab) => {
        const wc = currentWebContentsForTab(tab);
        if (!wc) return Effect.succeed(null);
        // Bounded per guest, not just per failure. `Effect.exit` already keeps
        // one guest's ERROR from rejecting the others - that is this function's
        // stated intent - but it says nothing about TIME, and a wedged renderer
        // never settles at all. This whole loop runs inside
        // `automationForegroundMutationMutex`, so one unresponsive guest held
        // that global lock forever and took the entire automation pipeline with
        // it: every later call queued behind it, and even opening a brand-new
        // tab timed out because registration needs the same mutex. A guest that
        // will not answer in time is simply an unavailable guest, which is a
        // state the code below and `automationStatus` already handle.
        return Effect.exit(
          activateAutomationForegroundForTab(tab.tabId, wc).pipe(
            Effect.timeout(AUTOMATION_FOREGROUND_ACTIVATION_TIMEOUT_MS),
            Effect.catchTag("TimeoutError", () =>
              Effect.fail(
                new PreviewOperationError({
                  operation: "automationForeground.activateTimedOut",
                  tabId: tab.tabId,
                  webContentsId: wc.id,
                  cause: new Error(
                    "The preview guest did not answer in time and was left unavailable.",
                  ),
                }),
              ),
            ),
          ),
        ).pipe(Effect.map((exit) => ({ tabId: tab.tabId, webContentsId: wc.id, exit })));
      },
      { concurrency: "unbounded" },
    );
    yield* recordActivityLeaseMetrics();
    for (const failure of results) {
      if (failure === null || Exit.isSuccess(failure.exit)) continue;
      if (isAutomationDebuggerOwnershipConflict(failure.exit.cause)) continue;
      yield* Effect.logWarning("Could not foreground one preview automation guest.", {
        tabId: failure.tabId,
        webContentsId: failure.webContentsId,
        cause: failure.exit.cause,
      });
    }
  });

  /**
   * Gives a guest the authenticator its site's passkeys need, or takes it away
   * when the guest is somewhere passkeys aren't on. Holding the lease keeps the
   * debugger attached for as long as the guest stays on that site. Sent past
   * the control semaphore: an agent's action can hold that across this very
   * navigation, and the page starts running as soon as it commits.
   */
  const syncPasskeysForGuest = Effect.fn("PreviewManager.syncPasskeysForGuest")(function* (
    tabId: string,
    wc: Electron.WebContents,
    url: string,
  ) {
    if (wc.isDestroyed()) return;
    const on = yield* passkeyVault.isOnForUrl(url).pipe(Effect.orElseSucceed(() => false));
    if (!on) {
      if (!passkeyGuestTabs.delete(wc.id)) return;
      activityLeases.release(tabId, passkeyLeaseId(wc.id));
      if (wc.debugger.isAttached()) {
        yield* attemptPromise({ operation: "passkeys.disable", tabId, webContentsId: wc.id }, () =>
          wc.debugger.sendCommand("WebAuthn.disable"),
        ).pipe(Effect.ignore);
      }
      yield* detachControlSessionIfIdle(tabId, wc.id);
      yield* recordActivityLeaseMetrics();
      return;
    }
    passkeyGuestTabs.set(wc.id, tabId);
    activityLeases.acquire(tabId, passkeyLeaseId(wc.id), PreviewActivityConsumer.Passkeys);
    if (!passkeyPickerSessions.has(wc.session)) {
      passkeyPickerSessions.add(wc.session);
      wc.session.on("select-webauthn-account", (event, details, callback) => {
        event.preventDefault();
        const chosenId = pickPasskeyAccount(details.accounts, passkeyVault.createdAt);
        if (!chosenId || !desktopPasskeyApprovalGate.isRequired()) {
          callback(chosenId);
          return;
        }
        const account =
          details.accounts.find((entry) => entry.credentialId === chosenId) ?? details.accounts[0];
        const accountName = account?.name || account?.displayName;
        void desktopPasskeyApprovalGate
          .requestApproval({
            rpId: details.relyingPartyId || "passkey",
            operation: "get",
            ...(accountName ? { accountName } : {}),
          })
          .then((approved) => {
            callback(approved ? chosenId : null);
          })
          .catch(() => {
            callback(null);
          });
      });
    }
    const installed = yield* Effect.exit(
      Effect.gen(function* () {
        yield* ensureControlSession(tabId, wc);
        const credentials = yield* passkeyVault.credentialsForUrl(url);
        yield* attemptPromise({ operation: "passkeys.install", tabId, webContentsId: wc.id }, () =>
          installPasskeyAuthenticator(
            (method, params) => wc.debugger.sendCommand(method, params),
            credentials,
          ),
        );
      }),
    );
    if (Exit.isFailure(installed)) {
      // Open DevTools holds the debugger; its closing or the next navigation tries again.
      passkeyGuestTabs.delete(wc.id);
      activityLeases.release(tabId, passkeyLeaseId(wc.id));
      yield* Effect.logWarning("Could not give a preview guest its passkeys.", { tabId });
    }
    yield* recordActivityLeaseMetrics();
  });

  /** Carries a change of sites or passkeys to open pages, without waiting for a navigation. */
  const refreshPasskeyGuests = Effect.fn("PreviewManager.refreshPasskeyGuests")(function* () {
    const tabs = yield* SynchronizedRef.get(tabsRef);
    const guests: Array<readonly [string, Electron.WebContents]> = [];
    for (const tab of tabs.values()) {
      const wc = currentWebContentsForTab(tab);
      if (wc) guests.push([tab.tabId, wc]);
    }
    for (const [tabId, sessions] of popupWindowsByTab) {
      for (const session of sessions) guests.push([tabId, session.webContents]);
    }
    yield* Effect.forEach(
      guests,
      ([tabId, wc]) =>
        wc.isDestroyed() ? Effect.void : syncPasskeysForGuest(tabId, wc, wc.getURL()),
      { discard: true },
    );
  });

  /** Undoes what foregrounding did to one guest, down to detaching when nothing else needs it. */
  const restoreGuestFromAutomationForeground = Effect.fn(
    "PreviewManager.restoreGuestFromAutomationForeground",
  )(function* (tabId: string, wc: Electron.WebContents) {
    // A request that itself outlives the fleet lease still owns its own
    // Automation activity lease. Let that action keep focus emulation;
    // its normal cleanup disables it when the action actually finishes.
    if (!activityLeases.has(tabId, PreviewActivityConsumer.Automation)) {
      // Symmetry for the setBackgroundThrottling(false) that acquiring
      // this lease performed. Without it a tab stayed unthrottled for
      // the rest of the app's life after a single automated action, so
      // every tab an agent had ever touched kept running timers and
      // decoding media off screen (measured 2026-09-03).
      yield* attempt(
        {
          operation: "automationForeground.restoreBackgroundThrottling",
          tabId,
          webContentsId: wc.id,
        },
        () => wc.setBackgroundThrottling(true),
      ).pipe(Effect.ignore);
      const control = (yield* SynchronizedRef.get(controlSessionsRef)).get(wc.id);
      if (control) {
        yield* control.semaphore
          .withPermit(
            attemptPromiseWithin(
              {
                operation: "automationForeground.disableFocusEmulation",
                tabId,
                webContentsId: wc.id,
              },
              () =>
                wc.debugger.sendCommand("Emulation.setFocusEmulationEnabled", {
                  enabled: false,
                }),
              AUTOMATION_SNAPSHOT_COMMAND_TIMEOUT_MS,
            ),
          )
          .pipe(Effect.timeout(AUTOMATION_SNAPSHOT_COMMAND_TIMEOUT_MS), Effect.ignore);
      }
    }
    yield* detachControlSessionIfIdle(tabId, wc.id);
  });

  /**
   * A guest arriving at a person-only sign-in page leaves the foreground fleet
   * at once, since the page judges whether a debugger is attached as it loads.
   * An agent's own action still attaches for as long as that action runs.
   */
  const releaseGuestForPersonSignIn = Effect.fn("PreviewManager.releaseGuestForPersonSignIn")(
    function* (tabId: string, wc: Electron.WebContents) {
      yield* automationForegroundMutationMutex.withPermit(
        Effect.gen(function* () {
          automationForegroundWebContentsIds.delete(wc.id);
          activityLeases.release(tabId, AUTOMATION_FOREGROUND_LEASE_ID);
          passkeyGuestTabs.delete(wc.id);
          activityLeases.release(tabId, passkeyLeaseId(wc.id));
          if (wc.isDestroyed()) return;
          yield* restoreGuestFromAutomationForeground(tabId, wc);
          // A popup shares its tab's leases, and the tab may hold on to its own session.
          if (
            popupTabByWebContentsId.has(wc.id) &&
            !activityLeases.has(tabId, PreviewActivityConsumer.Automation) &&
            !activityLeases.has(tabId, PreviewActivityConsumer.RemoteView)
          ) {
            yield* detachControlSession(wc.id);
          }
        }),
      );
      yield* recordActivityLeaseMetrics();
    },
  );

  const releaseAutomationForegroundFleet = Effect.fn(
    "PreviewManager.releaseAutomationForegroundFleet",
  )(function* () {
    mutable.automationForegroundActive = false;
    const foregroundWebContentsIds = [...automationForegroundWebContentsIds];
    automationForegroundWebContentsIds.clear();
    const tabs = yield* SynchronizedRef.get(tabsRef);
    for (const tab of tabs.values()) {
      activityLeases.release(tab.tabId, AUTOMATION_FOREGROUND_LEASE_ID);
    }
    yield* Effect.forEach(
      foregroundWebContentsIds,
      (webContentsId) =>
        Effect.gen(function* () {
          const tabId =
            popupTabByWebContentsId.get(webContentsId) ??
            [...tabs.entries()].find(([, tab]) => tab.webContentsId === webContentsId)?.[0];
          if (!tabId) return;
          const wc = webContents.fromId(webContentsId);
          if (!wc || wc.isDestroyed()) return;

          yield* restoreGuestFromAutomationForeground(tabId, wc);
        }),
      { concurrency: "unbounded", discard: true },
    );
    yield* recordActivityLeaseMetrics();
  });

  const renewAutomationForeground = Effect.fn("PreviewManager.renewAutomationForeground")(
    function* () {
      yield* automationForegroundMutationMutex.withPermit(
        Effect.gen(function* () {
          const previousExpiry = mutable.automationForegroundExpiryFiber;
          mutable.automationForegroundExpiryFiber = undefined;
          if (previousExpiry) yield* Fiber.interrupt(previousExpiry);

          mutable.automationForegroundActive = true;
          // Fleet renewal is target-agnostic: one unavailable hidden guest
          // must not reject an operation for another tab. Each failed guest
          // remains unavailable in automationStatus, where the actual target
          // still fails closed. Arm expiry so every acquired lease is released.
          yield* activateAutomationForegroundFleet();
          mutable.automationForegroundExpiryFiber = yield* Effect.forkIn(
            Effect.sleep(AUTOMATION_FOREGROUND_IDLE_MS).pipe(
              Effect.andThen(
                automationForegroundMutationMutex.withPermit(
                  Effect.gen(function* () {
                    mutable.automationForegroundExpiryFiber = undefined;
                    yield* releaseAutomationForegroundFleet();
                  }),
                ),
              ),
            ),
            parentScope,
          );
        }),
      );
    },
  );

  const setColorScheme = Effect.fn("PreviewManager.setColorScheme")(function* (
    tabId: string,
    colorScheme: DesktopPreviewColorScheme,
  ) {
    const tab = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
    if (!tab) {
      return yield* new PreviewTabNotFoundError({ tabId });
    }
    if (tab.colorScheme !== colorScheme) {
      // Record the choice even when the CDP call below can't run yet (no
      // webview, DevTools holding the debugger) — it is re-applied on the
      // next control-session (re)attach.
      yield* update(tabId, { colorScheme });
    }
    // Re-read after the update: registerWebview may have swapped the guest
    // in the meantime and the override must land on the current one.
    const webContentsId = (yield* SynchronizedRef.get(tabsRef)).get(tabId)?.webContentsId;
    if (webContentsId == null) return;
    const wc = webContents.fromId(webContentsId);
    if (!wc || wc.isDestroyed()) return;
    yield* applyColorScheme(tabId, wc, colorScheme);
    if (colorScheme === "system") {
      yield* detachControlSessionIfIdle(tabId, wc.id);
    }
  });

  return {
    applyColorScheme,
    restoreControlSession,
    activateAutomationForegroundForTab,
    activateAutomationForegroundIfActiveForTab,
    syncPasskeysForGuest,
    refreshPasskeyGuests,
    releaseGuestForPersonSignIn,
    renewAutomationForeground,
    setColorScheme,
  };
}

export type PreviewForegroundAndPasskeyOperations = ReturnType<
  typeof makePreviewForegroundAndPasskeyOperations
>;
