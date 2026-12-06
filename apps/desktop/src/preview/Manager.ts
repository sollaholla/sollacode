/**
 * Desktop side of the in-app browser preview.
 *
 * Hosts per-tab Chromium WebContents references (the actual <webview>
 * elements live in the renderer; we only attach listeners and forward state
 * here). Single layer-scoped browser session partition.
 */
import type {
  DesktopPreviewAnnotationTheme,
  DesktopPreviewColorScheme,
  DesktopPreviewVideoSource,
  PreviewAnnotationPayload,
  DesktopPreviewRecordingArtifact,
  DesktopPreviewScreenshotArtifact,
  DesktopPreviewAutomationStatus,
  PreviewAccountEvent,
  PreviewAccountPrompt,
  PreviewAutomationWaitForDownloadResult,
  PreviewAutomationClickInput,
  PreviewAutomationContextMenuInput,
  PreviewAutomationContextMenuResult,
  PreviewAutomationDragInput,
  PreviewAutomationEvaluateInput,
  PreviewAutomationPressInput,
  PreviewAutomationScrollInput,
  PreviewAutomationSnapshot,
  PreviewAutomationTypeInput,
  PreviewAutomationSelectOptionInput,
  PreviewAutomationSelectOptionResult,
  PreviewAutomationUploadInput,
  PreviewAutomationUploadResult,
  PreviewAutomationWaitForInput,
} from "@t3tools/contracts";
import { PreviewCredentialKind } from "@t3tools/contracts";
import { isPersonOnlySignInOrigin } from "@t3tools/shared/credentialRequest";
import { normalizePreviewUrl } from "@t3tools/shared/preview";
import { buildPreviewContextMenuTemplate, webSearchUrl } from "./contextMenu.ts";
import { BrowserWindow, Menu, type Session, clipboard, shell, webContents } from "electron";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as SynchronizedRef from "effect/SynchronizedRef";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { recordWindowsDesktopShutdown } from "../app/DesktopShutdownDiagnostics.ts";
import { PREVIEW_USER_INPUT_CHANNEL } from "../ipc/channels.ts";
import { PreviewActivityConsumer } from "./ActivityLeases.ts";
import type { BrowserAccountTracker } from "./browserAccounts.ts";
import type { BrowserProfileInventory } from "./browserProfiles.ts";
import { desktopPasskeyApprovalGate } from "../app/PasskeyApprovalGate.ts";
import * as BrowserSession from "./BrowserSession.ts";
import { installPasskeyAuthenticator, pickPasskeyAccount } from "./passkeyAuthenticator.ts";
import {
  ANNOTATION_CAPTURED_CHANNEL,
  ANNOTATION_THEME_CHANNEL,
  CANCEL_PICK_CHANNEL,
  ELEMENT_PICKED_CHANNEL,
  HUMAN_INPUT_CHANNEL,
  START_PICK_CHANNEL,
  VIDEO_SOURCE_CHANGED_CHANNEL,
} from "./GuestProtocol.ts";
import { isPreviewAnnotationPayload } from "./PickedElementPayload.ts";
import { previewPopupWebPreferences } from "./WebviewPreferences.ts";

import {
  PreviewTabNotFoundError,
  PreviewWebContentsNotFoundError,
  PreviewOperationError,
  isPreviewOperationError,
  PreviewAutomationDevToolsOpenError,
  PreviewAutomationDebuggerAttachedError,
  PreviewManagerError,
} from "./PreviewErrors.ts";
import {
  describeRendererUserInput,
  isDeliberateUserInputEvent,
  shouldReclaimGuestKeyForApp,
} from "./userInputDeferral.ts";
import {
  AGENT_INPUT_WINDOW_MS,
  APP_FOCUS_MARKER_ATTRIBUTE,
  AUTOMATION_FOREGROUND_IDLE_MS,
  AUTOMATION_FOREGROUND_LEASE_ID,
  AUTOMATION_SNAPSHOT_COMMAND_TIMEOUT_MS,
  BLANK_POPUP_REVEAL_MS,
  CODE_CREDENTIAL_INPUT_TYPES,
  DEFAULT_ZOOM_FACTOR,
  GUEST_CLICK_SURFACE_SETTLE_MS,
  USERNAME_CREDENTIAL_INPUT_TYPES,
  ZOOM_EPSILON,
  blankPopupDestination,
  describeNavigationLoadFailure,
  describeScreenshotFailure,
  guestWindowOpenTarget,
  interpolateDragMoves,
  isPopupOauthCallbackNavigation,
  passkeyLeaseId,
  redactFilledSecrets,
  splitFrameLocator,
  type AutomationInputOptions,
  type PreviewNavStatus,
  type PreviewTabState,
} from "./previewManagerHelpers.ts";
export * from "./PreviewErrors.ts";
export {
  PREVIEW_EDIT_TARGET_JS,
  PREVIEW_INSERT_TEXT_JS,
  PREVIEW_TYPED_TEXT_LANDED_JS,
} from "./PreviewInjectedScripts.ts";
export {
  describeRendererUserInput,
  isDeliberateUserInputEvent,
  resolveUserInputDeferral,
  shouldReclaimGuestKeyForApp,
  USER_INPUT_DEFERRAL_MS,
} from "./userInputDeferral.ts";
export {
  BLANK_POPUP_REVEAL_MS,
  CODE_CREDENTIAL_INPUT_TYPES,
  GUEST_CLICK_SURFACE_SETTLE_MS,
  USERNAME_CREDENTIAL_INPUT_TYPES,
  blankPopupDestination,
  describeScreenshotFailure,
  guestWindowOpenTarget,
  interpolateDragMoves,
  isPopupOauthCallbackNavigation,
  redactFilledSecrets,
  splitFrameLocator,
  type AutomationInputOptions,
  type PreviewNavStatus,
  type PreviewTabState,
};
export {
  buildPreviewPictureInPictureDataUrl,
  fitPictureInPictureContentSize,
  parseWebContentsConsoleMessage,
  threadIdOfRuntimeTab,
  type SignInSignal,
} from "./manager/previewHelpers.ts";
import {
  APP_FORWARDED_SHORTCUTS,
  normalizeCaptureRect,
  captureAnnotationScreenshot,
  nextZoomLevel,
  isPreviewInputSignal,
  inputSignalsMatch,
  parseWebContentsConsoleMessage,
  type AppForwardedShortcut,
  type Listener,
  type VideoSourceListener,
  type RecordingFrameListener,
  type RemoteFrameListener,
  type NewTabRequestListener,
  type PointerEventListener,
  type PreviewInputSignal,
  type PreviewLateHooks,
  type SendCommand,
  type SignInSignal,
  threadIdOfRuntimeTab,
} from "./manager/previewHelpers.ts";
import { makePreviewControlContext } from "./manager/previewControlContext.ts";
import { makePreviewMediaOperations } from "./manager/previewMediaAndPip.ts";
import { makePreviewAutomationSnapshotOperations } from "./manager/previewAutomationSnapshot.ts";
import { makePreviewAutomationActionOperations } from "./manager/previewAutomationActions.ts";

const makeNativeOperations = Effect.fn("PreviewManager.makeOperations")(function* (
  artifactDirectory: string,
  pictureInPicturePreloadPath: string,
) {
  let mediaOps: ReturnType<typeof makePreviewMediaOperations> | undefined;
  const lateHooks: PreviewLateHooks = {
    syncPasskeysForGuest: (tabId, wc, url) => syncPasskeysForGuest(tabId, wc, url),
    activateAutomationForegroundForTab: (tabId, wc) =>
      activateAutomationForegroundForTab(tabId, wc),
    refreshRemoteFrame: (tabId) => (mediaOps ? mediaOps.refreshRemoteFrame(tabId) : Effect.void),
    holdFileChoosersForAgent: (tabId, wc, send) => holdFileChoosersForAgent(tabId, wc, send),
  };

  const ctx = yield* makePreviewControlContext(artifactDirectory, lateHooks);
  const {
    environment,
    browserSession,
    passkeyVault,
    hostPlatform,
    parentScope,
    runFork,
    annotationThemeRef,
    mainWindowRef,
    tabsRef,
    attachedRef,
    popupWindowsByTab,
    popupTabByWebContentsId,
    pendingBlankPopupIds,
    listenersRef,
    videoSourceListenersRef,
    pointerEventListenersRef,
    newTabRequestListenersRef,
    recordingFrameListenersRef,
    remoteFrameListenersRef,
    remoteFrameSessions,
    pickSessionsRef,
    controlSessionsRef,
    diagnosticsRef,
    cdpDiagnosticsWebContentsIds,
    diagnosticsPublishFibers,
    lastDiagnosticsPublishMs,
    claimGuestForUserClick,
    expectedAgentInputsRef,
    synchronousAgentKeyInputs,
    agentInputWindows,
    agentFileChooserWebContentsIds,
    pendingFileChoosers,
    guestEditorFocusedTabs,
    remoteContextMenuWaiters,
    controlEpochRef,
    navigationSequenceRef,
    navigationAttemptsByTab,
    filledSecretsByTab,
    signInListeners,
    snapshotStageRequestsRef,
    activityLeases,
    noteUserInput,
    recordActivityLeaseMetrics,
    automationForegroundMutationMutex,
    passkeyGuestTabs,
    passkeyPickerSessions,
    automationForegroundWebContentsIds,
    closingTabIdsRef,
    tabLifecycleGenerations,
    attempt,
    attemptPromise,
    attemptPromiseWithin,
    currentIso,
    inputClock,
    currentMillis,
    nextCounter,
    replaceMap,
    invalidatePlaywrightExecutionContext,
    withTabLifecycleLock,
    stopFrameCapture,
    emitVideoSourceChanged,
    emit,
    emitNewTabRequest,
    update,
    currentPopupForTab,
    raisePopupWindow,
    currentWebContentsForTab,
    isCurrentWebContentsForTab,
    installSelectMenus,
    recheckSignInPage,
    installSignInListeners,
    fillPasswordForPerson,
    requireWebContents,
    ensureCurrentWebContents,
    whileWebContentsAvailable,
    markWebContentsUnavailable,
    cancelTabDiagnosticsPublish,
    appendLiveConsoleEntry,
    detachControlSession,
    clearWebContentsDiagnostics,
    hasControlActivity,
    detachControlSessionIfIdle,
    ensureControlSession,
    isAutomationDebuggerOwnershipConflict,
    cancelPickElement,
    detachListeners,
    handleWebContentsDestroyed,
    detachPopupWindow,
    closePopupWindowsForTab,
    mutable,
    answerDownloadApproval,
  } = ctx;

  const closePictureInPicture = (tabId: string) =>
    mediaOps ? mediaOps.closePictureInPicture(tabId) : Effect.void;
  const closeAllPictureInPicture = () =>
    mediaOps ? mediaOps.closeAllPictureInPicture() : Effect.void;
  const refreshRemoteFrame = (tabId: string) =>
    mediaOps ? mediaOps.refreshRemoteFrame(tabId) : Effect.void;

  const attachPopupWindow = Effect.fn("PreviewManager.attachPopupWindow")(function* (
    tabId: string,
    sourceWebContentsId: number,
    window: BrowserWindow,
    blankHandoff = false,
  ) {
    const popupWebContents = window.webContents;
    if (window.isDestroyed() || popupWebContents.isDestroyed()) return;
    const tab = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
    if (
      !tab ||
      (yield* Ref.get(closingTabIdsRef)).has(tabId) ||
      (currentPopupForTab(tabId)?.webContents.id !== sourceWebContentsId &&
        tab.webContentsId !== sourceWebContentsId)
    ) {
      yield* attempt(
        { operation: "closeOrphanedPopupWindow", tabId, webContentsId: popupWebContents.id },
        () => {
          if (window.isDestroyed()) return;
          recordWindowsDesktopShutdown(environment, {
            event: "preview-popup-close-requested",
            windowId: window.id,
            source: "orphan-cleanup",
          });
          window.close();
        },
      ).pipe(Effect.ignore);
      return;
    }
    if (popupTabByWebContentsId.has(popupWebContents.id)) return;

    const scope = yield* Scope.fork(parentScope, "sequential");
    const unavailable = yield* Deferred.make<void>();
    let active = true;
    let humanInputGeneration = 0;
    let oauthCallbackPrepared = false;
    // A blank window opens hidden (see guestWindowOpenTarget) and its page's
    // first navigation decides what it becomes. A web page turns into a
    // preview tab, and the hidden window closes before its request goes out,
    // so a one-use signed link is only ever loaded once. A sign-in page,
    // content written straight into the window, or a long wait shows it.
    let blankHandoffPending = blankHandoff;
    const settleBlankHandoff = (): void => {
      blankHandoffPending = false;
      pendingBlankPopupIds.delete(popupWebContents.id);
    };
    const revealBlankPopup = (): void => {
      if (!blankHandoffPending) return;
      settleBlankHandoff();
      if (!active || window.isDestroyed()) return;
      if (mutable.mainWindowFocused) window.show();
      else window.showInactive();
      runFork(update(tabId, {}));
    };
    // A real timer tick (sleep(0) only yields), so the navigation callback
    // that asked for it has returned to Chromium first.
    const afterNavigationCallback = (action: () => void) =>
      runFork(Effect.sleep("1 millis").pipe(Effect.andThen(Effect.sync(action))));
    const handOffBlankPopup = (url: string, cancel: () => void): boolean => {
      if (!blankHandoffPending || !active) return false;
      if (blankPopupDestination(url) === "window") {
        revealBlankPopup();
        return false;
      }
      settleBlankHandoff();
      cancel();
      runFork(emitNewTabRequest({ sourceTabId: tabId, url }));
      // Never destroy the window from inside its own navigation callback:
      // Chromium keeps using it after the listener returns, and closing it
      // there crashed the app (0.1.775). Close it on a later task instead.
      afterNavigationCallback(() => {
        if (!window.isDestroyed()) window.close();
      });
      return true;
    };
    const blankNavigationStarted = (
      details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>,
    ): void => {
      if (!blankHandoffPending || details.isSameDocument) return;
      // A frame loading inside the blank window means the page wrote content
      // into it (an iframe preview); that window is the content, so show it.
      if (!details.isMainFrame) {
        revealBlankPopup();
        return;
      }
      // `will-navigate` normally takes this first; stop a navigation it missed.
      if (/^https?:/iu.test(details.url)) {
        handOffBlankPopup(details.url, () =>
          afterNavigationCallback(() => {
            if (!popupWebContents.isDestroyed()) popupWebContents.stop();
          }),
        );
      }
    };
    const blankTitleUpdated = (): void => revealBlankPopup();
    const closed = (): void => {
      if (active) {
        runFork(detachPopupWindow(tabId, popupWebContents.id));
      }
    };
    const videoSourceChanged = () => {
      if (active && currentPopupForTab(tabId)?.webContents.id === popupWebContents.id)
        runFork(emitVideoSourceChanged(tabId));
    };
    const handleHumanInput = Effect.fn("PreviewManager.handlePopupHumanInput")(function* (
      rawSignal?: unknown,
    ) {
      if (!active || currentPopupForTab(tabId)?.webContents.id !== popupWebContents.id) return;
      if (isPreviewInputSignal(rawSignal) && rawSignal.kind === "editor-focus") {
        if (rawSignal.focused) {
          guestEditorFocusedTabs.add(tabId);
          mutable.userFocusIntent = { kind: "guest", tabId };
        } else {
          guestEditorFocusedTabs.delete(tabId);
        }
        return;
      }
      if (isPreviewInputSignal(rawSignal) && (yield* consumeExpectedAgentInput(tabId, rawSignal))) {
        return;
      }
      yield* update(tabId, { lastInteractionAt: yield* currentIso });
      noteUserInput(
        `popup-${isPreviewInputSignal(rawSignal) ? rawSignal.kind : "signal"}:${tabId}`,
        yield* currentMillis,
      );
      if (isPreviewInputSignal(rawSignal) && rawSignal.kind === "pointer") {
        mutable.userFocusIntent = { kind: "guest", tabId };
      }
      const generation = ++humanInputGeneration;
      yield* Ref.update(controlEpochRef, (epochs) =>
        replaceMap(epochs, (copy) => {
          copy.set(tabId, (epochs.get(tabId) ?? 0) + 1);
        }),
      );
      yield* update(tabId, { controller: "human" });
      yield* Effect.sleep(750);
      if (
        !active ||
        humanInputGeneration !== generation ||
        currentPopupForTab(tabId)?.webContents.id !== popupWebContents.id
      ) {
        return;
      }
      const latest = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
      if (latest?.controller === "human") yield* update(tabId, { controller: "none" });
    });
    const humanInput = (_event: unknown, rawSignal?: unknown): void => {
      if (active) runFork(handleHumanInput(rawSignal));
    };
    const willNavigate = (
      event: Electron.Event & { readonly isMainFrame: boolean; readonly url: string },
    ): void => {
      if (event.isMainFrame && handOffBlankPopup(event.url, () => event.preventDefault())) return;
      if (
        !active ||
        oauthCallbackPrepared ||
        !event.isMainFrame ||
        !isPopupOauthCallbackNavigation(popupWebContents.getURL(), event.url)
      ) {
        return;
      }

      // A stale V8 code-cache entry can leave a script-rendered callback as a
      // permanent white window. The URL carries a one-use authorization code,
      // so reloading after the failure is inherently unreliable. Hold the
      // original navigation, clear generated code only (cookies and site data
      // stay intact), then dispatch that exact URL for its first request.
      event.preventDefault();
      oauthCallbackPrepared = true;
      const callbackUrl = event.url;
      runFork(
        Effect.gen(function* () {
          const cleared = yield* Effect.exit(
            attemptPromiseWithin(
              {
                operation: "preparePopupOauthCallback.clearCodeCaches",
                tabId,
                webContentsId: popupWebContents.id,
              },
              () => popupWebContents.session.clearCodeCaches({ urls: [] }),
              2_000,
            ),
          );
          if (Exit.isFailure(cleared)) {
            yield* Effect.logWarning("Could not clear the preview OAuth callback code cache.", {
              tabId,
              webContentsId: popupWebContents.id,
            });
          }
          if (!active || popupWebContents.isDestroyed()) return;
          yield* attemptPromise(
            {
              operation: "preparePopupOauthCallback.loadURL",
              tabId,
              webContentsId: popupWebContents.id,
            },
            () => popupWebContents.loadURL(callbackUrl),
          );
        }).pipe(
          Effect.catchCause(() =>
            Effect.sync(() => {
              // The provider can retry from the page that stayed visible. Do
              // not log the callback error: Chromium commonly embeds the full
              // one-time URL, including its authorization code, in that text.
              oauthCallbackPrepared = false;
            }).pipe(
              Effect.andThen(
                Effect.logWarning("Could not continue the preview OAuth callback.", {
                  tabId,
                  webContentsId: popupWebContents.id,
                }),
              ),
            ),
          ),
        ),
      );
    };
    let detachSignInListeners = () => {};
    const onPopupDidNavigate = (_event: Electron.Event, url: string) => {
      if (!popupWebContents.isDestroyed()) {
        runFork(syncPasskeysForGuest(tabId, popupWebContents, url));
      }
    };
    // "Sign in with Google" usually opens here, not in the tab itself.
    const onPopupDidStartNavigation = (
      _event: Electron.Event,
      url: string,
      _isInPlace: boolean,
      isMainFrame: boolean,
    ) => {
      if (isMainFrame && isPersonOnlySignInOrigin(url)) {
        runFork(releaseGuestForPersonSignIn(tabId, popupWebContents).pipe(Effect.ignore));
      }
    };
    yield* Scope.addFinalizer(scope, Deferred.succeed(unavailable, undefined).pipe(Effect.asVoid));
    yield* Scope.addFinalizer(
      scope,
      attempt(
        { operation: "detachPopupWindowListeners", tabId, webContentsId: popupWebContents.id },
        () => {
          active = false;
          blankHandoffPending = false;
          pendingBlankPopupIds.delete(popupWebContents.id);
          detachSignInListeners();
          window.off("closed", closed);
          window.off("resize", videoSourceChanged);
          popupWebContents.off("zoom-changed", videoSourceChanged);
          popupWebContents.off("did-navigate", videoSourceChanged);
          if (!popupWebContents.isDestroyed()) {
            popupWebContents.off("destroyed", closed);
            popupWebContents.off("will-navigate", willNavigate);
            popupWebContents.off("did-navigate", onPopupDidNavigate);
            popupWebContents.off("did-start-navigation", onPopupDidStartNavigation);
            popupWebContents.off("did-start-navigation", blankNavigationStarted);
            popupWebContents.off("page-title-updated", blankTitleUpdated);
            popupWebContents.ipc.off(HUMAN_INPUT_CHANNEL, humanInput);
          }
        },
      ).pipe(Effect.ignore),
    );
    yield* attempt(
      { operation: "attachPopupWindowListeners", tabId, webContentsId: popupWebContents.id },
      () => {
        window.on("closed", closed);
        window.on("resize", videoSourceChanged);
        popupWebContents.on("zoom-changed", videoSourceChanged);
        popupWebContents.on("did-navigate", videoSourceChanged);
        popupWebContents.on("destroyed", closed);
        popupWebContents.on("will-navigate", willNavigate);
        popupWebContents.ipc.on(HUMAN_INPUT_CHANNEL, humanInput);
        detachSignInListeners = installSignInListeners(tabId, popupWebContents);
        installSelectMenus(popupWebContents);
        popupWebContents.on("did-navigate", onPopupDidNavigate);
        popupWebContents.on("did-start-navigation", onPopupDidStartNavigation);
        if (blankHandoff) {
          pendingBlankPopupIds.add(popupWebContents.id);
          popupWebContents.on("did-start-navigation", blankNavigationStarted);
          popupWebContents.on("page-title-updated", blankTitleUpdated);
        }
      },
    ).pipe(Effect.onError(() => Scope.close(scope, Exit.void).pipe(Effect.ignore)));
    if (blankHandoff) {
      runFork(
        Effect.sleep(BLANK_POPUP_REVEAL_MS).pipe(Effect.andThen(Effect.sync(revealBlankPopup))),
      );
    }

    const sessions = popupWindowsByTab.get(tabId) ?? [];
    popupWindowsByTab.set(tabId, [
      ...sessions,
      { window, webContents: popupWebContents, sourceWebContentsId },
    ]);
    popupTabByWebContentsId.set(popupWebContents.id, tabId);
    yield* Ref.update(attachedRef, (attached) =>
      replaceMap(attached, (copy) => {
        copy.set(popupWebContents.id, { scope, unavailable });
      }),
    );
    invalidatePlaywrightExecutionContext(tabId);
    yield* update(tabId, {});
    // A popup can appear while an agent's one-minute foreground lease is
    // active. Bring the new target into that same lease immediately so the
    // very next snapshot or phone tap sees a ready auth page.
    yield* activateAutomationForegroundIfActiveForTab(tabId, popupWebContents).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not foreground a preview popup window.", {
          tabId,
          webContentsId: popupWebContents.id,
          cause,
        }),
      ),
    );
  });

  const matchAppForwardedShortcut = (input: Electron.Input): AppForwardedShortcut | null => {
    if (input.type !== "keyDown") return null;
    const modPressed =
      hostPlatform === "darwin" ? input.meta && !input.control : input.control && !input.meta;
    const normalizedKey = input.key.toLowerCase();
    const byKey =
      APP_FORWARDED_SHORTCUTS.find(
        (shortcut) =>
          shortcut.key.toLowerCase() === normalizedKey &&
          shortcut.mod === modPressed &&
          shortcut.shift === input.shift &&
          shortcut.alt === input.alt,
      ) ?? null;
    if (byKey) return byKey;
    // Only fall back to physical `code` when Alt/Option or a dead/non-printable key
    // mangled `input.key` (e.g. macOS Option+Cmd+I -> "Dead" or Option+Cmd+J -> "∆"),
    // preserving logical key positions on non-QWERTY layouts like Dvorak/Colemak.
    if (!input.alt && input.key !== "Dead" && input.key.length === 1) return null;
    return (
      APP_FORWARDED_SHORTCUTS.find(
        (shortcut) =>
          shortcut.code !== undefined &&
          shortcut.code === input.code &&
          shortcut.mod === modPressed &&
          shortcut.shift === input.shift &&
          shortcut.alt === input.alt,
      ) ?? null
    );
  };

  const isAppShortcutPress = (input: Electron.Input): boolean =>
    matchAppForwardedShortcut(input) !== null;

  const isPushToTalkKey = (input: Electron.Input): boolean =>
    input.code === "KeyD" || input.key.toLowerCase() === "d";

  const isPushToTalkPress = (input: Electron.Input): boolean =>
    input.type === "keyDown" &&
    isPushToTalkKey(input) &&
    !input.shift &&
    !input.alt &&
    (hostPlatform === "darwin" ? input.meta && !input.control : input.control && !input.meta);

  const isPushToTalkRelease = (
    input: Electron.Input,
    active = mutable.forwardedPushToTalkActive,
  ): boolean => {
    if (input.type !== "keyUp" || !active) return false;
    const key = input.key.toLowerCase();
    return (
      isPushToTalkKey(input) ||
      (hostPlatform === "darwin"
        ? key === "meta" || input.code === "MetaLeft" || input.code === "MetaRight"
        : key === "control" || input.code === "ControlLeft" || input.code === "ControlRight")
    );
  };

  const beginPushToTalkInput = (): void => {
    // Every physical press owns a generation, including one that arrives while
    // an older release is still recording its timestamp asynchronously.
    mutable.pushToTalkInputGeneration += 1;
    mutable.pushToTalkInputActive = true;
    mutable.forwardedPushToTalkActive = true;
  };

  /** Records the release before reopening the automation gate. */
  const finishPushToTalkInput = (): void => {
    mutable.forwardedPushToTalkActive = false;
    if (!mutable.pushToTalkInputActive) return;
    const generation = mutable.pushToTalkInputGeneration;
    runFork(
      Effect.gen(function* () {
        noteUserInput("push-to-talk-release", yield* currentMillis);
        // A rapid new press owns a new generation. Its hold must not be cleared
        // by an older release whose clock read happened to resume afterwards.
        if (mutable.pushToTalkInputGeneration === generation) mutable.pushToTalkInputActive = false;
      }),
    );
  };

  const shouldForwardAppShortcut = (input: Electron.Input): boolean => {
    if (isPushToTalkPress(input)) {
      beginPushToTalkInput();
      return true;
    }
    if (isPushToTalkRelease(input)) {
      finishPushToTalkInput();
      return true;
    }
    return isAppShortcutPress(input);
  };

  const computeNavStatus = (wc: Electron.WebContents): PreviewNavStatus => {
    const url = wc.getURL();
    const title = wc.getTitle();
    if (url === "" || url === "about:blank") return { kind: "Idle" };
    if (wc.isLoading()) return { kind: "Loading", url, title };
    return { kind: "Success", url, title };
  };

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

  const consumeExpectedAgentInput = Effect.fn("PreviewManager.consumeExpectedAgentInput")(
    function* (tabId: string, signal: PreviewInputSignal) {
      const now = yield* currentMillis;
      const windowUntil = agentInputWindows.get(tabId);
      const windowOpen = windowUntil !== undefined && windowUntil > now;
      if (windowUntil !== undefined && !windowOpen) {
        agentInputWindows.delete(tabId);
      }
      return yield* Ref.modify(expectedAgentInputsRef, (allExpected) => {
        const pending = (allExpected.get(tabId) ?? []).filter(
          (expected) => expected.expiresAt > now,
        );
        const index = pending.findIndex((expected) => inputSignalsMatch(expected.signal, signal));
        if (index >= 0) {
          // One action emits several events against a single registration
          // (a click is mouseMoved + mousePressed + mouseReleased). While its
          // window is open the same expectation covers the whole burst, so
          // match without consuming; outside it, consume as before.
          const nextPending = windowOpen
            ? pending
            : pending.filter((_, pendingIndex) => pendingIndex !== index);
          return [
            true,
            replaceMap(allExpected, (copy) => {
              if (nextPending.length === 0) copy.delete(tabId);
              else copy.set(tabId, nextPending);
            }),
          ] as const;
        }
        return [
          false,
          replaceMap(allExpected, (copy) => {
            if (pending.length === 0) copy.delete(tabId);
            else copy.set(tabId, pending);
          }),
        ] as const;
      });
    },
  );

  const expectAgentInput = Effect.fn("PreviewManager.expectAgentInput")(function* (
    tabId: string,
    signal: PreviewInputSignal,
  ) {
    const now = yield* currentMillis;
    agentInputWindows.set(tabId, now + AGENT_INPUT_WINDOW_MS);
    yield* Ref.update(expectedAgentInputsRef, (allExpected) =>
      replaceMap(allExpected, (copy) => {
        const pending = (allExpected.get(tabId) ?? []).filter(
          (expected) => expected.expiresAt > now,
        );
        copy.set(tabId, [...pending, { signal, expiresAt: now + 1_000 }]);
      }),
    );
  });

  const registerSynchronousAgentKey = (tabId: string, signal: PreviewInputSignal): void => {
    if (signal.kind !== "key") return;
    synchronousAgentKeyInputs.set(tabId, [...(synchronousAgentKeyInputs.get(tabId) ?? []), signal]);
  };

  const unregisterSynchronousAgentKey = (tabId: string, signal: PreviewInputSignal): void => {
    if (signal.kind !== "key") return;
    const pending = synchronousAgentKeyInputs.get(tabId) ?? [];
    const index = pending.findIndex((expected) => inputSignalsMatch(expected, signal));
    if (index < 0) return;
    const next = pending.filter((_, pendingIndex) => pendingIndex !== index);
    if (next.length === 0) synchronousAgentKeyInputs.delete(tabId);
    else synchronousAgentKeyInputs.set(tabId, next);
  };

  const isSynchronousAgentKey = (tabId: string, input: Electron.Input): boolean =>
    (synchronousAgentKeyInputs.get(tabId) ?? []).some((expected) =>
      inputSignalsMatch(expected, { kind: "key", key: input.key, code: input.code }),
    );

  /**
   * Tabs being handed an agent's key with `sendInputEvent` right now. The call
   * runs `before-input-event` before it returns, so every packet it sends,
   * whatever key and code Electron derives for it, is the agent's.
   */
  const directAgentKeyTabs = new Set<string>();

  /** Only the exact key currently being dispatched is agent input. */
  const isAgentOriginatedKey = (tabId: string, input: Electron.Input): boolean =>
    directAgentKeyTabs.has(tabId) || isSynchronousAgentKey(tabId, input);

  /**
   * The person pressed or clicked in this guest, so its next file picker is
   * theirs to see. Synchronous on purpose: the debugger applies the change
   * before the press that may open a picker reaches the page.
   */
  const returnFileChoosersToPerson = (wc: Electron.WebContents): void => {
    if (!agentFileChooserWebContentsIds.delete(wc.id)) return;
    try {
      wc.debugger
        .sendCommand("Page.setInterceptFileChooserDialog", { enabled: false })
        .catch(() => undefined);
    } catch {
      // The debugger already detached, and nothing intercepts without it.
    }
  };

  /** An agent is about to press or click: a picker the page opens is held for it. */
  const holdFileChoosersForAgent = Effect.fn("PreviewManager.holdFileChoosersForAgent")(function* (
    tabId: string,
    wc: Electron.WebContents,
    send: SendCommand,
  ) {
    if (agentFileChooserWebContentsIds.has(wc.id)) return;
    // Chromium only reports a held picker on a session with Page enabled;
    // without it the picker opens natively even while interception is on.
    yield* send("Page.enable");
    yield* attemptPromise(
      { operation: "holdFileChoosersForAgent", tabId, webContentsId: wc.id },
      () => {
        // Marked in the same turn as the dispatch, so a person's press that
        // lands after it always sees the mark and turns interception back off.
        agentFileChooserWebContentsIds.add(wc.id);
        return wc.debugger.sendCommand("Page.setInterceptFileChooserDialog", { enabled: true });
      },
    ).pipe(Effect.tapError(() => Effect.sync(() => agentFileChooserWebContentsIds.delete(wc.id))));
  });

  // Chrome's right-click menu, rebuilt for the embedded browser. The guest is a
  // <webview> living inside the main window, so the menu pops against that
  // window; and every item drives this WebContents by hand rather than using
  // Electron's menu roles, because a role targets whichever WebContents the app
  // considers focused, which is not reliably the guest the user clicked in.
  const showGuestContextMenu = Effect.fn("PreviewManager.showGuestContextMenu")(function* (
    tabId: string,
    wc: Electron.WebContents,
    params: Electron.ContextMenuParams,
  ) {
    if (wc.isDestroyed()) return;
    const mainWindow = yield* Ref.get(mainWindowRef);
    const window = Option.getOrElse(mainWindow, () => BrowserWindow.fromWebContents(wc));
    if (window === null || window.isDestroyed()) return;
    // Fire-and-forget so a click handler never leaves a native menu on screen
    // waiting for an Effect: the menu is already gone by the time these run.
    const guest = (act: (contents: Electron.WebContents) => void) => (): void => {
      if (wc.isDestroyed()) return;
      runFork(
        attempt({ operation: "contextMenuAction", tabId, webContentsId: wc.id }, () =>
          act(wc),
        ).pipe(Effect.ignore),
      );
    };
    const openTab = (url: string): void => {
      runFork(emitNewTabRequest({ sourceTabId: tabId, url }));
    };
    const template = buildPreviewContextMenuTemplate(
      {
        pageURL: params.pageURL,
        linkURL: params.linkURL,
        linkText: params.linkText,
        srcURL: params.srcURL,
        mediaType: params.mediaType,
        isEditable: params.isEditable,
        selectionText: params.selectionText,
        misspelledWord: params.misspelledWord,
        dictionarySuggestions: params.dictionarySuggestions,
        editFlags: params.editFlags,
      },
      {
        canGoBack: wc.navigationHistory.canGoBack(),
        canGoForward: wc.navigationHistory.canGoForward(),
      },
      {
        goBack: guest((contents) => {
          if (contents.navigationHistory.canGoBack()) contents.navigationHistory.goBack();
        }),
        goForward: guest((contents) => {
          if (contents.navigationHistory.canGoForward()) contents.navigationHistory.goForward();
        }),
        reload: guest((contents) => contents.reload()),
        openInNewTab: (url) => openTab(url),
        // Anything leaving for the user's real browser goes through the same
        // normalizer as an address-bar entry, so a javascript: or file: target
        // in a page cannot become a shell.openExternal argument.
        openExternally: (url) => {
          runFork(
            attempt({ operation: "contextMenuOpenExternal", tabId }, () =>
              normalizePreviewUrl(url),
            ).pipe(
              Effect.flatMap((normalized) =>
                attemptPromise({ operation: "contextMenuOpenExternal", tabId }, () =>
                  shell.openExternal(normalized),
                ),
              ),
              Effect.ignore,
            ),
          );
        },
        downloadUrl: guest((contents) => contents.downloadURL(params.srcURL)),
        copyText: (text) => {
          runFork(
            attempt({ operation: "contextMenuCopyText", tabId }, () =>
              clipboard.writeText(text),
            ).pipe(Effect.ignore),
          );
        },
        copyImage: guest((contents) => contents.copyImageAt(params.x, params.y)),
        searchWeb: (query) => openTab(webSearchUrl(query)),
        replaceMisspelling: (word) => guest((contents) => contents.replaceMisspelling(word))(),
        addToDictionary: (word) =>
          guest((contents) => contents.session.addWordToSpellCheckerDictionary(word))(),
        undo: guest((contents) => contents.undo()),
        redo: guest((contents) => contents.redo()),
        cut: guest((contents) => contents.cut()),
        copy: guest((contents) => contents.copy()),
        paste: guest((contents) => contents.paste()),
        pasteAndMatchStyle: guest((contents) => contents.pasteAndMatchStyle()),
        selectAll: guest((contents) => contents.selectAll()),
        print: guest((contents) => contents.print()),
        inspect: guest((contents) => contents.inspectElement(params.x, params.y)),
      },
    );
    yield* attempt({ operation: "contextMenu", tabId, webContentsId: wc.id }, () =>
      Menu.buildFromTemplate(template).popup({ window }),
    ).pipe(Effect.ignore);
  });

  const attachListeners = Effect.fn("PreviewManager.attachListeners")(function* (
    tabId: string,
    wc: Electron.WebContents,
  ) {
    const scope = yield* Scope.fork(parentScope, "sequential");
    const unavailable = yield* Deferred.make<void>();
    const webContentsId = wc.id;
    let listenersActive = true;
    const videoSourceChanged = (event?: Electron.IpcMainEvent) => {
      if (!listenersActive || (event !== undefined && event.senderFrame !== wc.mainFrame)) return;
      const current = SynchronizedRef.getUnsafe(tabsRef).get(tabId);
      if (current && isCurrentWebContentsForTab(current, wc.id))
        runFork(emitVideoSourceChanged(tabId));
    };
    const videoZoomChanged = () => videoSourceChanged();
    let humanInputGeneration = 0;
    let directNewTabIntent: string | null = null;
    let directNewTabIntentGeneration = 0;
    const updateCurrentWebContents = Effect.fn("PreviewManager.updateCurrentWebContents")(
      function* (
        patch: Partial<PreviewTabState>,
        predicate: (state: PreviewTabState) => boolean = () => true,
      ) {
        const updatedAt = yield* currentIso;
        const next = yield* SynchronizedRef.modify(tabsRef, (tabs) => {
          const current = tabs.get(tabId);
          if (current?.webContentsId !== webContentsId || !predicate(current)) {
            return [Option.none<PreviewTabState>(), tabs] as const;
          }
          const state: PreviewTabState = { ...current, ...patch, updatedAt };
          return [
            Option.some(state),
            replaceMap(tabs, (copy) => {
              copy.set(tabId, state);
            }),
          ] as const;
        });
        if (Option.isSome(next)) yield* emit(tabId, next.value);
        return next;
      },
    );
    const syncState = Effect.fn("PreviewManager.syncWebContentsState")(function* (
      preserveLoadFailure: boolean,
    ) {
      if (wc.isDestroyed()) return;
      const zoomFactor = yield* attempt(
        { operation: "syncWebContentsState.getZoomFactor", tabId, webContentsId: wc.id },
        () => wc.getZoomFactor(),
      ).pipe(Effect.option);
      if (wc.isDestroyed()) return;
      const computedNavStatus = computeNavStatus(wc);
      const canGoBack = wc.navigationHistory.canGoBack();
      const canGoForward = wc.navigationHistory.canGoForward();
      const updatedAt = yield* currentIso;
      const next = yield* SynchronizedRef.modify(tabsRef, (tabs) => {
        const current = tabs.get(tabId);
        if (!current || current.webContentsId !== webContentsId) {
          return [Option.none<PreviewTabState>(), tabs] as const;
        }
        const candidateNavigation =
          current.navStatus.kind === "Loading" ? navigationAttemptsByTab.get(tabId) : undefined;
        const pendingNavigation =
          candidateNavigation?.webContentsId === webContentsId ? candidateNavigation : undefined;
        // Gmail and similar apps keep `isLoading()` true after the main frame
        // commits (inbox sync, long poll). Requiring Success here froze the
        // chrome and agent on the pre-redirect URL (accounts.google.com)
        // while the guest was already showing the committed page.
        const lifecycleCanSettlePendingNavigation = pendingNavigation?.mainFrameCommitted === true;
        // Electron emits did-stop-loading after did-fail-load. At that point the
        // failed guest is no longer "loading", but it has not successfully
        // navigated anywhere. Keep the failure until a new load actually starts.
        // A title/stop event from the previous page may also already be queued
        // when loadURL is dispatched. It is not a receipt for the requested
        // page and must not replace the optimistic Loading target.
        const navStatus = pendingNavigation
          ? lifecycleCanSettlePendingNavigation
            ? computedNavStatus
            : current.navStatus
          : preserveLoadFailure &&
              current.navStatus.kind === "LoadFailed" &&
              computedNavStatus.kind === "Success"
            ? current.navStatus
            : computedNavStatus;
        const state: PreviewTabState = {
          ...current,
          navStatus,
          canGoBack,
          canGoForward,
          ...(Option.isSome(zoomFactor) ? { zoomFactor: zoomFactor.value } : {}),
          updatedAt,
        };
        return [
          Option.some(state),
          replaceMap(tabs, (copy) => {
            copy.set(tabId, state);
          }),
        ] as const;
      });
      if (Option.isSome(next)) {
        if (next.value.navStatus.kind !== "Loading") navigationAttemptsByTab.delete(tabId);
        yield* emit(tabId, next.value);
      }
    });
    const sync = () => {
      if (listenersActive) runFork(syncState(true));
    };
    // Remote listeners hear a tab only while it makes sound, so the renderer
    // that captures it needs to know the moment that starts and stops.
    const audioStateChanged = (event: { readonly audible: boolean }): void => {
      if (!listenersActive) return;
      runFork(
        Effect.gen(function* () {
          const updatedAt = yield* currentIso;
          const next = yield* SynchronizedRef.modify(tabsRef, (tabs) => {
            const current = tabs.get(tabId);
            if (
              !current ||
              current.webContentsId !== webContentsId ||
              (current.audible ?? false) === event.audible
            ) {
              return [Option.none<PreviewTabState>(), tabs] as const;
            }
            const state: PreviewTabState = { ...current, audible: event.audible, updatedAt };
            return [
              Option.some(state),
              replaceMap(tabs, (copy) => {
                copy.set(tabId, state);
              }),
            ] as const;
          });
          if (Option.isSome(next)) yield* emit(tabId, next.value);
        }),
      );
    };
    const navigationCommitted = (_event: Electron.Event, url: string): void => {
      if (!listenersActive) return;
      // A new document has no authenticator, and any sooner the old one is still there.
      runFork(syncPasskeysForGuest(tabId, wc, url));
      invalidatePlaywrightExecutionContext(tabId, webContentsId);
      const attempt = navigationAttemptsByTab.get(tabId);
      if (attempt?.webContentsId === webContentsId && attempt.mainFrameStarted) {
        navigationAttemptsByTab.set(tabId, { ...attempt, mainFrameCommitted: true });
      }
      recheckSignInPage(wc);
      runFork(syncState(false));
      videoSourceChanged();
    };
    const inPageNavigationCommitted = (
      _event: Electron.Event,
      _url: string,
      isMainFrame: boolean,
    ): void => {
      if (!listenersActive || !isMainFrame) return;
      invalidatePlaywrightExecutionContext(tabId, webContentsId);
      const attempt = navigationAttemptsByTab.get(tabId);
      if (attempt?.webContentsId === webContentsId && attempt.mainFrameStarted) {
        navigationAttemptsByTab.set(tabId, { ...attempt, mainFrameCommitted: true });
      }
      recheckSignInPage(wc);
      runFork(syncState(false));
    };
    const navigationStarted = (
      _event: Electron.Event,
      url: string,
      _isInPlace: boolean,
      isMainFrame: boolean,
    ): void => {
      if (!listenersActive || !isMainFrame) return;
      if (isPersonOnlySignInOrigin(url)) {
        runFork(releaseGuestForPersonSignIn(tabId, wc).pipe(Effect.ignore));
      }
      invalidatePlaywrightExecutionContext(tabId, webContentsId);
      const attempt = navigationAttemptsByTab.get(tabId);
      if (attempt?.webContentsId === webContentsId && attempt.url === url) {
        navigationAttemptsByTab.set(tabId, { ...attempt, mainFrameStarted: true });
      }
    };
    const failed = (
      _event: Electron.Event,
      code: number,
      description: string,
      validatedUrl: string,
      isMainFrame: boolean,
    ): void => {
      if (!listenersActive || code === -3 || !isMainFrame || wc.isDestroyed()) return;
      runFork(
        Effect.gen(function* () {
          const current = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
          if (current?.webContentsId !== webContentsId) return;
          const pendingNavigation = navigationAttemptsByTab.get(tabId);
          const matchedNavigationStarted =
            current?.navStatus.kind === "Loading" &&
            pendingNavigation?.webContentsId === webContentsId &&
            pendingNavigation?.url === current.navStatus.url &&
            pendingNavigation.mainFrameStarted;
          if (
            current?.navStatus.kind === "Loading" &&
            validatedUrl.length > 0 &&
            current.navStatus.url !== validatedUrl &&
            !matchedNavigationStarted
          ) {
            return;
          }
          const updatedAt = yield* currentIso;
          const next = yield* SynchronizedRef.modify(tabsRef, (tabs) => {
            const latest = tabs.get(tabId);
            if (latest?.webContentsId !== webContentsId) {
              return [Option.none<PreviewTabState>(), tabs] as const;
            }
            const state: PreviewTabState = {
              ...latest,
              navStatus: {
                kind: "LoadFailed",
                url: validatedUrl || wc.getURL(),
                title: wc.getTitle(),
                code,
                description,
              },
              updatedAt,
            };
            return [
              Option.some(state),
              replaceMap(tabs, (copy) => {
                copy.set(tabId, state);
              }),
            ] as const;
          });
          if (Option.isSome(next)) yield* emit(tabId, next.value);
          if (Option.isSome(next) && navigationAttemptsByTab.get(tabId) === pendingNavigation) {
            navigationAttemptsByTab.delete(tabId);
          }
        }),
      );
    };
    let lastPassiveInputStampMs = 0;
    const handleHumanInput = Effect.fn("PreviewManager.handleHumanInput")(function* (
      rawSignal?: unknown,
    ) {
      if (!listenersActive) return;
      const current = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
      if (current?.webContentsId !== webContentsId) return;
      if (isPreviewInputSignal(rawSignal) && rawSignal.kind === "editor-focus") {
        // Focus moving into the guest's own editor is the user choosing to
        // type there; it hands the keyboard to this tab like a click would.
        if (rawSignal.focused) {
          guestEditorFocusedTabs.add(tabId);
          mutable.userFocusIntent = { kind: "guest", tabId };
        } else {
          guestEditorFocusedTabs.delete(tabId);
        }
        return;
      }
      if (isPreviewInputSignal(rawSignal) && (yield* consumeExpectedAgentInput(tabId, rawSignal))) {
        return;
      }
      const marked = yield* updateCurrentWebContents({
        controller: "human",
        lastInteractionAt: yield* currentIso,
      });
      if (Option.isNone(marked)) return;
      const generation = ++humanInputGeneration;
      // Anything reaching here is the human, typing or clicking inside a guest.
      // The main window's `before-input-event` cannot see that, so without this
      // the deferral gate goes blind exactly when it matters most: once an agent
      // click has moved their focus into the page, every further keystroke of
      // theirs is invisible and the next automation call steals focus again.
      const inputAtMs = yield* currentMillis;
      noteUserInput(
        `guest-${isPreviewInputSignal(rawSignal) ? rawSignal.kind : "signal"}:${tabId}`,
        inputAtMs,
        isPreviewInputSignal(rawSignal) && rawSignal.kind === "key" && rawSignal.repeat === true,
      );
      // Only their own clicks hand the keyboard to a page. Typing does not:
      // a keystroke that arrives because an agent moved the caret here is the
      // thing being corrected, not a choice to work in this tab.
      if (isPreviewInputSignal(rawSignal) && rawSignal.kind === "pointer") {
        claimGuestForUserClick(tabId, inputAtMs);
      }
      yield* Ref.update(controlEpochRef, (epochs) =>
        replaceMap(epochs, (copy) => {
          copy.set(tabId, (epochs.get(tabId) ?? 0) + 1);
        }),
      );
      yield* Effect.sleep(750);
      if (!listenersActive || humanInputGeneration !== generation) return;
      yield* updateCurrentWebContents(
        { controller: "none" },
        (state) => state.controller === "human",
      );
    });
    const beforeMouse = (_event: Electron.Event, mouse: Electron.MouseInputEvent): void => {
      if (!listenersActive) return;
      if (mouse.type === "mouseWheel" || mouse.type === "mouseMove") {
        // Scrolling or moving over the page is the person using it, which
        // keeps a takeover's hold alive. It is only an activity stamp, at most
        // once a second: unlike a click it says nothing about where they mean
        // to type, so it must not arm the typing hold or interrupt an agent.
        const now = inputClock.currentTimeMillisUnsafe();
        if (now - lastPassiveInputStampMs >= 1_000) {
          lastPassiveInputStampMs = now;
          runFork(
            Effect.gen(function* () {
              yield* updateCurrentWebContents({ lastInteractionAt: yield* currentIso });
            }),
          );
        }
        return;
      }
      if (mouse.type !== "mouseDown" && mouse.type !== "contextMenu") return;
      let zoomFactor: number;
      try {
        zoomFactor = wc.getZoomFactor();
      } catch {
        return;
      }
      if (!Number.isFinite(zoomFactor) || zoomFactor <= 0) return;
      // Electron reports widget coordinates after page zoom; CDP and the
      // preload report CSS pixels. Compare in CSS space so our own mouse-down
      // cannot invalidate its control session on a zoomed page.
      const signal: PreviewInputSignal = {
        kind: "pointer",
        x: mouse.x / zoomFactor,
        y: mouse.y / zoomFactor,
        button: mouse.button === "middle" ? 1 : mouse.button === "right" ? 2 : 0,
      };
      const now = inputClock.currentTimeMillisUnsafe();
      const expected = Ref.getUnsafe(expectedAgentInputsRef).get(tabId) ?? [];
      if (
        expected.some((entry) => entry.expiresAt > now && inputSignalsMatch(entry.signal, signal))
      )
        return;
      // DOM pointer events in child frames do not reach the top-frame preload.
      // Claim the guest synchronously, before before-input-event can redirect
      // the user's first key. Agent clicks keep their exact-input exemption.
      claimGuestForUserClick(tabId, now);
      returnFileChoosersToPerson(wc);
      noteUserInput(`guest-mouse:${tabId}`, now);
      runFork(handleHumanInput(signal));
    };
    const humanInput = (_event: unknown, rawSignal?: unknown): void => {
      if (!listenersActive) return;
      if (
        isPreviewInputSignal(rawSignal) &&
        (rawSignal.kind === "pointer" || rawSignal.kind === "key")
      ) {
        const generation = ++directNewTabIntentGeneration;
        directNewTabIntent = rawSignal.directNewTabUrl ?? null;
        if (directNewTabIntent !== null) {
          runFork(
            Effect.sleep("2 seconds").pipe(
              Effect.andThen(
                Effect.sync(() => {
                  if (directNewTabIntentGeneration === generation) directNewTabIntent = null;
                }),
              ),
            ),
          );
        }
      }
      runFork(handleHumanInput(rawSignal));
    };
    const forwardShortcut = Effect.fn("PreviewManager.forwardShortcut")(function* (
      input: Electron.Input,
    ) {
      const mainWindow = yield* Ref.get(mainWindowRef);
      if (Option.isNone(mainWindow) || mainWindow.value.isDestroyed()) {
        return;
      }
      const matched = matchAppForwardedShortcut(input);
      mainWindow.value.webContents.sendInputEvent({
        type: input.type === "keyUp" ? "keyUp" : "keyDown",
        keyCode: matched ? matched.key : input.key,
        modifiers: [
          ...(input.meta ? (["meta"] as const) : []),
          ...(input.shift ? (["shift"] as const) : []),
          ...(input.control ? (["control"] as const) : []),
          ...(input.alt ? (["alt"] as const) : []),
        ],
      });
    });
    /**
     * Hands a keystroke back to the app window and types it there.
     *
     * The guest never sees the character — it is prevented before delivery —
     * so nothing leaks into the page the user was not choosing to type in.
     * `char` is what actually inserts text; the surrounding keyDown/keyUp keep
     * the composer's own key handling (Enter to send, shortcuts) intact.
     */
    const reclaimKeyForUserFocus = Effect.fn("PreviewManager.reclaimKeyForUserFocus")(function* (
      input: Electron.Input,
    ) {
      const focusIntent = mutable.userFocusIntent;
      let target: Electron.WebContents | null = null;
      if (focusIntent.kind === "app") {
        const mainWindow = yield* Ref.get(mainWindowRef);
        if (Option.isNone(mainWindow) || mainWindow.value.isDestroyed()) return;
        target = mainWindow.value.webContents;
        yield* attempt(
          { operation: "reclaimKeyForUserFocus.focusApp", tabId, webContentsId: target.id },
          () => {
            mainWindow.value.focus();
            target?.focus();
          },
        ).pipe(Effect.ignore);
        // An agent can leave Chromium's native focus on the <webview> even
        // after the app WebContents is restored. Focus the last editable app
        // element, falling back to the newly mounted thread composer.
        yield* attemptPromise(
          { operation: "reclaimKeyForUserFocus.restoreElement", tabId, webContentsId: target.id },
          () =>
            // Visibility is the whole point of these queries: the app keeps
            // several threads mounted at once, so `querySelector` returns
            // whichever composer is first in the DOM rather than the one on
            // screen — switching threads then yanked the caret into a thread
            // the user had left (reported 2026-09-01). A retained-but-hidden
            // thread has no offsetParent, which separates them.
            target!.executeJavaScript(`(() => {
              const onScreen = (el) => el instanceof HTMLElement && el.isConnected &&
                el.offsetParent !== null;
              const marked = [...document.querySelectorAll('[${APP_FOCUS_MARKER_ATTRIBUTE}]')]
                .find(onScreen) ?? null;
              const composer =
                [...document.querySelectorAll('[data-testid="composer-editor"][contenteditable="true"]')]
                  .find(onScreen) ?? null;
              const markedUsable = marked instanceof HTMLElement && marked.isConnected &&
                (marked.isContentEditable || marked.matches('input, textarea'));
              const candidate = markedUsable
                ? marked
                : composer instanceof HTMLElement
                  ? composer
                  : null;
              if (!candidate) return false;
              candidate.focus({ preventScroll: true });
              return document.activeElement === candidate;
            })()`),
        ).pipe(Effect.ignore);
      } else {
        const tabs = yield* SynchronizedRef.get(tabsRef);
        const targetState = tabs.get(focusIntent.tabId);
        target =
          targetState?.webContentsId == null
            ? null
            : (webContents.fromId(targetState.webContentsId) ?? null);
        if (!target || target.isDestroyed()) return;
        yield* attempt(
          {
            operation: "reclaimKeyForUserFocus.focusGuest",
            tabId: focusIntent.tabId,
            webContentsId: target.id,
          },
          () => target?.focus(),
        ).pipe(Effect.ignore);
      }
      noteUserInput(`reclaimed-key:${tabId}`, yield* currentMillis);
      const modifiers = [
        ...(input.meta ? (["meta"] as const) : []),
        ...(input.shift ? (["shift"] as const) : []),
        ...(input.control ? (["control"] as const) : []),
        ...(input.alt ? (["alt"] as const) : []),
      ];
      yield* attempt(
        { operation: "reclaimKeyForUserFocus.send", tabId, webContentsId: target.id },
        () => {
          target!.sendInputEvent({ type: "keyDown", keyCode: input.key, modifiers });
          // Only a lone printable character should insert; a chord is a command.
          if (input.key.length === 1 && !input.meta && !input.control && !input.alt) {
            target!.sendInputEvent({ type: "char", keyCode: input.key, modifiers });
          }
          target!.sendInputEvent({ type: "keyUp", keyCode: input.key, modifiers });
        },
      ).pipe(Effect.ignore);
      yield* Effect.logInfo("Returned a keystroke to the user's last focused surface.", {
        tabId,
        focusKind: focusIntent.kind,
        key: input.key.length === 1 ? "<character>" : input.key,
      });
    });
    const beforeInput = (event: Electron.Event, input: Electron.Input): void => {
      if (!listenersActive) return;
      if (!isAgentOriginatedKey(tabId, input) && input.type === "keyDown") {
        returnFileChoosersToPerson(wc);
        // Known automation is excluded by the dispatch-origin check above.
        // Repeats and event rate cannot establish whether input is human.
        if (
          // Labelled apart from the preload's report of the same keystroke:
          // the storm rate is per label, and one key seen twice under one
          // label would read as double speed.
          noteUserInput(
            `guest-key-native:${tabId}`,
            inputClock.currentTimeMillisUnsafe(),
            input.isAutoRepeat === true,
          )
        ) {
          mutable.userInputGeneration++;
        }
      }
      // Never forward a chord the AGENT dispatched. This gate had no agent
      // check at all, while its sibling below took `expectedAgentInput` — so an
      // automated Cmd+V inside a guest was classified as an app shortcut and
      // replayed into the main window with sendInputEvent, pasting the agent's
      // clipboard into whatever the user had focused, typically the composer
      // (reported 2026-08-31). Preview automation must never produce input
      // outside its own guest.
      if (!isAgentOriginatedKey(tabId, input) && shouldForwardAppShortcut(input)) {
        event.preventDefault();
        runFork(forwardShortcut(input));
        return;
      }
      if (
        shouldReclaimGuestKeyForApp({
          focusIntent: mutable.userFocusIntent,
          currentTabId: tabId,
          // Same predicate as the shortcut gate above. The per-event list
          // alone under-reports: a paste or a typed sequence emits more key
          // events than are individually registered, so the extras looked
          // human here and were replayed into the app window.
          expectedAgentInput: isAgentOriginatedKey(tabId, input),
          inputType: input.type,
          key: input.key,
          guestEditorFocused: guestEditorFocusedTabs.has(tabId),
        })
      ) {
        event.preventDefault();
        runFork(reclaimKeyForUserFocus(input));
        return;
      }
      // The page keeps the key-up of a chord it already received the key-down
      // for; only the reclaimed key-down is suppressed above.
    };
    const consoleMessage = (
      event: Electron.Event<Electron.WebContentsConsoleMessageEventParams>,
    ): void => {
      if (!listenersActive) return;
      const parsed = parseWebContentsConsoleMessage(event);
      if (!parsed) return;
      runFork(appendLiveConsoleEntry(tabId, webContentsId, parsed).pipe(Effect.ignore));
    };
    const devToolsOpened = (): void => {
      if (!listenersActive) return;
      runFork(updateCurrentWebContents({ devToolsOpen: true }).pipe(Effect.ignore));
    };
    const devToolsClosed = (): void => {
      if (!listenersActive) return;
      runFork(updateCurrentWebContents({ devToolsOpen: false }).pipe(Effect.ignore));
    };
    const destroyed = (): void => {
      if (listenersActive) runFork(handleWebContentsDestroyed(tabId, webContentsId));
    };
    const contextMenu = (_event: Electron.Event, params: Electron.ContextMenuParams): void => {
      if (!listenersActive) return;
      const remoteWaiter = remoteContextMenuWaiters.get(tabId);
      if (remoteWaiter !== undefined) {
        remoteContextMenuWaiters.delete(tabId);
        remoteWaiter(params);
        return;
      }
      runFork(showGuestContextMenu(tabId, wc, params));
    };
    const didCreateWindow = (
      window: BrowserWindow,
      details?: { readonly options?: Electron.BrowserWindowConstructorOptions },
    ): void => {
      const blankHandoff = details?.options?.show === false;
      if (!blankHandoff) raisePopupWindow(window);
      if (listenersActive) runFork(attachPopupWindow(tabId, wc.id, window, blankHandoff));
    };
    let detachSignInListeners: (() => void) | null = null;
    yield* Scope.addFinalizer(scope, Deferred.succeed(unavailable, undefined).pipe(Effect.asVoid));
    yield* Scope.addFinalizer(
      scope,
      attempt({ operation: "detachListeners", tabId, webContentsId }, () => {
        listenersActive = false;
        detachSignInListeners?.();
        detachSignInListeners = null;
        if (pendingFileChoosers.get(tabId)?.webContentsId === webContentsId) {
          pendingFileChoosers.delete(tabId);
        }
        if (wc.isDestroyed()) return;
        wc.off("did-navigate", navigationCommitted);
        wc.off("did-navigate-in-page", inPageNavigationCommitted);
        wc.off("did-start-navigation", navigationStarted);
        wc.off("page-title-updated", sync);
        wc.off("audio-state-changed", audioStateChanged);
        wc.off("did-start-loading", sync);
        wc.off("did-stop-loading", sync);
        wc.off("did-fail-load", failed);
        wc.off("before-input-event", beforeInput);
        wc.off("before-mouse-event", beforeMouse);
        wc.off("context-menu", contextMenu);
        wc.off("did-create-window", didCreateWindow);
        wc.off("console-message", consoleMessage);
        wc.off("devtools-opened", devToolsOpened);
        wc.off("devtools-closed", devToolsClosed);
        wc.off("destroyed", destroyed);
        wc.ipc.off(HUMAN_INPUT_CHANNEL, humanInput);
        wc.ipc.off(VIDEO_SOURCE_CHANGED_CHANNEL, videoSourceChanged);
        wc.off("zoom-changed", videoZoomChanged);
        guestEditorFocusedTabs.delete(tabId);
      }).pipe(Effect.ignore),
    );
    const install = Effect.fn("PreviewManager.installWebContentsListeners")(function* () {
      yield* attempt({ operation: "attachListeners", tabId, webContentsId: wc.id }, () => {
        wc.on("before-mouse-event", beforeMouse);
        wc.on("did-navigate", navigationCommitted);
        wc.on("did-navigate-in-page", inPageNavigationCommitted);
        wc.on("did-start-navigation", navigationStarted);
        wc.on("page-title-updated", sync);
        wc.on("audio-state-changed", audioStateChanged);
        wc.on("did-start-loading", sync);
        wc.on("did-stop-loading", sync);
        wc.on("did-fail-load", failed);
        wc.on("destroyed", destroyed);
        wc.on("console-message", consoleMessage);
        wc.on("devtools-opened", devToolsOpened);
        wc.on("devtools-closed", devToolsClosed);
        wc.on("did-create-window", didCreateWindow);
        wc.ipc.on(HUMAN_INPUT_CHANNEL, humanInput);
        wc.ipc.on(VIDEO_SOURCE_CHANGED_CHANNEL, videoSourceChanged);
        detachSignInListeners = installSignInListeners(tabId, wc);
        installSelectMenus(wc);
        wc.on("zoom-changed", videoZoomChanged);
        wc.setWindowOpenHandler(({ url, disposition, features, frameName, postBody }) => {
          if (!listenersActive) return { action: "deny" };
          // OAuth SDKs retain the child's WindowProxy so the provider can
          // message the opener and close the child, and some submit POST data
          // to it. Denying such a request returns null, which reads as a popup
          // blocker and turns the sign-in button into an apparent no-op. Every
          // other request becomes a sibling preview tab so the page stays in
          // the panel; see guestWindowOpenTarget.
          //
          // Chromium reports a direct `<a target="_blank">` click exactly like
          // a featureless `window.open(url, "_blank")`. The preload records the
          // direct-link URL before this synchronous callback.
          const requestedDirectTab = directNewTabIntent === url;
          directNewTabIntent = null;
          directNewTabIntentGeneration += 1;
          const hasWindowFeatures = features.trim().length > 0;
          const target = guestWindowOpenTarget({
            url,
            openerUrl: wc.getURL(),
            disposition,
            features,
            frameName,
            hasPostBody: postBody !== undefined,
            requestedDirectTab,
          });
          const isChildWindow = target !== "preview-tab";
          runFork(
            Effect.logInfo("Desktop preview handled a guest window-open request.", {
              tabId,
              webContentsId: wc.id,
              disposition,
              decision: target,
              requestedDirectTab,
              hasPostBody: postBody !== undefined,
              hasFeatures: hasWindowFeatures,
              frameTarget:
                frameName.trim().length === 0
                  ? "unnamed"
                  : frameName.toLowerCase() === "_blank"
                    ? "blank"
                    : "named",
            }),
          );
          if (isChildWindow) {
            // A child window is only ever as visible as its parent: macOS
            // hides it with a minimized Solla window and buries it under
            // whatever covers one. Parent it only to a window on screen.
            const parent =
              mutable.mainWindowForPopups &&
              !mutable.mainWindowForPopups.isDestroyed() &&
              mutable.mainWindowForPopups.isVisible() &&
              !mutable.mainWindowForPopups.isMinimized()
                ? mutable.mainWindowForPopups
                : undefined;
            return {
              action: "allow",
              // Centred on the app rather than wherever the OS would drop it.
              // The window itself has to stay real — the OAuth WindowProxy
              // contract above depends on it — but an unparented sign-in
              // window opening off to one side is easy to miss entirely.
              // `did-create-window` raises it; see raisePopupWindow.
              overrideBrowserWindowOptions: {
                autoHideMenuBar: true,
                center: true,
                // A blank window opens hidden until its page says where it
                // goes; `did-create-window` reads this to hand it off.
                ...(target === "blank-handoff" ? { show: false } : {}),
                ...(parent ? { parent, modal: false } : {}),
                webPreferences: previewPopupWebPreferences(url),
              },
            };
          }
          // Browser-style new-tab requests become durable sibling preview
          // sessions in the renderer. Never navigate the source tab as a
          // fallback: that makes target=_blank indistinguishable from a normal
          // link and destroys the page the user intentionally kept open.
          runFork(
            emitNewTabRequest({
              sourceTabId: tabId,
              url,
              ...(disposition === "background-tab" ? { background: true } : {}),
            }),
          );
          return { action: "deny" };
        });
        wc.on("before-input-event", beforeInput);
        wc.on("context-menu", contextMenu);
      });
      yield* Ref.update(attachedRef, (attached) =>
        replaceMap(attached, (copy) => {
          copy.set(webContentsId, { scope, unavailable });
        }),
      );
    });
    yield* install().pipe(Effect.onError(() => Scope.close(scope, Exit.void).pipe(Effect.ignore)));
  });

  const setMainWindow = Effect.fn("PreviewManager.setMainWindow")(function* (
    window: BrowserWindow,
  ) {
    yield* Ref.set(mainWindowRef, Option.some(window));
    mutable.mainWindowForPopups = window;
    mutable.mainWindowFocused = typeof window.isFocused !== "function" || window.isFocused();
    const mainWebContents = window.webContents;
    const mainRendererIpc = mainWebContents.ipc;
    // Observe the chord in the main renderer as well as in guest webviews. A
    // live UI update can move focus from the composer into a guest between the
    // press and release; remembering the press here lets that guest forward
    // the release instead of leaving dictation latched on.
    const observePushToTalk = (_event: Electron.Event, input: Electron.Input): void => {
      const pushToTalkPressed = isPushToTalkPress(input);
      const pushToTalkReleased = isPushToTalkRelease(input, mutable.pushToTalkInputActive);
      if (pushToTalkPressed) beginPushToTalkInput();
      // Only a physical key-down starts or extends the cooldown. Counting the
      // matching key-up and char packets made a single keystroke look like
      // several independent activity windows, and synthetic redispatches could
      // keep the gate open for themselves.
      if (pushToTalkReleased) finishPushToTalkInput();
      else if (input.type === "keyDown") {
        mutable.userFocusIntent = { kind: "app" };
        if (
          noteUserInput(
            "app-key",
            inputClock.currentTimeMillisUnsafe(),
            input.isAutoRepeat === true,
          )
        ) {
          mutable.userInputGeneration++;
        }
      }
    };
    mainWebContents.on("before-input-event", observePushToTalk);
    const stopPushToTalkForWindowDeparture = (): void => {
      mutable.mainWindowFocused = false;
      if (!mutable.pushToTalkInputActive && !mutable.forwardedPushToTalkActive) return;
      finishPushToTalkInput();
    };
    window.on("blur", stopPushToTalkForWindowDeparture);
    const refreshPresentedGuests = (): void => {
      mutable.mainWindowFocused = true;
      runFork(
        Effect.gen(function* () {
          const tabs = yield* SynchronizedRef.get(tabsRef);
          yield* Effect.forEach(
            tabs.values(),
            (tab) => {
              if (
                tab.webContentsId === null ||
                !activityLeases.has(tab.tabId, PreviewActivityConsumer.Ui)
              ) {
                return Effect.void;
              }
              const wc = webContents.fromId(tab.webContentsId);
              if (!wc || wc.isDestroyed()) return Effect.void;
              return attempt(
                {
                  operation: "mainWindow.focus.invalidatePresentedGuest",
                  tabId: tab.tabId,
                  webContentsId: wc.id,
                },
                () => wc.invalidate(),
              ).pipe(Effect.ignore);
            },
            { discard: true },
          );
        }),
      );
    };
    window.on("focus", refreshPresentedGuests);
    // `before-input-event` is keyboard-only, so a click into the composer left
    // no trace and automation was free to take the caret from someone who had
    // just placed it. `input-event` carries the pointer too.
    const observeUserPointer = (_event: Electron.Event, input: Electron.InputEvent): void => {
      if (!isDeliberateUserInputEvent(input.type)) return;
      // A click in the app's own window is the user claiming the keyboard back
      // from whatever a preview tab was holding.
      mutable.userFocusIntent = { kind: "app" };
      mutable.userInputGeneration++;
      // Deliberately does NOT arm the deferral cooldown. This observer cannot
      // see WHAT was clicked, so arming here held automation for 5s after any
      // click anywhere — reading through threads parked every agent and the
      // hold re-armed faster than it expired. The renderer reports the clicks
      // that matter (PREVIEW_USER_INPUT_CHANNEL, gated on a real typing
      // surface), and guest input arms on the guest's own webContents.
    };
    mainWebContents.on("input-event", observeUserPointer);
    const observeRendererUserInput = (_event: unknown, rawReport?: unknown): void => {
      mutable.userFocusIntent = { kind: "app" };
      // The preload says what it saw (key or pointer, repeat or not, which
      // key or pointer type) so a runaway source can be named from the error
      // alone; an old preload sends no report and reads as plain typing.
      const report = describeRendererUserInput(rawReport);
      if (noteUserInput(report.source, inputClock.currentTimeMillisUnsafe(), report.repeat)) {
        mutable.userInputGeneration++;
      }
    };
    // The preload reports trusted pointer/key presses from the renderer. Keep
    // the native observers above as coverage for events Chromium handles
    // before DOM dispatch (shortcuts, wheel input, and platform gestures).
    mainRendererIpc?.on(PREVIEW_USER_INPUT_CHANNEL, observeRendererUserInput);
    window.once("closed", () => {
      // BrowserWindow.webContents can itself throw after the native window has
      // closed. Keep the captured wrapper and only detach while it is alive;
      // Chromium releases all listeners with a destroyed WebContents anyway.
      if (!mainWebContents.isDestroyed()) {
        mainWebContents.off("before-input-event", observePushToTalk);
        mainWebContents.off("input-event", observeUserPointer);
        mainRendererIpc?.off(PREVIEW_USER_INPUT_CHANNEL, observeRendererUserInput);
      }
      window.off("blur", stopPushToTalkForWindowDeparture);
      window.off("focus", refreshPresentedGuests);
      if (mutable.mainWindowForPopups === window) mutable.mainWindowForPopups = null;
      mutable.mainWindowFocused = false;
      mutable.forwardedPushToTalkActive = false;
      mutable.pushToTalkInputActive = false;
      mutable.pushToTalkInputGeneration += 1;
      runFork(closeAllPictureInPicture());
    });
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

  /**
   * How long one guest may take to be foregrounded before it is treated as
   * unavailable.
   *
   * Generous relative to the work (a CDP round trip to a healthy guest is
   * milliseconds) and small relative to the damage: this runs under a global
   * mutex, so the wait is paid by every other tab.
   */
  const AUTOMATION_FOREGROUND_ACTIVATION_TIMEOUT_MS = 4_000;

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

  const media = makePreviewMediaOperations(ctx, pictureInPicturePreloadPath);
  mediaOps = media;
  const {
    captureScreenshot,
    startRemoteFrames,
    stopRemoteFrames,
    openPictureInPicture,
    getTabVideoSource,
    getTabAudioSource,
    startRecording,
    stopRecording,
    saveRecording,
  } = media;

  const snapshotOps = makePreviewAutomationSnapshotOperations(ctx, media);
  const { readAutomationStatus, automationSnapshot } = snapshotOps;

  const actionOps = makePreviewAutomationActionOperations(ctx, {
    expectAgentInput,
    registerSynchronousAgentKey,
    unregisterSynchronousAgentKey,
    directAgentKeyTabs,
  });
  const {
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
  } = actionOps;

  const subscribe = <A>(
    ref: Ref.Ref<ReadonlySet<A>>,
    listener: A,
  ): Effect.Effect<void, never, Scope.Scope> =>
    Effect.acquireRelease(
      Ref.update(ref, (listeners) => new Set([...listeners, listener])),
      () =>
        Ref.update(ref, (listeners) => {
          const next = new Set(listeners);
          next.delete(listener);
          return next;
        }),
    ).pipe(Effect.asVoid);

  const destroy = Effect.fn("PreviewManager.destroy")(function* () {
    const foregroundExpiry = mutable.automationForegroundExpiryFiber;
    mutable.automationForegroundExpiryFiber = undefined;
    mutable.automationForegroundActive = false;
    if (foregroundExpiry) yield* Fiber.interrupt(foregroundExpiry);
    const tabs = yield* SynchronizedRef.get(tabsRef);
    yield* Effect.forEach(tabs.keys(), closeTab, { discard: true });
    const remainingDiagnosticsFibers = [...diagnosticsPublishFibers.values()];
    diagnosticsPublishFibers.clear();
    lastDiagnosticsPublishMs.clear();
    cdpDiagnosticsWebContentsIds.clear();
    yield* Effect.forEach(remainingDiagnosticsFibers, Fiber.interrupt, { discard: true });
    yield* Effect.all(
      [
        Ref.set(listenersRef, new Set()),
        Ref.set(videoSourceListenersRef, new Set()),
        Ref.set(expectedAgentInputsRef, new Map()),
        Ref.set(pointerEventListenersRef, new Set()),
        Ref.set(newTabRequestListenersRef, new Set()),
        Ref.set(recordingFrameListenersRef, new Set()),
        Ref.set(remoteFrameListenersRef, new Set()),
      ],
      { discard: true },
    );
  });

  yield* Effect.addFinalizer(() => destroy().pipe(Effect.ignore));

  return {
    automationClick,
    automationContextMenu,
    automationDrag,
    automationEvaluate,
    automationPress,
    automationScroll,
    automationSnapshot,
    automationStatus: (tabId: string) =>
      readAutomationStatus(tabId).pipe(
        Effect.map((status) => redactFilledSecrets(status, filledSecretsByTab.get(tabId))),
      ),
    automationType,
    automationFillCredential,
    refreshPasskeyGuests,
    fillPasswordForPerson,
    setAccountPrompts: (tabId: string, prompts: ReadonlyArray<PreviewAccountPrompt>) =>
      runFork(update(tabId, { accountPrompts: prompts }).pipe(Effect.ignore)),
    subscribeSignInSignals: (listener: (signal: SignInSignal) => void) => {
      signInListeners.add(listener);
    },
    automationUpload,
    automationSelectOption,
    automationWaitFor,
    automationWaitForDownload,
    cancelPickElement,
    captureScreenshot,
    closeTab,
    copyArtifactToClipboard,
    createTab,
    goBack,
    goForward,
    hardReload,
    navigate,
    openPictureInPicture,
    openDevTools,
    toggleDevTools,
    clearDiagnostics,
    pickElement,
    refresh,
    registerWebview,
    renewAutomationForeground,
    setUiActivity,
    resetZoom: (tabId: string) => applyZoom(tabId, () => DEFAULT_ZOOM_FACTOR),
    revealArtifact,
    revealDownload,
    answerDownloadApproval,
    setTabController,
    saveRecording,
    setAnnotationTheme,
    setColorScheme,
    setMainWindow,
    getTabAudioSource,
    getTabVideoSource,
    startRemoteFrames,
    stopRemoteFrames,
    refreshRemoteFrame,
    startRecording,
    closePictureInPicture,
    stopRecording,
    subscribeRemoteFrames: (listener: RemoteFrameListener) =>
      subscribe(remoteFrameListenersRef, listener),
    subscribePointerEvents: (listener: PointerEventListener) =>
      subscribe(pointerEventListenersRef, listener),
    subscribeNewTabRequests: (listener: NewTabRequestListener) =>
      subscribe(newTabRequestListenersRef, listener),
    subscribeRecordingFrames: (listener: RecordingFrameListener) =>
      subscribe(recordingFrameListenersRef, listener),
    subscribeStateChanges: (listener: Listener) => subscribe(listenersRef, listener),
    subscribeVideoSourceChanges: (listener: VideoSourceListener) =>
      subscribe(videoSourceListenersRef, listener),
    zoomIn: (tabId: string) => applyZoom(tabId, (current) => nextZoomLevel(current, "in")),
    zoomOut: (tabId: string) => applyZoom(tabId, (current) => nextZoomLevel(current, "out")),
  };
});

export class PreviewManager extends Context.Service<
  PreviewManager,
  {
    readonly setMainWindow: (window: BrowserWindow) => Effect.Effect<void, PreviewManagerError>;
    readonly getBrowserSession: (scope: string) => Effect.Effect<Session, PreviewManagerError>;
    readonly isBrowserPartition: (partition: string) => boolean;
    readonly createTab: (tabId: string) => Effect.Effect<PreviewTabState, PreviewManagerError>;
    readonly closeTab: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly registerWebview: (
      tabId: string,
      webContentsId: number,
    ) => Effect.Effect<void, PreviewManagerError>;
    readonly renewAutomationForeground: () => Effect.Effect<void, PreviewManagerError>;
    readonly setUiActivity: (
      tabId: string,
      leaseId: string,
      active: boolean,
    ) => Effect.Effect<void, PreviewManagerError>;
    readonly navigate: (tabId: string, url: string) => Effect.Effect<void, PreviewManagerError>;
    readonly goBack: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly goForward: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly refresh: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly zoomIn: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly zoomOut: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly resetZoom: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly hardReload: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly setColorScheme: (
      tabId: string,
      colorScheme: DesktopPreviewColorScheme,
    ) => Effect.Effect<void, PreviewManagerError>;
    readonly openDevTools: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly toggleDevTools: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly clearDiagnostics: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly clearCookies: () => Effect.Effect<void, PreviewManagerError>;
    readonly clearCache: () => Effect.Effect<void, PreviewManagerError>;
    /** Forget every site remembered by "Allow for this domain". */
    readonly forgetDownloadDomains: () => Effect.Effect<void>;
    readonly getBrowserPartition: (scope: string) => Effect.Effect<string, PreviewManagerError>;
    readonly reconcileBrowserProfiles: (inventory: BrowserProfileInventory) => Effect.Effect<void>;
    readonly setDownloadDirectory: (
      scope: string,
      directory: string,
      threadId?: string,
    ) => Effect.Effect<void, PreviewOperationError>;
    readonly revealDownload: (downloadPath: string) => Effect.Effect<void, PreviewManagerError>;
    readonly answerDownloadApproval: (
      id: string,
      decision: "allow-domain" | "allow-once" | "deny",
    ) => Effect.Effect<void>;
    /** The server's controller for a tab, relayed by the renderer (see setTabController in the bridge). */
    readonly setTabController: (
      tabId: string,
      controller: "agent" | "user" | null,
    ) => Effect.Effect<void>;
    readonly setAnnotationTheme: (
      theme: DesktopPreviewAnnotationTheme,
    ) => Effect.Effect<void, PreviewManagerError>;
    readonly pickElement: (
      tabId: string,
    ) => Effect.Effect<PreviewAnnotationPayload | null, PreviewManagerError>;
    readonly cancelPickElement: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly captureScreenshot: (
      tabId: string,
    ) => Effect.Effect<DesktopPreviewScreenshotArtifact, PreviewManagerError>;
    readonly revealArtifact: (path: string) => Effect.Effect<void, PreviewManagerError>;
    readonly copyArtifactToClipboard: (path: string) => Effect.Effect<void, PreviewManagerError>;
    readonly openPictureInPicture: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly closePictureInPicture: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly startRecording: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly getTabAudioSource: (tabId: string) => Effect.Effect<string | null>;
    readonly getTabVideoSource: (
      tabId: string,
      requesterWebContentsId: number,
    ) => Effect.Effect<DesktopPreviewVideoSource | null>;
    /** Streams a tab to remote viewers; see `subscribeRemoteFrames`. */
    readonly startRemoteFrames: (
      tabId: string,
      size: { readonly maxWidth: number; readonly maxHeight: number },
    ) => Effect.Effect<void, PreviewManagerError>;
    readonly stopRemoteFrames: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly refreshRemoteFrame: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly stopRecording: (tabId: string) => Effect.Effect<void, PreviewManagerError>;
    readonly saveRecording: (
      tabId: string,
      mimeType: string,
      data: Uint8Array,
    ) => Effect.Effect<DesktopPreviewRecordingArtifact, PreviewManagerError>;
    readonly automationStatus: (
      tabId: string,
    ) => Effect.Effect<DesktopPreviewAutomationStatus, PreviewManagerError>;
    readonly automationSnapshot: (
      tabId: string,
      thumbnail?: true,
    ) => Effect.Effect<PreviewAutomationSnapshot, PreviewManagerError>;
    readonly automationClick: (
      tabId: string,
      input: PreviewAutomationClickInput,
      options?: AutomationInputOptions,
    ) => Effect.Effect<void, PreviewManagerError>;
    readonly automationDrag: (
      tabId: string,
      input: PreviewAutomationDragInput,
      options?: AutomationInputOptions,
    ) => Effect.Effect<void, PreviewManagerError>;
    readonly automationContextMenu: (
      tabId: string,
      input: PreviewAutomationContextMenuInput,
      options?: AutomationInputOptions,
    ) => Effect.Effect<PreviewAutomationContextMenuResult, PreviewManagerError>;
    readonly automationType: (
      tabId: string,
      input: PreviewAutomationTypeInput,
      options?: AutomationInputOptions,
    ) => Effect.Effect<void, PreviewManagerError>;
    readonly fillPasswordForPerson: (
      tabId: string,
      origin: string,
      secret: string,
      username?: string,
    ) => Effect.Effect<void, PreviewManagerError>;
    readonly setAccountPrompts: (
      tabId: string,
      prompts: ReadonlyArray<PreviewAccountPrompt>,
    ) => void;
    readonly subscribeSignInSignals: (listener: (signal: SignInSignal) => void) => void;
    readonly browserAccounts: BrowserAccountTracker;
    readonly browserProfileKind: (directory: string) => "project" | "agent" | null;
    readonly browserProfileCounts: () => Effect.Effect<{
      readonly profiles: number;
      readonly retired: number;
      readonly encrypted: number;
    }>;
    readonly browserProfileDirectory: (scope: string) => Effect.Effect<string, PreviewManagerError>;
    readonly subscribeAccountEvents: (listener: (event: PreviewAccountEvent) => void) => void;
    /** Applies a change of passkey sites or passkeys to the guests open now. */
    readonly refreshPasskeyGuests: () => Effect.Effect<void>;
    readonly automationFillCredential: (
      tabId: string,
      kind: PreviewCredentialKind,
      input: PreviewAutomationTypeInput,
      options?: AutomationInputOptions,
    ) => Effect.Effect<void, PreviewManagerError>;
    readonly automationUpload: (
      tabId: string,
      input: PreviewAutomationUploadInput,
    ) => Effect.Effect<PreviewAutomationUploadResult, PreviewManagerError>;
    readonly automationSelectOption: (
      tabId: string,
      input: PreviewAutomationSelectOptionInput,
    ) => Effect.Effect<PreviewAutomationSelectOptionResult, PreviewManagerError>;
    readonly automationPress: (
      tabId: string,
      input: PreviewAutomationPressInput,
      options?: AutomationInputOptions,
    ) => Effect.Effect<void, PreviewManagerError>;
    readonly automationScroll: (
      tabId: string,
      input: PreviewAutomationScrollInput,
    ) => Effect.Effect<void, PreviewManagerError>;
    readonly automationEvaluate: (
      tabId: string,
      input: PreviewAutomationEvaluateInput,
    ) => Effect.Effect<unknown, PreviewManagerError>;
    readonly automationWaitFor: (
      tabId: string,
      input: PreviewAutomationWaitForInput,
    ) => Effect.Effect<void, PreviewManagerError>;
    readonly automationWaitForDownload: (
      tabId: string,
      input: { readonly timeoutMs?: number | undefined },
    ) => Effect.Effect<PreviewAutomationWaitForDownloadResult, PreviewManagerError>;
    readonly subscribeStateChanges: (listener: Listener) => Effect.Effect<void, never, Scope.Scope>;
    readonly subscribeVideoSourceChanges: (
      listener: VideoSourceListener,
    ) => Effect.Effect<void, never, Scope.Scope>;
    readonly subscribePointerEvents: (
      listener: PointerEventListener,
    ) => Effect.Effect<void, never, Scope.Scope>;
    readonly subscribeNewTabRequests: (
      listener: NewTabRequestListener,
    ) => Effect.Effect<void, never, Scope.Scope>;
    readonly subscribeRecordingFrames: (
      listener: RecordingFrameListener,
    ) => Effect.Effect<void, never, Scope.Scope>;
    readonly subscribeRemoteFrames: (
      listener: RemoteFrameListener,
    ) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("@t3tools/desktop/preview/Manager/PreviewManager") {}

export const make = Effect.gen(function* PreviewManagerMake() {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const browserSession = yield* BrowserSession.BrowserSession;
  const operations = yield* makeNativeOperations(
    environment.browserArtifactsDir,
    environment.path.join(environment.dirname, "preview-pip-preload.cjs"),
  );

  return PreviewManager.of({
    setMainWindow: operations.setMainWindow,
    getBrowserSession: Effect.fn("PreviewManager.getBrowserSession")(function* (scope) {
      return yield* browserSession
        .getSession(scope)
        .pipe(
          Effect.mapError(
            (cause) => new PreviewOperationError({ operation: "getBrowserSession", cause }),
          ),
        );
    }),
    isBrowserPartition: browserSession.isPartition,
    setDownloadDirectory: Effect.fn("PreviewManager.setDownloadDirectory")(
      function* (scope, directory, threadId) {
        yield* browserSession
          .setDownloadDirectory(scope, directory, threadId)
          .pipe(
            Effect.mapError(
              (cause) => new PreviewOperationError({ operation: "setDownloadDirectory", cause }),
            ),
          );
      },
    ),
    createTab: operations.createTab,
    closeTab: operations.closeTab,
    registerWebview: operations.registerWebview,
    renewAutomationForeground: operations.renewAutomationForeground,
    setUiActivity: operations.setUiActivity,
    navigate: operations.navigate,
    goBack: operations.goBack,
    goForward: operations.goForward,
    refresh: operations.refresh,
    zoomIn: operations.zoomIn,
    zoomOut: operations.zoomOut,
    resetZoom: operations.resetZoom,
    hardReload: operations.hardReload,
    setColorScheme: operations.setColorScheme,
    openDevTools: operations.openDevTools,
    toggleDevTools: operations.toggleDevTools,
    clearDiagnostics: operations.clearDiagnostics,
    clearCookies: Effect.fn("PreviewManager.clearCookies")(function* () {
      yield* browserSession
        .clearCookies()
        .pipe(
          Effect.mapError(
            (cause) => new PreviewOperationError({ operation: "clearCookies", cause }),
          ),
        );
    }),
    clearCache: Effect.fn("PreviewManager.clearCache")(function* () {
      yield* browserSession
        .clearCache()
        .pipe(
          Effect.mapError((cause) => new PreviewOperationError({ operation: "clearCache", cause })),
        );
    }),
    forgetDownloadDomains: Effect.fn("PreviewManager.forgetDownloadDomains")(function* () {
      yield* browserSession.forgetDownloadDomains();
    }),
    reconcileBrowserProfiles: browserSession.reconcileProfiles,
    getBrowserPartition: Effect.fn("PreviewManager.getBrowserPartition")(function* (scope) {
      return yield* browserSession
        .getPartition(scope)
        .pipe(
          Effect.mapError(
            (cause) => new PreviewOperationError({ operation: "getBrowserPartition", cause }),
          ),
        );
    }),
    setAnnotationTheme: operations.setAnnotationTheme,
    pickElement: operations.pickElement,
    cancelPickElement: operations.cancelPickElement,
    captureScreenshot: operations.captureScreenshot,
    revealArtifact: operations.revealArtifact,
    revealDownload: operations.revealDownload,
    answerDownloadApproval: operations.answerDownloadApproval,
    setTabController: operations.setTabController,
    copyArtifactToClipboard: operations.copyArtifactToClipboard,
    openPictureInPicture: operations.openPictureInPicture,
    closePictureInPicture: operations.closePictureInPicture,
    startRecording: operations.startRecording,
    getTabAudioSource: operations.getTabAudioSource,
    getTabVideoSource: operations.getTabVideoSource,
    startRemoteFrames: operations.startRemoteFrames,
    stopRemoteFrames: operations.stopRemoteFrames,
    refreshRemoteFrame: operations.refreshRemoteFrame,
    stopRecording: operations.stopRecording,
    saveRecording: operations.saveRecording,
    automationStatus: operations.automationStatus,
    automationSnapshot: operations.automationSnapshot,
    automationClick: operations.automationClick,
    automationDrag: operations.automationDrag,
    automationContextMenu: operations.automationContextMenu,
    automationType: operations.automationType,
    automationFillCredential: operations.automationFillCredential,
    refreshPasskeyGuests: operations.refreshPasskeyGuests,
    fillPasswordForPerson: operations.fillPasswordForPerson,
    setAccountPrompts: operations.setAccountPrompts,
    subscribeSignInSignals: operations.subscribeSignInSignals,
    browserAccounts: browserSession.accounts,
    browserProfileKind: browserSession.profileKind,
    browserProfileCounts: browserSession.profileCounts,
    browserProfileDirectory: Effect.fn("PreviewManager.browserProfileDirectory")(function* (scope) {
      return yield* browserSession
        .directoryForScope(scope)
        .pipe(
          Effect.mapError(
            (cause) => new PreviewOperationError({ operation: "browserProfileDirectory", cause }),
          ),
        );
    }),
    subscribeAccountEvents: browserSession.onAccountEvent,
    automationUpload: operations.automationUpload,
    automationSelectOption: operations.automationSelectOption,
    automationPress: operations.automationPress,
    automationScroll: operations.automationScroll,
    automationEvaluate: operations.automationEvaluate,
    automationWaitFor: operations.automationWaitFor,
    automationWaitForDownload: operations.automationWaitForDownload,
    subscribeStateChanges: operations.subscribeStateChanges,
    subscribeVideoSourceChanges: operations.subscribeVideoSourceChanges,
    subscribePointerEvents: operations.subscribePointerEvents,
    subscribeNewTabRequests: operations.subscribeNewTabRequests,
    subscribeRecordingFrames: operations.subscribeRecordingFrames,
    subscribeRemoteFrames: operations.subscribeRemoteFrames,
  });
}).pipe(Effect.withSpan("PreviewManager.make"));

export const layer = Layer.effect(PreviewManager, make);
