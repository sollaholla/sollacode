import type { DesktopPreviewAnnotationTheme, PreviewAnnotationPayload } from "@t3tools/contracts";
import { normalizePreviewUrl } from "@t3tools/shared/preview";
import { webContents } from "electron";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as SynchronizedRef from "effect/SynchronizedRef";

import { PreviewActivityConsumer } from "../ActivityLeases.ts";
import {
  ANNOTATION_CAPTURED_CHANNEL,
  ANNOTATION_THEME_CHANNEL,
  CANCEL_PICK_CHANNEL,
  ELEMENT_PICKED_CHANNEL,
  START_PICK_CHANNEL,
} from "../GuestProtocol.ts";
import { isPreviewAnnotationPayload } from "../PickedElementPayload.ts";
import {
  PreviewTabNotFoundError,
  PreviewWebContentsNotFoundError,
  PreviewManagerError,
} from "../PreviewErrors.ts";
import {
  DEFAULT_ZOOM_FACTOR,
  GUEST_CLICK_SURFACE_SETTLE_MS,
  ZOOM_EPSILON,
  describeNavigationLoadFailure,
  type PreviewNavStatus,
  type PreviewTabState,
} from "../previewManagerHelpers.ts";
import type { PreviewControlContext } from "./previewControlContext.ts";
import type { PreviewForegroundAndPasskeyOperations } from "./previewForegroundAndPasskeys.ts";
import type { PreviewGuestListenerOperations } from "./previewGuestListeners.ts";
import {
  normalizeCaptureRect,
  captureAnnotationScreenshot,
  threadIdOfRuntimeTab,
} from "./previewHelpers.ts";
import type { makePreviewMediaOperations } from "./previewMediaAndPip.ts";

type PreviewMediaOperations = ReturnType<typeof makePreviewMediaOperations>;

export function makePreviewTabLifecycleOperations(
  ctx: PreviewControlContext,
  foregroundOps: Pick<
    PreviewForegroundAndPasskeyOperations,
    | "activateAutomationForegroundForTab"
    | "activateAutomationForegroundIfActiveForTab"
    | "restoreControlSession"
    | "syncPasskeysForGuest"
  >,
  guestListeners: PreviewGuestListenerOperations,
  mediaOps: Pick<PreviewMediaOperations, "closePictureInPicture" | "refreshRemoteFrame">,
) {
  const {
    browserSession,
    parentScope,
    runFork,
    annotationThemeRef,
    mainWindowRef,
    tabsRef,
    attachedRef,
    remoteFrameSessions,
    pickSessionsRef,
    diagnosticsRef,
    navigationSequenceRef,
    navigationAttemptsByTab,
    filledSecretsByTab,
    signInListeners,
    snapshotStageRequestsRef,
    activityLeases,
    recordActivityLeaseMetrics,
    automationForegroundMutationMutex,
    automationForegroundWebContentsIds,
    closingTabIdsRef,
    tabLifecycleGenerations,
    attempt,
    attemptPromise,
    currentIso,
    currentMillis,
    nextCounter,
    replaceMap,
    invalidatePlaywrightExecutionContext,
    withTabLifecycleLock,
    stopFrameCapture,
    emit,
    update,
    requireWebContents,
    whileWebContentsAvailable,
    markWebContentsUnavailable,
    cancelTabDiagnosticsPublish,
    detachControlSession,
    clearWebContentsDiagnostics,
    isAutomationDebuggerOwnershipConflict,
    cancelPickElement,
    detachListeners,
    closePopupWindowsForTab,
    mutable,
  } = ctx;

  const {
    activateAutomationForegroundForTab,
    activateAutomationForegroundIfActiveForTab,
    restoreControlSession,
    syncPasskeysForGuest,
  } = foregroundOps;
  const { attachListeners, computeNavStatus } = guestListeners;
  const { closePictureInPicture, refreshRemoteFrame } = mediaOps;

  const settleDispatchedNavigation = Effect.fn("PreviewManager.settleDispatchedNavigation")(
    function* (
      tabId: string,
      wc: Electron.WebContents,
      url: string,
      sequence: number,
      failure?: unknown,
    ) {
      const activeAttempt = navigationAttemptsByTab.get(tabId);
      if (
        wc.isDestroyed() ||
        activeAttempt?.sequence !== sequence ||
        activeAttempt.webContentsId !== wc.id
      ) {
        return;
      }
      const attemptState = activeAttempt;
      const navStatus =
        failure === undefined
          ? computeNavStatus(wc)
          : (() => {
              const described = describeNavigationLoadFailure(failure);
              if (
                described.code === -3 &&
                attemptState.mainFrameStarted &&
                !attemptState.mainFrameCommitted
              ) {
                return null;
              }
              return described.code === -3 && attemptState.mainFrameCommitted
                ? computeNavStatus(wc)
                : ({
                    kind: "LoadFailed",
                    url,
                    title: wc.getTitle(),
                    ...described,
                  } satisfies PreviewNavStatus);
            })();
      // Redirects often reject the original loadURL Promise with ERR_ABORTED
      // after the requested main frame has started. That rejection is not a
      // receipt for either success or failure; keep the optimistic target
      // until the redirect chain commits or emits a main-frame load failure.
      if (navStatus === null) return;
      const updatedAt = yield* currentIso;
      const next = yield* SynchronizedRef.modify(tabsRef, (tabs) => {
        const current = tabs.get(tabId);
        if (
          !current ||
          current.webContentsId !== wc.id ||
          current.navStatus.kind !== "Loading" ||
          current.navStatus.url !== url ||
          navigationAttemptsByTab.get(tabId)?.sequence !== sequence ||
          navigationAttemptsByTab.get(tabId)?.webContentsId !== wc.id
        ) {
          return [Option.none<PreviewTabState>(), tabs] as const;
        }
        const state: PreviewTabState = { ...current, navStatus, updatedAt };
        return [
          Option.some(state),
          replaceMap(tabs, (copy) => {
            copy.set(tabId, state);
          }),
        ] as const;
      });
      if (Option.isNone(next)) {
        const current = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
        if (
          navigationAttemptsByTab.get(tabId)?.sequence === sequence &&
          navigationAttemptsByTab.get(tabId)?.webContentsId === wc.id &&
          (!current ||
            (current.webContentsId === wc.id &&
              (current.navStatus.kind !== "Loading" || current.navStatus.url !== url)))
        ) {
          navigationAttemptsByTab.delete(tabId);
        }
        return;
      }
      navigationAttemptsByTab.delete(tabId);
      yield* emit(tabId, next.value);
      if (failure !== undefined) {
        yield* Effect.logWarning("Desktop preview navigation did not complete.", {
          tabId,
          webContentsId: wc.id,
          url,
          cause: failure,
        });
      }
    },
  );

  const dispatchNavigation = Effect.fn("PreviewManager.dispatchNavigation")(function* (
    tabId: string,
    wc: Electron.WebContents,
    url: string,
    sequence: number,
  ) {
    const dispatched = yield* Effect.exit(
      attempt({ operation: "navigate.dispatchLoadURL", tabId, webContentsId: wc.id }, () =>
        wc.loadURL(url),
      ),
    );
    if (Exit.isFailure(dispatched)) {
      const failure = Option.getOrThrow(Cause.findErrorOption(dispatched.cause));
      yield* settleDispatchedNavigation(tabId, wc, url, sequence, failure);
      return;
    }
    const load = dispatched.value;
    runFork(
      whileWebContentsAvailable(
        tabId,
        wc,
        attemptPromise({ operation: "navigate.loadURL", tabId, webContentsId: wc.id }, () => load),
      ).pipe(
        Effect.matchEffect({
          onFailure: (failure) =>
            failure._tag === "PreviewOperationError"
              ? settleDispatchedNavigation(tabId, wc, url, sequence, failure)
              : Effect.void,
          onSuccess: () => settleDispatchedNavigation(tabId, wc, url, sequence),
        }),
        Effect.catchCause((cause) =>
          Effect.logError("Desktop preview navigation watcher failed.", {
            tabId,
            webContentsId: wc.id,
            url,
            cause,
          }),
        ),
      ),
    );
  });

  const createTabUnlocked = Effect.fn("PreviewManager.createTabUnlocked")(function* (
    tabId: string,
  ) {
    const updatedAt = yield* currentIso;
    const result = yield* SynchronizedRef.modify(
      tabsRef,
      (
        tabs,
      ): readonly [
        { readonly state: PreviewTabState; readonly created: boolean },
        ReadonlyMap<string, PreviewTabState>,
      ] => {
        const existing = tabs.get(tabId);
        if (existing) return [{ state: existing, created: false }, tabs] as const;
        const initial: PreviewTabState = {
          tabId,
          webContentsId: null,
          snapshotStageId: null,
          navStatus: { kind: "Idle" },
          canGoBack: false,
          canGoForward: false,
          zoomFactor: DEFAULT_ZOOM_FACTOR,
          pictureInPicture: false,
          colorScheme: "system",
          controller: "none",
          agentActive: false,
          downloads: [],
          pendingDownloadApprovals: [],
          accountPrompts: [],
          updatedAt,
        };
        return [
          { state: initial, created: true },
          replaceMap(tabs, (copy) => {
            copy.set(tabId, initial);
          }),
        ] as const;
      },
    );
    if (result.created) {
      tabLifecycleGenerations.set(tabId, (tabLifecycleGenerations.get(tabId) ?? 0) + 1);
    }
    yield* emit(tabId, result.state);
    return result.state;
  });

  const createTab = Effect.fn("PreviewManager.createTab")(function* (tabId: string) {
    return yield* withTabLifecycleLock(tabId, createTabUnlocked(tabId));
  });

  const closeTabUnlocked = Effect.fn("PreviewManager.closeTabUnlocked")(function* (tabId: string) {
    const initial = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
    if (!initial) return;
    navigationAttemptsByTab.delete(tabId);
    // The card asking about a held download lives on this tab, so closing it
    // would leave a question nobody can answer and staged bytes nothing will
    // ever move or remove. Closing the tab is a refusal.
    for (const held of initial.pendingDownloadApprovals) {
      yield* browserSession.answerDownloadApproval(held.id, "deny");
    }
    invalidatePlaywrightExecutionContext(tabId, initial.webContentsId ?? undefined);
    if (initial.webContentsId != null) {
      yield* markWebContentsUnavailable(initial.webContentsId);
    }
    yield* Effect.all(
      [
        cancelPickElement(tabId),
        closePictureInPicture(tabId),
        closePopupWindowsForTab(tabId),
        stopFrameCapture(tabId, "recording"),
      ],
      {
        concurrency: 4,
        discard: true,
      },
    );
    const tab = yield* SynchronizedRef.modify(tabsRef, (tabs) => {
      const current = tabs.get(tabId);
      if (!current) return [Option.none<PreviewTabState>(), tabs] as const;
      return [
        Option.some(current),
        replaceMap(tabs, (copy) => {
          copy.delete(tabId);
        }),
      ] as const;
    });
    if (Option.isNone(tab)) return;
    const closedTab = tab.value;
    if (closedTab.webContentsId != null) {
      yield* Effect.all(
        [
          detachControlSession(closedTab.webContentsId),
          detachListeners(closedTab.webContentsId),
          clearWebContentsDiagnostics(closedTab.webContentsId),
        ],
        { concurrency: 2, discard: true },
      );
    }
    activityLeases.clearTab(tabId);
    filledSecretsByTab.delete(tabId);
    yield* cancelTabDiagnosticsPublish(tabId);
    for (const listener of signInListeners) listener({ kind: "tab-closed", tabId });
    remoteFrameSessions.get(tabId)?.pacer?.dispose();
    remoteFrameSessions.delete(tabId);
    yield* recordActivityLeaseMetrics();
    const updatedAt = yield* currentIso;
    const closed: PreviewTabState = {
      ...closedTab,
      webContentsId: null,
      snapshotStageId: null,
      navStatus: { kind: "Idle" },
      canGoBack: false,
      canGoForward: false,
      zoomFactor: DEFAULT_ZOOM_FACTOR,
      pictureInPicture: false,
      colorScheme: "system",
      controller: "none",
      agentActive: false,
      downloads: [],
      pendingDownloadApprovals: [],
      accountPrompts: [],
      devToolsOpen: false,
      consoleEntries: [],
      networkEntries: [],
      updatedAt,
    };
    yield* emit(tabId, closed);
  });

  const closeTab = Effect.fn("PreviewManager.closeTab")(function* (tabId: string) {
    const claimed = yield* Ref.modify(closingTabIdsRef, (closingTabIds) => {
      if (closingTabIds.has(tabId)) return [false, closingTabIds] as const;
      return [true, new Set([...closingTabIds, tabId])] as const;
    });
    if (!claimed) return;
    return yield* withTabLifecycleLock(tabId, closeTabUnlocked(tabId)).pipe(
      Effect.ensuring(
        Ref.update(closingTabIdsRef, (closingTabIds) => {
          if (!closingTabIds.has(tabId)) return closingTabIds;
          const next = new Set(closingTabIds);
          next.delete(tabId);
          return next;
        }),
      ),
    );
  });

  const registerWebviewUnlocked = Effect.fn("PreviewManager.registerWebviewUnlocked")(function* (
    tabId: string,
    webContentsId: number,
    expectedGeneration: number | undefined,
  ) {
    browserSession.noteGuestThread(webContentsId, threadIdOfRuntimeTab(tabId));
    const tab = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
    if (
      !tab ||
      tabLifecycleGenerations.get(tabId) !== expectedGeneration ||
      (yield* Ref.get(closingTabIdsRef)).has(tabId)
    ) {
      return yield* new PreviewTabNotFoundError({ tabId });
    }
    const wc = webContents.fromId(webContentsId);
    const mainWindow = yield* Ref.get(mainWindowRef);
    if (
      !wc ||
      wc.isDestroyed() ||
      wc.getType() !== "webview" ||
      (Option.isSome(mainWindow) && wc.hostWebContents !== mainWindow.value.webContents)
    ) {
      return yield* new PreviewWebContentsNotFoundError({ tabId, webContentsId });
    }
    // Which cookie jar a guest actually attached to. The partition handed out
    // by `getConfig` is only a request; this is what Chromium gave the guest,
    // and a mismatch is what "the agent sees a logged-out page" looks like.
    yield* Effect.logInfo("Preview guest attached to a browser session.", {
      tabId,
      webContentsId,
      // Read defensively: this is diagnostics, and a guest whose session is
      // not introspectable is not a reason to fail the attach it describes.
      storagePath: wc.session?.storagePath ?? null,
      isPersistent: wc.session?.isPersistent?.() ?? null,
    });
    const attached = yield* Ref.get(attachedRef);
    const annotationTheme = yield* Ref.get(annotationThemeRef);
    if (tab.webContentsId === webContentsId && attached.has(webContentsId)) {
      const zoomFactor = yield* attempt(
        { operation: "registerWebview.getZoomFactor", tabId, webContentsId },
        () => wc.getZoomFactor(),
      );
      yield* update(tabId, { zoomFactor });
      yield* attempt({ operation: "registerWebview.sendTheme", tabId, webContentsId }, () =>
        wc.send(ANNOTATION_THEME_CHANNEL, annotationTheme),
      );
      const activation = yield* Effect.exit(activateAutomationForegroundIfActiveForTab(tabId, wc));
      if (Exit.isFailure(activation) && !isAutomationDebuggerOwnershipConflict(activation.cause)) {
        return yield* Effect.failCause(activation.cause);
      }
      return;
    }
    const replacedWebContentsId =
      tab.webContentsId != null && tab.webContentsId !== webContentsId ? tab.webContentsId : null;
    if (replacedWebContentsId !== null) {
      // A child belongs to its opener. If React replaces that opener after a
      // renderer crash or remount, keeping the old child would leave a visible
      // but disconnected authentication window and route remote input into it.
      yield* closePopupWindowsForTab(tabId);
    }
    const currentTab = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
    if (
      !currentTab ||
      tabLifecycleGenerations.get(tabId) !== expectedGeneration ||
      (yield* Ref.get(closingTabIdsRef)).has(tabId)
    ) {
      return yield* new PreviewTabNotFoundError({ tabId });
    }
    const zoomFactor =
      replacedWebContentsId !== null
        ? yield* attempt(
            { operation: "registerWebview.restoreZoomFactor", tabId, webContentsId },
            () => {
              wc.setZoomFactor(currentTab.zoomFactor);
              return currentTab.zoomFactor;
            },
          )
        : yield* attempt({ operation: "registerWebview.getZoomFactor", tabId, webContentsId }, () =>
            wc.getZoomFactor(),
          );
    yield* attachListeners(tabId, wc);
    if (wc.isDestroyed()) {
      yield* detachListeners(webContentsId);
      return yield* new PreviewWebContentsNotFoundError({ tabId, webContentsId });
    }
    const registeredAt = yield* currentIso;
    const registrationBarrier = yield* automationForegroundMutationMutex.withPermit(
      Effect.gen(function* () {
        const registered = yield* SynchronizedRef.modifyEffect(tabsRef, (tabs) =>
          Effect.gen(function* () {
            const current = tabs.get(tabId);
            if (
              !current ||
              tabLifecycleGenerations.get(tabId) !== expectedGeneration ||
              (yield* Ref.get(closingTabIdsRef)).has(tabId) ||
              wc.isDestroyed()
            ) {
              return [
                Option.none<{
                  readonly state: PreviewTabState;
                  readonly pendingUrl: string | null;
                }>(),
                tabs,
              ] as const;
            }
            const pendingUrl = current.navStatus.kind === "Loading" ? current.navStatus.url : null;
            const next: PreviewTabState = {
              ...current,
              webContentsId,
              snapshotStageId: replacedWebContentsId === null ? current.snapshotStageId : null,
              controller: replacedWebContentsId === null ? current.controller : "none",
              navStatus: pendingUrl === null ? computeNavStatus(wc) : current.navStatus,
              canGoBack: wc.navigationHistory.canGoBack(),
              canGoForward: wc.navigationHistory.canGoForward(),
              zoomFactor,
              devToolsOpen:
                typeof wc.isDevToolsOpened === "function" ? wc.isDevToolsOpened() : false,
              ...(replacedWebContentsId !== null ? { consoleEntries: [], networkEntries: [] } : {}),
              updatedAt: registeredAt,
            };
            return [
              Option.some({
                state: next,
                pendingUrl,
              }),
              replaceMap(tabs, (copy) => {
                copy.set(tabId, next);
              }),
            ] as const;
          }),
        );
        if (Option.isSome(registered) && replacedWebContentsId !== null) {
          // Publish the successor before retiring its predecessor. If the new
          // guest dies during the publication check, the old guest remains
          // authoritative and attached instead of leaving the tab stranded.
          // Both operations stay inside the foreground mutation barrier, so a
          // fleet renewal cannot re-activate the predecessor between them.
          invalidatePlaywrightExecutionContext(tabId, replacedWebContentsId);
          automationForegroundWebContentsIds.delete(replacedWebContentsId);
          yield* cancelTabDiagnosticsPublish(tabId);
          yield* markWebContentsUnavailable(replacedWebContentsId);
          yield* Effect.all(
            [
              detachControlSession(replacedWebContentsId),
              detachListeners(replacedWebContentsId),
              clearWebContentsDiagnostics(replacedWebContentsId),
              cancelPickElement(tabId),
            ],
            { concurrency: 4, discard: true },
          );
        }
        const activation =
          Option.isSome(registered) && mutable.automationForegroundActive
            ? yield* Effect.exit(
                Effect.gen(function* () {
                  // Publishing and foregrounding are one closed registration
                  // barrier: a renewal either sees this guest in its fleet
                  // snapshot, or this registration itself activates it before
                  // the barrier opens.
                  yield* activateAutomationForegroundForTab(tabId, wc);
                  yield* recordActivityLeaseMetrics();
                }),
              )
            : Exit.void;
        // A guest mounted again after its page loaded sees no navigation.
        if (Option.isSome(registered)) runFork(syncPasskeysForGuest(tabId, wc, wc.getURL()));
        return { activation, registration: registered };
      }),
    );
    const { activation, registration } = registrationBarrier;
    if (Option.isNone(registration)) {
      yield* Effect.all(
        [
          detachControlSession(webContentsId),
          detachListeners(webContentsId),
          clearWebContentsDiagnostics(webContentsId),
        ],
        {
          concurrency: 3,
          discard: true,
        },
      );
      return yield* new PreviewTabNotFoundError({ tabId });
    }
    const { state: registered, pendingUrl } = registration.value;
    runFork(restoreControlSession(tabId, wc));
    yield* emit(tabId, registered);
    // A replaced guest takes over a remote viewer's screencast and stage.
    if (remoteFrameSessions.has(tabId)) runFork(refreshRemoteFrame(tabId).pipe(Effect.ignore));
    yield* attempt({ operation: "registerWebview.sendTheme", tabId, webContentsId }, () =>
      wc.send(ANNOTATION_THEME_CHANNEL, annotationTheme),
    );
    if (activityLeases.has(tabId, PreviewActivityConsumer.Ui)) {
      yield* attempt(
        { operation: "registerWebview.invalidatePresentedGuest", tabId, webContentsId },
        () => wc.invalidate(),
      ).pipe(Effect.ignore);
    }
    const latestNavStatus = (yield* SynchronizedRef.get(tabsRef)).get(tabId)?.navStatus;
    if (pendingUrl && latestNavStatus?.kind === "Loading" && latestNavStatus.url === pendingUrl) {
      const sequence =
        navigationAttemptsByTab.get(tabId)?.sequence ?? (yield* nextCounter(navigationSequenceRef));
      navigationAttemptsByTab.set(tabId, {
        sequence,
        url: pendingUrl,
        webContentsId: wc.id,
        mainFrameStarted: false,
        mainFrameCommitted: false,
      });
      if (wc.getURL() === pendingUrl) {
        const reload = yield* Effect.exit(
          attempt(
            { operation: "registerWebview.reloadPendingUrl", tabId, webContentsId: wc.id },
            () => wc.reload(),
          ),
        );
        if (Exit.isFailure(reload)) {
          yield* settleDispatchedNavigation(
            tabId,
            wc,
            pendingUrl,
            sequence,
            Option.getOrThrow(Cause.findErrorOption(reload.cause)),
          );
        }
      } else {
        runFork(dispatchNavigation(tabId, wc, pendingUrl, sequence));
      }
    }
    if (Exit.isFailure(activation) && !isAutomationDebuggerOwnershipConflict(activation.cause)) {
      // Registration is already coherently published (and pending navigation
      // has been dispatched), but genuine activation failures must still fail
      // closed so an MCP operation cannot continue with a partially
      // foregrounded fleet. Debugger ownership only makes this tab unavailable.
      return yield* Effect.failCause(activation.cause);
    }
  });

  const registerWebview = Effect.fn("PreviewManager.registerWebview")(function* (
    tabId: string,
    webContentsId: number,
  ) {
    const expectedGeneration = tabLifecycleGenerations.get(tabId);
    return yield* withTabLifecycleLock(
      tabId,
      registerWebviewUnlocked(tabId, webContentsId, expectedGeneration),
    );
  });

  /**
   * Keys follow the panel: when a tab stops being presented while its guest
   * still holds focus, give focus back to the app so typing cannot land in a
   * page nobody can see.
   */
  const restoreAppFocusFromHiddenGuest = Effect.fn("PreviewManager.restoreAppFocusFromHiddenGuest")(
    function* (tabId: string) {
      if (!mutable.mainWindowFocused || activityLeases.holds(tabId, "ui:visible-surface")) return;
      const tab = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
      const focused = yield* attempt(
        {
          operation: "setUiActivity.getFocusedWebContents",
          tabId,
          ...(tab?.webContentsId != null ? { webContentsId: tab.webContentsId } : {}),
        },
        () => webContents.getFocusedWebContents(),
      ).pipe(Effect.orElseSucceed(() => null));
      if (!focused || focused.id !== tab?.webContentsId) return;
      mutable.userFocusIntent = { kind: "app" };
      const mainWindow = yield* Ref.get(mainWindowRef);
      if (Option.isSome(mainWindow) && !mainWindow.value.webContents.isDestroyed()) {
        yield* attempt(
          {
            operation: "setUiActivity.restoreAppFocus",
            tabId,
            webContentsId: focused.id,
          },
          () => mainWindow.value.webContents.focus(),
        ).pipe(Effect.ignore);
      }
    },
  );

  const setUiActivity = Effect.fn("PreviewManager.setUiActivity")(function* (
    tabId: string,
    leaseId: string,
    active: boolean,
  ) {
    const stableLeaseId = `ui:${leaseId}`;
    if (active) {
      const tab = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
      if (!tab) {
        return yield* new PreviewTabNotFoundError({ tabId });
      }
      const leaseAcquired = activityLeases.acquire(
        tabId,
        stableLeaseId,
        PreviewActivityConsumer.Ui,
      );
      if (leaseId.startsWith("snapshot-stage:")) {
        const stageId = leaseId.slice("snapshot-stage:".length);
        const latestTab = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
        const request = (yield* Ref.get(snapshotStageRequestsRef)).get(stageId);
        if (latestTab?.snapshotStageId !== stageId || request?.tabId !== tabId) {
          // A renderer receipt can arrive after the stage timed out and its
          // cleanup released the lease. Reject that stale generation so it
          // cannot resurrect a permanent Ui lease for a background guest.
          activityLeases.release(tabId, stableLeaseId);
          yield* recordActivityLeaseMetrics();
          return;
        }
        yield* Deferred.succeed(request.ready, undefined);
      }
      if (leaseId === "visible-surface" && leaseAcquired && tab.webContentsId !== null) {
        const wc = webContents.fromId(tab.webContentsId);
        if (wc && !wc.isDestroyed()) {
          // A guest can finish navigation while its thread is backgrounded,
          // leaving Chromium's last presented frame from the previous page.
          // The URL and live DOM are already current in that state, but the
          // user (and a native screenshot) still sees the old pixels until a
          // reload happens to schedule another paint. Invalidating on the
          // hidden-to-presented transition makes the live surface catch up
          // without reloading it or disturbing its authenticated JS state.
          yield* attempt(
            {
              operation: "setUiActivity.invalidatePresentedGuest",
              tabId,
              webContentsId: wc.id,
            },
            () => wc.invalidate(),
          ).pipe(Effect.ignore);
        }
      }
    } else {
      activityLeases.release(tabId, stableLeaseId);
      if (leaseId === "visible-surface") {
        const click = mutable.lastUserGuestClick;
        const settleMs =
          click?.tabId === tabId
            ? click.atMs + GUEST_CLICK_SURFACE_SETTLE_MS - (yield* currentMillis)
            : 0;
        if (settleMs > 0) {
          // Most likely the click's own focus handoff flickering the panel.
          // Look again once the renderer has settled; a newer click is the
          // user choosing again, so it leaves the keyboard where it put it.
          yield* Effect.forkIn(
            Effect.sleep(settleMs).pipe(
              Effect.andThen(
                Effect.suspend(() =>
                  mutable.lastUserGuestClick === click
                    ? restoreAppFocusFromHiddenGuest(tabId)
                    : Effect.void,
                ),
              ),
            ),
            parentScope,
          );
        } else {
          yield* restoreAppFocusFromHiddenGuest(tabId);
        }
      }
    }
    yield* recordActivityLeaseMetrics();
  });

  const navigate = Effect.fn("PreviewManager.navigate")(function* (tabId: string, rawUrl: string) {
    const url = yield* attempt({ operation: "navigate.normalizeUrl", tabId }, () =>
      normalizePreviewUrl(rawUrl),
    );
    const sequence = yield* nextCounter(navigationSequenceRef);
    const updatedAt = yield* currentIso;
    const pending = yield* SynchronizedRef.modify(tabsRef, (tabs) => {
      const current = tabs.get(tabId);
      const next: PreviewTabState = {
        tabId,
        webContentsId: current?.webContentsId ?? null,
        snapshotStageId: current?.snapshotStageId ?? null,
        navStatus: {
          kind: "Loading",
          url,
          title: current?.navStatus.kind === "Idle" || !current ? "" : current.navStatus.title,
        },
        canGoBack: current?.canGoBack ?? false,
        canGoForward: current?.canGoForward ?? false,
        zoomFactor: current?.zoomFactor ?? DEFAULT_ZOOM_FACTOR,
        pictureInPicture: current?.pictureInPicture ?? false,
        colorScheme: current?.colorScheme ?? "system",
        controller: current?.controller ?? "none",
        agentActive: current?.agentActive ?? false,
        downloads: current?.downloads ?? [],
        pendingDownloadApprovals: current?.pendingDownloadApprovals ?? [],
        accountPrompts: current?.accountPrompts ?? [],
        updatedAt,
      };
      return [
        next,
        replaceMap(tabs, (copy) => {
          copy.set(tabId, next);
        }),
      ] as const;
    });
    navigationAttemptsByTab.set(tabId, {
      sequence,
      url,
      webContentsId: pending.webContentsId,
      mainFrameStarted: false,
      mainFrameCommitted: false,
    });
    yield* emit(tabId, pending);
    if (pending.webContentsId == null) return;
    const wc = webContents.fromId(pending.webContentsId);
    if (!wc) {
      const detached = { ...pending, webContentsId: null };
      yield* SynchronizedRef.update(tabsRef, (tabs) =>
        tabs.get(tabId)?.webContentsId !== pending.webContentsId
          ? tabs
          : replaceMap(tabs, (copy) => {
              copy.set(tabId, detached);
            }),
      );
      yield* emit(tabId, detached);
      return;
    }
    if (wc.getURL() === url) {
      const reload = yield* Effect.exit(
        attempt({ operation: "navigate.reload", tabId, webContentsId: wc.id }, () => wc.reload()),
      );
      if (Exit.isFailure(reload)) {
        yield* settleDispatchedNavigation(
          tabId,
          wc,
          url,
          sequence,
          Option.getOrThrow(Cause.findErrorOption(reload.cause)),
        );
      }
      return;
    }
    yield* dispatchNavigation(tabId, wc, url, sequence);
  });

  const withWebContents = Effect.fn("PreviewManager.withWebContents")(function* (
    operation: string,
    tabId: string,
    use: (wc: Electron.WebContents) => void,
  ) {
    const wc = yield* requireWebContents(tabId);
    yield* attempt({ operation, tabId, webContentsId: wc.id }, () => use(wc));
  });

  const goBack = (tabId: string) =>
    withWebContents("goBack", tabId, (wc) => {
      if (wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
    });
  const goForward = (tabId: string) =>
    withWebContents("goForward", tabId, (wc) => {
      if (wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward();
    });
  const refresh = (tabId: string) => withWebContents("refresh", tabId, (wc) => wc.reload());
  const hardReload = (tabId: string) =>
    withWebContents("hardReload", tabId, (wc) => wc.reloadIgnoringCache());

  const openDevTools = Effect.fn("PreviewManager.openDevTools")(function* (tabId: string) {
    const wc = yield* requireWebContents(tabId);
    if (wc.isDevToolsOpened()) {
      yield* attempt({ operation: "openDevTools.focus", tabId, webContentsId: wc.id }, () =>
        wc.devToolsWebContents?.focus(),
      );
      return;
    }
    automationForegroundWebContentsIds.delete(wc.id);
    yield* detachControlSession(wc.id);
    yield* attempt({ operation: "openDevTools", tabId, webContentsId: wc.id }, () => {
      wc.once("devtools-closed", () => {
        if (wc.isDestroyed()) return;
        runFork(
          activateAutomationForegroundIfActiveForTab(tabId, wc).pipe(
            Effect.andThen(restoreControlSession(tabId, wc)),
            Effect.andThen(syncPasskeysForGuest(tabId, wc, wc.getURL())),
            Effect.ignore,
          ),
        );
      });
      wc.openDevTools({ mode: "detach" });
    });
    yield* update(tabId, { devToolsOpen: true });
  });

  const toggleDevTools = Effect.fn("PreviewManager.toggleDevTools")(function* (tabId: string) {
    const wc = yield* requireWebContents(tabId);
    const currentlyOpen = yield* attempt(
      { operation: "toggleDevTools.isOpen", tabId, webContentsId: wc.id },
      () => wc.isDevToolsOpened(),
    );
    if (currentlyOpen) {
      yield* attempt({ operation: "toggleDevTools.close", tabId, webContentsId: wc.id }, () =>
        wc.closeDevTools(),
      );
      yield* update(tabId, { devToolsOpen: false });
      return;
    }
    yield* openDevTools(tabId);
  });

  const clearDiagnostics = Effect.fn("PreviewManager.clearDiagnostics")(function* (tabId: string) {
    yield* cancelTabDiagnosticsPublish(tabId);
    const updatedAt = yield* currentIso;
    const next = yield* SynchronizedRef.modifyEffect(tabsRef, (tabs) =>
      Effect.gen(function* () {
        const current = tabs.get(tabId);
        if (!current) return [Option.none<PreviewTabState>(), tabs] as const;
        if (current.webContentsId !== null) {
          const targetWebContentsId = current.webContentsId;
          yield* Ref.update(diagnosticsRef, (diagnostics) => {
            const existing = diagnostics.get(targetWebContentsId);
            if (!existing) return diagnostics;
            return replaceMap(diagnostics, (copy) => {
              copy.set(targetWebContentsId, {
                ...existing,
                consoleEntries: [],
                networkEntries: [],
                liveNetworkEntries: [],
              });
            });
          });
        }
        const state: PreviewTabState = {
          ...current,
          consoleEntries: [],
          networkEntries: [],
          updatedAt,
        };
        return [
          Option.some(state),
          replaceMap(tabs, (copy) => {
            copy.set(tabId, state);
          }),
        ] as const;
      }),
    );
    if (Option.isSome(next)) yield* emit(tabId, next.value);
  });

  const setAnnotationTheme = Effect.fn("PreviewManager.setAnnotationTheme")(function* (
    theme: DesktopPreviewAnnotationTheme,
  ) {
    yield* Ref.set(annotationThemeRef, theme);
    const tabs = yield* SynchronizedRef.get(tabsRef);
    yield* Effect.forEach(
      tabs.values(),
      (tab) => {
        if (tab.webContentsId == null) return Effect.void;
        const wc = webContents.fromId(tab.webContentsId);
        return !wc || wc.isDestroyed()
          ? Effect.void
          : attempt(
              {
                operation: "setAnnotationTheme",
                tabId: tab.tabId,
                webContentsId: tab.webContentsId,
              },
              () => wc.send(ANNOTATION_THEME_CHANNEL, theme),
            ).pipe(Effect.ignore);
      },
      { discard: true },
    );
  });

  const pickElement = Effect.fn("PreviewManager.pickElement")(function* (tabId: string) {
    const wc = yield* requireWebContents(tabId);
    yield* cancelPickElement(tabId);
    const annotationTheme = yield* Ref.get(annotationThemeRef);
    return yield* Effect.callback<PreviewAnnotationPayload | null, PreviewManagerError>(
      (resume) => {
        const cleanup = Effect.fn("PreviewManager.cleanupPickElement")(function* () {
          yield* attempt({ operation: "pickElement.cleanup", tabId, webContentsId: wc.id }, () => {
            wc.ipc.removeListener(ELEMENT_PICKED_CHANNEL, onMessage);
            wc.off("destroyed", onDestroyed);
            wc.off("did-start-navigation", onNavigated);
          }).pipe(Effect.ignore);
          yield* Ref.update(pickSessionsRef, (sessions) =>
            replaceMap(sessions, (copy) => {
              copy.delete(tabId);
            }),
          );
        });
        const settlePick = Effect.fn("PreviewManager.settlePickElement")(function* (
          payload: PreviewAnnotationPayload | null,
        ) {
          const active = (yield* Ref.get(pickSessionsRef)).get(tabId);
          if (!active || active.cancel !== cancel) return;
          yield* cleanup();
          resume(Effect.succeed(payload));
        });
        const settle = (payload: PreviewAnnotationPayload | null) => {
          runFork(settlePick(payload));
        };
        const cancelPickSession = Effect.fn("PreviewManager.cancelPickSession")(function* () {
          yield* cleanup();
          const tabs = yield* SynchronizedRef.get(tabsRef);
          const activeTab = tabs.get(tabId);
          if (activeTab?.webContentsId != null) {
            const activeWc = webContents.fromId(activeTab.webContentsId);
            if (activeWc && !activeWc.isDestroyed()) {
              yield* attempt(
                {
                  operation: "cancelPickElement",
                  tabId,
                  webContentsId: activeWc.id,
                },
                () => activeWc.send(CANCEL_PICK_CHANNEL),
              ).pipe(Effect.ignore);
            }
          }
          resume(Effect.succeed(null));
        });
        const cancel = cancelPickSession();
        const onMessage = (_event: Electron.IpcMainEvent, ...args: unknown[]): void => {
          const payload = args[0];
          if (!isPreviewAnnotationPayload(payload)) {
            settle(null);
            return;
          }
          const cropRect = normalizeCaptureRect(args[1]);
          runFork(
            captureAnnotationScreenshot(tabId, wc, cropRect).pipe(
              Effect.matchEffect({
                onFailure: () => Effect.sync(() => settle(payload)),
                onSuccess: (screenshot) => Effect.sync(() => settle({ ...payload, screenshot })),
              }),
              Effect.ensuring(
                attempt(
                  { operation: "pickElement.captureComplete", tabId, webContentsId: wc.id },
                  () => {
                    if (!wc.isDestroyed()) wc.send(ANNOTATION_CAPTURED_CHANNEL);
                  },
                ).pipe(Effect.ignore),
              ),
            ),
          );
        };
        const onDestroyed = () => settle(null);
        const onNavigated = (
          event: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>,
        ) => {
          if (event.isMainFrame) settle(null);
        };
        const registerPickElement = Effect.fn("PreviewManager.registerPickElement")(function* () {
          yield* attempt({ operation: "pickElement.register", tabId, webContentsId: wc.id }, () => {
            wc.ipc.on(ELEMENT_PICKED_CHANNEL, onMessage);
            wc.once("destroyed", onDestroyed);
            wc.on("did-start-navigation", onNavigated);
            if (!wc.isFocused()) wc.focus();
            wc.send(START_PICK_CHANNEL, annotationTheme);
          });
          yield* Ref.update(pickSessionsRef, (sessions) =>
            replaceMap(sessions, (copy) => {
              copy.set(tabId, { cancel });
            }),
          );
        });
        runFork(
          registerPickElement().pipe(
            Effect.catch((error: PreviewManagerError) => {
              resume(Effect.fail(error));
              return cleanup();
            }),
          ),
        );
        return cancel;
      },
    );
  });

  const applyZoom = Effect.fn("PreviewManager.applyZoom")(function* (
    tabId: string,
    transform: (current: number) => number,
  ) {
    const tab = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
    if (!tab) return;
    const next = transform(tab.zoomFactor);
    if (Math.abs(next - tab.zoomFactor) < ZOOM_EPSILON) return;
    if (tab.webContentsId != null) {
      const wc = webContents.fromId(tab.webContentsId);
      if (wc && !wc.isDestroyed()) {
        yield* attempt({ operation: "applyZoom", tabId, webContentsId: wc.id }, () =>
          wc.setZoomFactor(next),
        );
      }
    }
    yield* update(tabId, { zoomFactor: next });
  });

  return {
    createTab,
    closeTab,
    registerWebview,
    setUiActivity,
    navigate,
    goBack,
    goForward,
    refresh,
    hardReload,
    openDevTools,
    toggleDevTools,
    clearDiagnostics,
    setAnnotationTheme,
    pickElement,
    applyZoom,
  };
}

export type PreviewTabLifecycleOperations = ReturnType<typeof makePreviewTabLifecycleOperations>;
