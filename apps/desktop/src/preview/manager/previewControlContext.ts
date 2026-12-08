import type { DesktopPreviewNewTabRequest, PreviewAutomationActionEvent } from "@t3tools/contracts";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import { BrowserWindow } from "electron";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SynchronizedRef from "effect/SynchronizedRef";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import { PreviewActivityLeases } from "../ActivityLeases.ts";
import * as BrowserPasskeyVault from "../BrowserPasskeyVault.ts";
import * as BrowserSession from "../BrowserSession.ts";
import { playwrightInjectedRuntimeInstallExpression } from "../PlaywrightInjectedRuntime.ts";
import { type NavigationAttempt, type PreviewTabState } from "../previewManagerHelpers.ts";
import { initialUserInputHoldState } from "../userInputHold.ts";
import { makePreviewControlDebugger } from "./previewControlDebugger.ts";
import { makePreviewControlDiagnostics } from "./previewControlDiagnostics.ts";
import { makePreviewControlPrimitives } from "./previewControlPrimitives.ts";
import { makePreviewControlSignInAndDownloads } from "./previewControlSignInAndDownloads.ts";
import {
  makePreviewControlTeardown,
  makePreviewControlWebContentsLookup,
} from "./previewControlWebContents.ts";
import {
  DEFAULT_ANNOTATION_THEME,
  type BrowserControlSession,
  type BrowserDiagnostics,
  type ExpectedAgentInput,
  type FrameCaptureSession,
  type Listener,
  type ManagedListeners,
  type NewTabRequestListener,
  type PickSession,
  type PictureInPictureSession,
  type PlaywrightExecutionContext,
  type PointerEventListener,
  type PopupWindowSession,
  type PreviewInputSignal,
  type PreviewLateHooks,
  type PreviewMutableState,
  type RecordingFrameListener,
  type RemoteFrameListener,
  type RemoteFrameSession,
  type SignInSignal,
  type VideoSourceListener,
} from "./previewHelpers.ts";

export const makePreviewControlContext = Effect.fn("PreviewManager.makeControlContext")(function* (
  artifactDirectory: string,
  lateHooks: PreviewLateHooks,
) {
  const mutable: PreviewMutableState = {
    mainWindowForPopups: null,
    userFocusIntent: { kind: "app" },
    lastUserGuestClick: null,
    forwardedPushToTalkActive: false,
    mainWindowFocused: true,
    pushToTalkInputActive: false,
    pushToTalkInputGeneration: 0,
    userInputHold: initialUserInputHoldState,
    userInputGeneration: 0,
    automationForegroundActive: false,
    automationForegroundExpiryFiber: undefined,
  };
  const fileSystem = yield* FileSystem.FileSystem;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const browserSession = yield* BrowserSession.BrowserSession;
  const passkeyVault = yield* BrowserPasskeyVault.BrowserPasskeyVault;
  const hostPlatform = yield* HostProcessPlatform;
  const path = yield* Path.Path;
  const parentScope = yield* Scope.Scope;
  const context = yield* Effect.context<never>();
  const runFork = Effect.runForkWith(context);
  const resolvedArtifactDirectory = path.resolve(artifactDirectory);
  const playwrightInstallExpression = yield* Effect.cached(
    playwrightInjectedRuntimeInstallExpression(),
  );

  const annotationThemeRef = yield* Ref.make(DEFAULT_ANNOTATION_THEME);
  const mainWindowRef = yield* Ref.make<Option.Option<BrowserWindow>>(Option.none());
  // Window-open handlers are synchronous, so keep a synchronous mirror of the
  // Effect Ref for parenting OAuth children to the app window.
  const tabsRef = yield* SynchronizedRef.make<ReadonlyMap<string, PreviewTabState>>(new Map());
  const attachedRef = yield* Ref.make<ReadonlyMap<number, ManagedListeners>>(new Map());
  /**
   * OAuth SDKs need a real child BrowserWindow and its synchronous WindowProxy.
   * Keep that native child associated with the durable preview tab so remote
   * screenshots and input follow the page the user can currently see.
   */
  const popupWindowsByTab = new Map<string, ReadonlyArray<PopupWindowSession>>();
  const popupTabByWebContentsId = new Map<number, string>();
  /** Hidden blank windows still waiting for an address; agents keep driving their opener. */
  const pendingBlankPopupIds = new Set<number>();
  const listenersRef = yield* Ref.make<ReadonlySet<Listener>>(new Set());
  const videoSourceListenersRef = yield* Ref.make<ReadonlySet<VideoSourceListener>>(new Set());
  const videoSelections = new Map<
    string,
    { readonly webContentsId: number | null; readonly zoomFactor: number }
  >();
  const pointerEventListenersRef = yield* Ref.make<ReadonlySet<PointerEventListener>>(new Set());
  const newTabRequestListenersRef = yield* Ref.make<ReadonlySet<NewTabRequestListener>>(new Set());
  const recordingFrameListenersRef = yield* Ref.make<ReadonlySet<RecordingFrameListener>>(
    new Set(),
  );
  const remoteFrameListenersRef = yield* Ref.make<ReadonlySet<RemoteFrameListener>>(new Set());
  /** Tabs remote viewers are watching, by tab id. */
  const remoteFrameSessions = new Map<string, RemoteFrameSession>();
  const pickSessionsRef = yield* Ref.make<ReadonlyMap<string, PickSession>>(new Map());
  const controlSessionsRef = yield* SynchronizedRef.make<
    ReadonlyMap<number, BrowserControlSession>
  >(new Map());
  const diagnosticsRef = yield* Ref.make<ReadonlyMap<number, BrowserDiagnostics>>(new Map());
  /** WebContents ids currently streaming diagnostics via an attached CDP session. */
  const cdpDiagnosticsWebContentsIds = new Set<number>();
  const diagnosticsPublishFibers = new Map<string, Fiber.Fiber<void, never>>();
  const lastDiagnosticsPublishMs = new Map<string, number>();
  /** The user's latest own click into a tab's guest page. */
  const claimGuestForUserClick = (tabId: string, atMs: number): void => {
    mutable.userFocusIntent = { kind: "guest", tabId };
    mutable.lastUserGuestClick = { tabId, atMs };
  };
  const expectedAgentInputsRef = yield* Ref.make<
    ReadonlyMap<string, ReadonlyArray<ExpectedAgentInput>>
  >(new Map());
  /**
   * `before-input-event` is synchronous, so it cannot consult the Effect Ref.
   * Keep only the exact key packet currently crossing the CDP boundary here;
   * it is removed as soon as that dispatch returns. The renderer-side report
   * still consumes the durable one-second entry above.
   */
  const synchronousAgentKeyInputs = new Map<string, ReadonlyArray<PreviewInputSignal>>();
  /** Until when a tab's guest input still belongs to the agent. */
  const agentInputWindows = new Map<string, number>();
  /** Guests whose page file pickers Chromium hands to us instead of showing. */
  const agentFileChooserWebContentsIds = new Set<number>();
  /** The picker a page opened for the agent, per tab, for `preview_upload` to fill. */
  const pendingFileChoosers = new Map<
    string,
    { readonly webContentsId: number; readonly backendNodeId: number; readonly openedAt: number }
  >();
  /** Tabs whose guest-side annotation editor currently holds focus. */
  const guestEditorFocusedTabs = new Set<string>();
  /**
   * A remote viewer's right-click, or an automation right drag, in flight per
   * tab. The guest's next `context-menu` goes here instead of popping a native
   * menu on the desktop, where whoever pressed the button could never see it.
   */
  const remoteContextMenuWaiters = new Map<string, (params: Electron.ContextMenuParams) => void>();
  const controlEpochRef = yield* Ref.make<ReadonlyMap<string, number>>(new Map());
  const actionTimelineRef = yield* Ref.make<
    ReadonlyMap<string, ReadonlyArray<PreviewAutomationActionEvent>>
  >(new Map());
  const actionSequenceRef = yield* Ref.make(0);
  const navigationSequenceRef = yield* Ref.make(0);
  const navigationAttemptsByTab = new Map<string, NavigationAttempt>();
  /**
   * Saved passwords filled into each tab. Evaluations and snapshots that read
   * one back (a password field's value, a serialized form, a GET login URL)
   * return it masked.
   */
  const filledSecretsByTab = new Map<string, Set<string>>();
  const signInListeners = new Set<(signal: SignInSignal) => void>();
  const guestsWithSelectMenus = new WeakSet<Electron.WebContents>();
  const pointerSequenceRef = yield* Ref.make(0);
  const frameCaptureSessionsRef = yield* SynchronizedRef.make<
    ReadonlyMap<string, FrameCaptureSession>
  >(new Map());
  const snapshotStageRequestsRef = yield* Ref.make<
    ReadonlyMap<
      string,
      {
        readonly tabId: string;
        readonly ready: Deferred.Deferred<void>;
      }
    >
  >(new Map());
  const snapshotStageSequenceRef = yield* Ref.make(0);
  const activityLeases = new PreviewActivityLeases();
  const pictureInPictureSessionsRef = yield* SynchronizedRef.make<
    ReadonlyMap<string, PictureInPictureSession>
  >(new Map());
  const pictureInPictureAspectRatiosRef = yield* Ref.make<ReadonlyMap<string, number>>(new Map());
  const pictureInPictureMutationSemaphore = yield* Semaphore.make(1);
  /**
   * One agent at a time may hold the keyboard and pointer. Concurrent agents
   * used to interleave their clicks and keystrokes into whichever window
   * happened to be focused at that instant; now they line up and each gets the
   * caret to itself for the length of one action.
   */
  const automationInputMutex = yield* Semaphore.make(1);
  const remotePreviewInputMutex = yield* Semaphore.make(1);
  const automationForegroundMutationMutex = yield* Semaphore.make(1);
  // Guests holding a passkey authenticator, by webContents id, and their tab.
  const passkeyGuestTabs = new Map<number, string>();
  const passkeyPickerSessions = new WeakSet<Electron.Session>();
  const automationForegroundWebContentsIds = new Set<number>();
  const closingTabIdsRef = yield* Ref.make<ReadonlySet<string>>(new Set());
  const playwrightExecutionContexts = new Map<string, PlaywrightExecutionContext>();
  const playwrightExecutionContextGenerations = new Map<string, number>();
  const tabLifecycleLocks = new Map<
    string,
    { readonly semaphore: Semaphore.Semaphore; users: number }
  >();
  const tabLifecycleGenerations = new Map<string, number>();
  const tabControllers = new Map<string, "agent" | "user">();

  const currentIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));
  const inputClock = yield* Clock.Clock;
  const currentMillis = Clock.currentTimeMillis;

  const primitives = makePreviewControlPrimitives({
    fileSystem,
    path,
    resolvedArtifactDirectory,
    runFork,
    mutable,
    activityLeases,
    frameCaptureSessionsRef,
    playwrightExecutionContexts,
    playwrightExecutionContextGenerations,
    tabLifecycleLocks,
  });

  const webContentsLookup = makePreviewControlWebContentsLookup({
    mutable,
    tabsRef,
    attachedRef,
    closingTabIdsRef,
    popupWindowsByTab,
    popupTabByWebContentsId,
    pendingBlankPopupIds,
  });

  const emitVideoSourceChanged = Effect.fn("PreviewManager.emitVideoSourceChanged")(function* (
    tabId: string,
  ) {
    const listeners = yield* Ref.get(videoSourceListenersRef);
    yield* Effect.forEach(
      listeners,
      (listener) => primitives.deliverEvent("video-source-change", tabId, () => listener(tabId)),
      { discard: true },
    );
  });

  const emit = Effect.fn("PreviewManager.emit")(function* (tabId: string, state: PreviewTabState) {
    const listeners = yield* Ref.get(listenersRef);
    yield* Effect.forEach(
      listeners,
      (listener) => primitives.deliverEvent("state-change", tabId, () => listener(tabId, state)),
      { discard: true },
    );
    const selected = {
      webContentsId: webContentsLookup.currentWebContentsForTab(state)?.id ?? null,
      zoomFactor: state.zoomFactor,
    };
    const previous = videoSelections.get(tabId);
    if (selected.webContentsId === null) videoSelections.delete(tabId);
    else videoSelections.set(tabId, selected);
    if (
      previous?.webContentsId !== selected.webContentsId ||
      previous?.zoomFactor !== selected.zoomFactor
    ) {
      yield* emitVideoSourceChanged(tabId);
    }
  });

  const emitNewTabRequest = Effect.fn("PreviewManager.emitNewTabRequest")(function* (
    request: DesktopPreviewNewTabRequest,
  ) {
    const listeners = yield* Ref.get(newTabRequestListenersRef);
    yield* Effect.forEach(
      listeners,
      (listener) =>
        primitives.deliverEvent("new-tab-request", request.sourceTabId, () => listener(request)),
      { discard: true },
    );
  });

  const update = Effect.fn("PreviewManager.update")(function* (
    tabId: string,
    patch: Partial<PreviewTabState>,
  ) {
    const updatedAt = yield* currentIso;
    const next = yield* SynchronizedRef.modify(tabsRef, (tabs) => {
      const current = tabs.get(tabId);
      if (!current) return [Option.none<PreviewTabState>(), tabs] as const;
      const state: PreviewTabState = { ...current, ...patch, updatedAt };
      return [
        Option.some(state),
        primitives.replaceMap(tabs, (copy) => {
          copy.set(tabId, state);
        }),
      ] as const;
    });
    if (Option.isSome(next)) yield* emit(tabId, next.value);
  });

  /**
   * Moves the "an agent is working here" mark onto one tab and off every other.
   *
   * Kept separate from `controller`, which is only "agent" while a single CDP
   * command is in flight and is back to "none" between them — a tab strip
   * watching it saw a flicker and nothing else. This mark survives between an
   * agent's actions and is only handed to another tab, so at most one tab ever
   * claims to be the one an agent is in.
   */
  const markAgentWorkingTab = Effect.fn("PreviewManager.markAgentWorkingTab")(function* (
    tabId: string,
  ) {
    const tabs = yield* SynchronizedRef.get(tabsRef);
    if (tabs.get(tabId)?.agentActive !== true) {
      yield* update(tabId, { agentActive: true });
    }
    for (const [otherTabId, tab] of tabs) {
      if (otherTabId !== tabId && tab.agentActive) {
        yield* update(otherTabId, { agentActive: false });
      }
    }
  });

  const signInAndDownloads = makePreviewControlSignInAndDownloads({
    browserSession,
    passkeyVault,
    tabsRef,
    popupTabByWebContentsId,
    filledSecretsByTab,
    signInListeners,
    guestsWithSelectMenus,
    tabControllers,
    runFork,
    update,
    requireWebContents: webContentsLookup.requireWebContents,
  });

  const diagnostics = makePreviewControlDiagnostics({
    browserSession,
    tabsRef,
    diagnosticsRef,
    cdpDiagnosticsWebContentsIds,
    diagnosticsPublishFibers,
    lastDiagnosticsPublishMs,
    filledSecretsByTab,
    currentIso,
    currentMillis,
    runFork,
    replaceMap: primitives.replaceMap,
    emit,
    mainTabIdForWebContents: webContentsLookup.mainTabIdForWebContents,
  });

  const debuggerControl = makePreviewControlDebugger(
    {
      parentScope,
      runFork,
      playwrightInstallExpression,
      mutable,
      tabsRef,
      recordingFrameListenersRef,
      remoteFrameListenersRef,
      remoteFrameSessions,
      controlSessionsRef,
      diagnosticsRef,
      cdpDiagnosticsWebContentsIds,
      agentFileChooserWebContentsIds,
      pendingFileChoosers,
      controlEpochRef,
      actionTimelineRef,
      actionSequenceRef,
      frameCaptureSessionsRef,
      activityLeases,
      automationForegroundMutationMutex,
      passkeyGuestTabs,
      automationForegroundWebContentsIds,
      playwrightExecutionContexts,
      playwrightExecutionContextGenerations,
      currentIso,
      currentMillis,
      attempt: primitives.attempt,
      attemptPromise: primitives.attemptPromise,
      nextCounter: primitives.nextCounter,
      replaceMap: primitives.replaceMap,
      recordActivityLeaseMetrics: primitives.recordActivityLeaseMetrics,
      invalidatePlaywrightExecutionContext: primitives.invalidatePlaywrightExecutionContext,
      invalidateDestroyedPlaywrightExecutionContext:
        primitives.invalidateDestroyedPlaywrightExecutionContext,
      deliverEvent: primitives.deliverEvent,
      update,
      markAgentWorkingTab,
      isCurrentWebContentsForTab: webContentsLookup.isCurrentWebContentsForTab,
      keepPasskeyFromEvent: signInAndDownloads.keepPasskeyFromEvent,
      requireWebContents: webContentsLookup.requireWebContents,
      ensureCurrentWebContents: webContentsLookup.ensureCurrentWebContents,
      whileWebContentsAvailable: webContentsLookup.whileWebContentsAvailable,
      tabIdForWebContents: webContentsLookup.tabIdForWebContents,
    },
    diagnostics,
    lateHooks,
  );

  const teardown = makePreviewControlTeardown({
    environment,
    tabsRef,
    attachedRef,
    pickSessionsRef,
    controlEpochRef,
    popupWindowsByTab,
    popupTabByWebContentsId,
    automationForegroundWebContentsIds,
    currentIso,
    invalidatePlaywrightExecutionContext: primitives.invalidatePlaywrightExecutionContext,
    markWebContentsUnavailable: webContentsLookup.markWebContentsUnavailable,
    detachControlSession: debuggerControl.detachControlSession,
    cancelTabDiagnosticsPublish: diagnostics.cancelTabDiagnosticsPublish,
    clearWebContentsDiagnostics: diagnostics.clearWebContentsDiagnostics,
    emit,
    update,
  });

  return {
    fileSystem,
    environment,
    browserSession,
    passkeyVault,
    hostPlatform,
    path,
    parentScope,
    context,
    runFork,
    resolvedArtifactDirectory,
    playwrightInstallExpression,
    annotationThemeRef,
    mainWindowRef,
    tabsRef,
    attachedRef,
    popupWindowsByTab,
    popupTabByWebContentsId,
    pendingBlankPopupIds,
    listenersRef,
    videoSourceListenersRef,
    videoSelections,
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
    ...diagnostics,
    claimGuestForUserClick,
    expectedAgentInputsRef,
    synchronousAgentKeyInputs,
    agentInputWindows,
    agentFileChooserWebContentsIds,
    pendingFileChoosers,
    guestEditorFocusedTabs,
    remoteContextMenuWaiters,
    controlEpochRef,
    actionTimelineRef,
    actionSequenceRef,
    navigationSequenceRef,
    navigationAttemptsByTab,
    filledSecretsByTab,
    signInListeners,
    guestsWithSelectMenus,
    pointerSequenceRef,
    frameCaptureSessionsRef,
    snapshotStageRequestsRef,
    snapshotStageSequenceRef,
    activityLeases,
    pictureInPictureSessionsRef,
    pictureInPictureAspectRatiosRef,
    pictureInPictureMutationSemaphore,
    automationInputMutex,
    remotePreviewInputMutex,
    automationForegroundMutationMutex,
    passkeyGuestTabs,
    passkeyPickerSessions,
    automationForegroundWebContentsIds,
    closingTabIdsRef,
    playwrightExecutionContexts,
    playwrightExecutionContextGenerations,
    tabLifecycleLocks,
    tabLifecycleGenerations,
    ...primitives,
    currentIso,
    inputClock,
    currentMillis,
    emitVideoSourceChanged,
    emit,
    emitNewTabRequest,
    update,
    markAgentWorkingTab,
    ...webContentsLookup,
    ...signInAndDownloads,
    disposeSessionListeners: () => {
      signInAndDownloads.dispose();
      diagnostics.dispose();
    },
    ...debuggerControl,
    ...teardown,
    mutable,
    tabControllers,
  };
});

export type PreviewControlContext = Effect.Success<ReturnType<typeof makePreviewControlContext>>;
