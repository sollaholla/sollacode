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
  DesktopPreviewAutomationWaitForDownloadResult,
  PreviewAccountEvent,
  PreviewAccountPrompt,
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
  PreviewCredentialKind,
} from "@t3tools/contracts";
import type { BrowserWindow, Session } from "electron";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as SynchronizedRef from "effect/SynchronizedRef";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import type { BrowserAccountTracker } from "./browserAccounts.ts";
import type { BrowserProfileInventory } from "./browserProfiles.ts";
import * as BrowserSession from "./BrowserSession.ts";
import { PreviewOperationError, PreviewManagerError } from "./PreviewErrors.ts";
import {
  BLANK_POPUP_REVEAL_MS,
  CODE_CREDENTIAL_INPUT_TYPES,
  DEFAULT_ZOOM_FACTOR,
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
  nextZoomLevel,
  type Listener,
  type VideoSourceListener,
  type RecordingFrameListener,
  type RemoteFrameListener,
  type NewTabRequestListener,
  type PointerEventListener,
  type PreviewLateHooks,
  type SignInSignal,
} from "./manager/previewHelpers.ts";
import { makePreviewControlContext } from "./manager/previewControlContext.ts";
import { makePreviewMediaOperations } from "./manager/previewMediaAndPip.ts";
import {
  makePreviewForegroundAndPasskeyOperations,
  type PreviewForegroundAndPasskeyOperations,
} from "./manager/previewForegroundAndPasskeys.ts";
import {
  makePreviewInputAndPopupOperations,
  type PreviewInputAndPopupOperations,
} from "./manager/previewInputAndPopups.ts";
import { makePreviewGuestListenerOperations } from "./manager/previewGuestListeners.ts";
import { makePreviewTabLifecycleOperations } from "./manager/previewTabLifecycle.ts";
import { makePreviewAutomationSnapshotOperations } from "./manager/previewAutomationSnapshot.ts";
import { makePreviewAutomationActionOperations } from "./manager/previewAutomationActions.ts";

const makeNativeOperations = Effect.fn("PreviewManager.makeOperations")(function* (
  artifactDirectory: string,
  pictureInPicturePreloadPath: string,
) {
  let mediaOps: ReturnType<typeof makePreviewMediaOperations> | undefined;
  let foregroundOps: PreviewForegroundAndPasskeyOperations | undefined;
  let inputAndPopupOps: PreviewInputAndPopupOperations | undefined;
  const lateHooks: PreviewLateHooks = {
    syncPasskeysForGuest: (tabId, wc, url) =>
      foregroundOps ? foregroundOps.syncPasskeysForGuest(tabId, wc, url) : Effect.void,
    activateAutomationForegroundForTab: (tabId, wc) =>
      foregroundOps ? foregroundOps.activateAutomationForegroundForTab(tabId, wc) : Effect.void,
    refreshRemoteFrame: (tabId) => (mediaOps ? mediaOps.refreshRemoteFrame(tabId) : Effect.void),
    holdFileChoosersForAgent: (tabId, wc, send) =>
      inputAndPopupOps ? inputAndPopupOps.holdFileChoosersForAgent(tabId, wc, send) : Effect.void,
  };

  const ctx = yield* makePreviewControlContext(artifactDirectory, lateHooks);
  const {
    runFork,
    tabsRef,
    listenersRef,
    videoSourceListenersRef,
    pointerEventListenersRef,
    newTabRequestListenersRef,
    recordingFrameListenersRef,
    remoteFrameListenersRef,
    cdpDiagnosticsWebContentsIds,
    diagnosticsPublishFibers,
    lastDiagnosticsPublishMs,
    expectedAgentInputsRef,
    filledSecretsByTab,
    signInListeners,
    update,
    fillPasswordForPerson,
    cancelPickElement,
    mutable,
    answerDownloadApproval,
    disposeSessionListeners,
  } = ctx;

  const media = makePreviewMediaOperations(ctx, pictureInPicturePreloadPath);
  mediaOps = media;
  const {
    captureScreenshot,
    startRemoteFrames,
    stopRemoteFrames,
    refreshRemoteFrame,
    openPictureInPicture,
    closePictureInPicture,
    getTabVideoSource,
    getTabAudioSource,
    startRecording,
    stopRecording,
    saveRecording,
  } = media;

  const foreground = makePreviewForegroundAndPasskeyOperations(ctx);
  foregroundOps = foreground;
  const { refreshPasskeyGuests, renewAutomationForeground, setColorScheme } = foreground;

  const inputAndPopups = makePreviewInputAndPopupOperations(ctx, foreground, media);
  inputAndPopupOps = inputAndPopups;
  const {
    expectAgentInput,
    registerSynchronousAgentKey,
    unregisterSynchronousAgentKey,
    directAgentKeyTabs,
    setMainWindow,
  } = inputAndPopups;

  const guestListeners = makePreviewGuestListenerOperations(ctx, foreground, inputAndPopups);
  const tabLifecycle = makePreviewTabLifecycleOperations(ctx, foreground, guestListeners, media);
  const {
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
  } = tabLifecycle;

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
    disposeSessionListeners();
    signInListeners.clear();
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
      return () => {
        signInListeners.delete(listener);
      };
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
    readonly subscribeSignInSignals: (listener: (signal: SignInSignal) => void) => () => void;
    readonly browserAccounts: BrowserAccountTracker;
    readonly browserProfileKind: (directory: string) => "project" | "agent" | null;
    readonly browserProfileCounts: () => Effect.Effect<{
      readonly profiles: number;
      readonly retired: number;
      readonly encrypted: number;
    }>;
    readonly browserProfileDirectory: (scope: string) => Effect.Effect<string, PreviewManagerError>;
    readonly subscribeAccountEvents: (listener: (event: PreviewAccountEvent) => void) => () => void;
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
    ) => Effect.Effect<DesktopPreviewAutomationWaitForDownloadResult, PreviewManagerError>;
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
