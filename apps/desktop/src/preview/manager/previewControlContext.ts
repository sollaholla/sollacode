import type {
  DesktopPreviewNewTabRequest,
  DesktopPreviewRecordingFrame,
  DesktopPreviewRemoteFrame,
  PreviewAutomationActionEvent,
  PreviewAutomationConsoleEntry,
  PreviewAutomationNetworkEntry,
} from "@t3tools/contracts";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import { BrowserWindow, webContents, webFrameMain } from "electron";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as Scope from "effect/Scope";
import * as SynchronizedRef from "effect/SynchronizedRef";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import { recordWindowsDesktopShutdown } from "../../app/DesktopShutdownDiagnostics.ts";
import { PreviewActivityConsumer, PreviewActivityLeases } from "../ActivityLeases.ts";
import { armUserInputHold, isUserInputStorm, initialUserInputHoldState } from "../userInputHold.ts";
import * as BrowserPasskeyVault from "../BrowserPasskeyVault.ts";
import * as BrowserSession from "../BrowserSession.ts";
import { passkeyCredentialFromEvent } from "../passkeyAuthenticator.ts";
import { classifyPreviewNetworkResponse } from "../CloudflareChallenge.ts";
import {
  parseSignInAttemptPayload,
  parseSignInPagePayload,
  parseSignInUsernamePayload,
  resolveTrustedSignInOrigin,
} from "../signInSignalValidation.ts";
import {
  SIGN_IN_ATTEMPT_CHANNEL,
  SIGN_IN_PAGE_CHANNEL,
  SIGN_IN_RECHECK_CHANNEL,
  SIGN_IN_USERNAME_CHANNEL,
} from "../GuestProtocol.ts";
import {
  composeFrameTransform,
  FOCUSED_CROSS_ORIGIN_FRAME_EXPRESSION,
  frameAtPointExpression,
  type FramePoint,
  type FrameTransform,
  IDENTITY_FRAME_TRANSFORM,
  isFrameHitGeometry,
  MAX_FRAME_ROUTING_DEPTH,
  toFramePoint,
  trackFrameTarget,
} from "../frameInputRouting.ts";
import { GUEST_SELECT_MENU_SOURCE } from "../GuestSelectMenu.ts";
import { playwrightInjectedRuntimeInstallExpression } from "../PlaywrightInjectedRuntime.ts";

import {
  PreviewAutomationSelectorKind,
  previewAutomationEvaluationDetail,
  PreviewTabNotFoundError,
  PreviewWebContentsNotFoundError,
  PreviewWebviewNotInitializedError,
  PreviewOperationError,
  isPreviewOperationError,
  PreviewArtifactPathOutsideDirectoryError,
  PreviewAutomationDevToolsOpenError,
  PreviewAutomationDebuggerAttachedError,
  PreviewAutomationEvaluationError,
  PreviewAutomationInvalidSelectorError,
  PreviewAutomationControlInterruptedError,
  PreviewManagerError,
  isPreviewAutomationControlInterruptedError,
  isPreviewAutomationEvaluationError,
  isPreviewAutomationInvalidSelectorError,
} from "../PreviewErrors.ts";
import {
  DIAGNOSTIC_BUFFER_LIMIT,
  passkeyLeaseId,
  redactFilledSecrets,
  type NavigationAttempt,
  type PreviewTabState,
} from "../previewManagerHelpers.ts";

import {
  previewActivityLeasesCurrent,
  encodeUnknownJson,
  DEFAULT_ANNOTATION_THEME,
  MAX_DIAGNOSTIC_TEXT_CHARS,
  MAX_DIAGNOSTIC_SOURCE_CHARS,
  MAX_DIAGNOSTIC_URL_CHARS,
  MAX_DIAGNOSTIC_ERROR_CHARS,
  boundDiagnosticString,
  emptyBrowserDiagnostics,
  isInteractiveCdpResourceType,
  sendDebuggerCommand,
  type CdpEvaluationResult,
  type PreviewOperationContext,
  type Listener,
  type VideoSourceListener,
  type RecordingFrameListener,
  type RemoteFrameListener,
  type NewTabRequestListener,
  type RemoteFrameSession,
  type PreviewInputSignal,
  type ManagedListeners,
  type PopupWindowSession,
  type FrameCaptureConsumer,
  type FrameCaptureSession,
  type PictureInPictureSession,
  type PickSession,
  type BrowserControlSession,
  type PlaywrightExecutionContext,
  type DebuggerEvaluationOptions,
  type BrowserDiagnostics,
  type PointerEventListener,
  type ExpectedAgentInput,
  type SendCommand,
  type SignInSignal,
  type PreviewMutableState,
  type PreviewLateHooks,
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
  const DIAGNOSTICS_PUBLISH_INTERVAL_MS = 120;
  /**
   * Where the user last deliberately put their keyboard: the app's own window,
   * or a guest page they clicked into. Only their own clicks move this — an
   * agent's do not, so automation cannot quietly reassign the keyboard.
   */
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
  /**
   * Until when a tab's guest input still belongs to the agent.
   *
   * Per-event matching alone could never work: one click dispatches three CDP
   * events (mouseMoved, mousePressed, mouseReleased) against a single
   * expectation, and a drag interpolates 8 moves per segment against one. Every
   * unmatched signal fell through to `handleHumanInput`, which armed
   * `lastUserInputAtMs`, flipped `controller` to "human", and pointed
   * `mutable.userFocusIntent` at the guest — so automation deferred to ITSELF, the
   * "waiting for you" state latched with nobody touching the machine, and the
   * keystroke-reclaim path then forwarded presses into the app window with
   * `sendInputEvent` (reported 2026-08-31: the app icon lighting up mid-run).
   * A window covers every event an action emits, however many that is.
   */
  const agentInputWindows = new Map<string, number>();
  /**
   * Guests whose page file pickers Chromium hands to us instead of showing.
   * An agent's click or key turns this on, since an agent can never work a
   * native picker and one left open sits over the person's window; the
   * person's own click or key turns it off before the page sees it, so they
   * get the real picker.
   */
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
  // The renderer releases its visible-surface lease through React + IPC after
  // BrowserWindow blur. Track native focus too so a snapshot cannot mistake
  // that short handoff window for a currently presented compositor surface.
  // Kept separate from shortcut forwarding so a forwarded key-up cannot open
  // the automation gate before the main window records its release timestamp.
  /** Epoch millis of the last key the user pressed in the app's own window. */
  /**
   * The hold's memory of the user's input: the timestamp the deferral reads,
   * which observer armed it, and the repeat/storm rules that decide whether an
   * event counts (see mutable.userInputHold.ts).
   *
   * The hold itself is one timestamp, so a 50s wait that fails reads the same
   * whether a person typed for 50s or a runaway signal keeps re-arming it.
   * Reported 2026-09-12 (an agent fleet): every action held for the full
   * deadline, over hours, with nothing dispatched; 0.1.546's diagnostics then
   * showed ~24 renderer events a second with nobody typing.
   */
  /** Records the input; true when it counted (moved the hold's timestamp). */
  const noteUserInput = (source: string, atMs: number, repeat = false): boolean => {
    const next = armUserInputHold(mutable.userInputHold, { source, atMs, repeat });
    const counted = next.armCount !== mutable.userInputHold.armCount;
    const previousObservedAt = mutable.userInputHold.sources.get(source)?.recentAtMs.at(-1) ?? atMs;
    if (
      isUserInputStorm(next, source, atMs) &&
      !isUserInputStorm(mutable.userInputHold, source, previousObservedAt)
    ) {
      // One record on crossing the sustained-rate threshold, never per input.
      // The observer family and repeat flag contain no typed text or key code.
      runFork(
        Effect.logWarning(
          "Preview input observer has sustained activity; protection remains active.",
          {
            observer: source.split(":")[0],
            repeat,
            observedInputs: next.armCount,
            origin: "unresolved",
          },
        ),
      );
    }
    mutable.userInputHold = next;
    return counted;
  };
  const recordActivityLeaseMetrics = Effect.fn("PreviewManager.recordActivityLeaseMetrics")(
    function* () {
      const snapshot = activityLeases.snapshot();
      for (const consumer of Object.values(PreviewActivityConsumer)) {
        yield* Metric.update(
          Metric.withAttributes(previewActivityLeasesCurrent, [["consumer", consumer]]),
          snapshot.byConsumer.get(consumer) ?? 0,
        );
      }
    },
  );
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
  /**
   * A guest can be torn down at any suspension point: the user closes a tab,
   * switches threads, the renderer crashes, or we remount the webview. Calling
   * into a destroyed WebContents is a use-after-free in the browser process,
   * not a catchable exception — it takes the whole app down with SIGSEGV at
   * 0x10 on CrBrowserMain (seen on 0.1.332 and again on 0.1.399, both moments
   * after an agent woke the guest fleet at once). Every native call in this
   * file routes through the helpers below and names the WebContents it targets,
   * so the liveness check belongs here rather than at each of the call sites.
   */
  const isWebContentsGone = (errorContext: PreviewOperationContext): boolean => {
    const webContentsId = errorContext.webContentsId;
    if (webContentsId === undefined) return false;
    const target = webContents.fromId(webContentsId);
    return target === undefined || target === null || target.isDestroyed();
  };
  const webContentsGoneError = (errorContext: PreviewOperationContext) =>
    new PreviewOperationError({
      ...errorContext,
      cause: new Error(
        `WebContents ${String(errorContext.webContentsId)} was destroyed before ${errorContext.operation}`,
      ),
    });
  const attempt = <A>(errorContext: PreviewOperationContext, evaluate: () => A) =>
    Effect.suspend(() =>
      isWebContentsGone(errorContext)
        ? Effect.fail(webContentsGoneError(errorContext))
        : Effect.try({
            try: evaluate,
            catch: (cause) => new PreviewOperationError({ ...errorContext, cause }),
          }),
    );
  const attemptPromise = <A>(
    errorContext: PreviewOperationContext,
    evaluate: () => PromiseLike<A>,
  ) =>
    Effect.suspend(() =>
      isWebContentsGone(errorContext)
        ? Effect.fail(webContentsGoneError(errorContext))
        : Effect.tryPromise({
            try: evaluate,
            catch: (cause) => new PreviewOperationError({ ...errorContext, cause }),
          }),
    );
  const attemptPromiseWithin = <A>(
    errorContext: PreviewOperationContext,
    evaluate: () => PromiseLike<A>,
    timeoutMs: number,
  ) =>
    attemptPromise(errorContext, () => {
      const timeout = AbortSignal.timeout(timeoutMs);
      return new Promise<A>((resolve, reject) => {
        const onTimeout = () => reject(timeout.reason);
        timeout.addEventListener("abort", onTimeout, { once: true });
        try {
          Promise.resolve(evaluate()).then(
            (value) => {
              timeout.removeEventListener("abort", onTimeout);
              resolve(value);
            },
            (cause) => {
              timeout.removeEventListener("abort", onTimeout);
              reject(cause);
            },
          );
        } catch (cause) {
          timeout.removeEventListener("abort", onTimeout);
          reject(cause);
        }
      });
    });
  const currentIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));
  const inputClock = yield* Clock.Clock;
  const currentMillis = Clock.currentTimeMillis;
  const encodeJson = (errorContext: PreviewOperationContext, value: unknown) =>
    encodeUnknownJson(value).pipe(
      Effect.mapError((cause) => new PreviewOperationError({ ...errorContext, cause })),
    );
  const nextCounter = (ref: Ref.Ref<number>) =>
    Ref.modify(ref, (value) => [value, value + 1] as const);
  const replaceMap = <K, V>(
    source: ReadonlyMap<K, V>,
    update: (copy: Map<K, V>) => void,
  ): ReadonlyMap<K, V> => {
    const copy = new Map(source);
    update(copy);
    return copy;
  };
  const invalidatePlaywrightExecutionContext = (tabId: string, webContentsId?: number): void => {
    const current = playwrightExecutionContexts.get(tabId);
    if (webContentsId !== undefined && current && current.webContentsId !== webContentsId) return;
    playwrightExecutionContexts.delete(tabId);
    playwrightExecutionContextGenerations.set(
      tabId,
      (playwrightExecutionContextGenerations.get(tabId) ?? 0) + 1,
    );
  };
  const invalidateDestroyedPlaywrightExecutionContext = (
    tabId: string,
    webContentsId: number,
    executionContextId: unknown,
  ): void => {
    const current = playwrightExecutionContexts.get(tabId);
    if (
      !current ||
      current.webContentsId !== webContentsId ||
      current.executionContextId !== executionContextId
    ) {
      return;
    }
    invalidatePlaywrightExecutionContext(tabId, webContentsId);
  };
  const withTabLifecycleLock = <A, E, R>(
    tabId: string,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> =>
    Effect.suspend(() => {
      const lifecycle = tabLifecycleLocks.get(tabId) ?? {
        semaphore: Semaphore.makeUnsafe(1),
        users: 0,
      };
      lifecycle.users += 1;
      tabLifecycleLocks.set(tabId, lifecycle);
      return lifecycle.semaphore.withPermit(effect).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            lifecycle.users -= 1;
            if (lifecycle.users === 0 && tabLifecycleLocks.get(tabId) === lifecycle) {
              tabLifecycleLocks.delete(tabId);
            }
          }),
        ),
      );
    });
  const stopFrameCapture = Effect.fn("PreviewManager.stopFrameCapture")(function* (
    tabId: string,
    consumer: FrameCaptureConsumer,
  ) {
    const captureScope = yield* SynchronizedRef.modify(frameCaptureSessionsRef, (sessions) => {
      const current = sessions.get(tabId);
      if (!current || !current.consumers.has(consumer)) {
        return [undefined, sessions] as const;
      }
      const consumers = new Set(current.consumers);
      consumers.delete(consumer);
      if (consumers.size > 0) {
        return [
          undefined,
          replaceMap(sessions, (copy) => {
            copy.set(tabId, { ...current, consumers });
          }),
        ] as const;
      }
      return [
        current.scope,
        replaceMap(sessions, (copy) => {
          copy.delete(tabId);
        }),
      ] as const;
    });
    if (captureScope) {
      yield* Scope.close(captureScope, Exit.void).pipe(Effect.ignore);
    }
    activityLeases.release(tabId, `frame-capture:${consumer}`);
    yield* recordActivityLeaseMetrics();
  });

  const deliverEvent = (
    eventKind:
      | "state-change"
      | "recording-frame"
      | "remote-frame"
      | "pointer-event"
      | "new-tab-request"
      | "video-source-change",
    tabId: string,
    delivery: () => Effect.Effect<void>,
  ) =>
    Effect.suspend(delivery).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterrupts(cause)
          ? Effect.failCause(cause)
          : Effect.logWarning("Desktop preview event listener failed.", {
              eventKind,
              tabId,
              cause,
            }),
      ),
    );

  const emitVideoSourceChanged = Effect.fn("PreviewManager.emitVideoSourceChanged")(function* (
    tabId: string,
  ) {
    const listeners = yield* Ref.get(videoSourceListenersRef);
    yield* Effect.forEach(
      listeners,
      (listener) => deliverEvent("video-source-change", tabId, () => listener(tabId)),
      { discard: true },
    );
  });

  const emit = Effect.fn("PreviewManager.emit")(function* (tabId: string, state: PreviewTabState) {
    const listeners = yield* Ref.get(listenersRef);
    yield* Effect.forEach(
      listeners,
      (listener) => deliverEvent("state-change", tabId, () => listener(tabId, state)),
      { discard: true },
    );
    const selected = {
      webContentsId: currentWebContentsForTab(state)?.id ?? null,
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
      (listener) => deliverEvent("new-tab-request", request.sourceTabId, () => listener(request)),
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
        replaceMap(tabs, (copy) => {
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

  const currentPopupForTab = (tabId: string): PopupWindowSession | null => {
    const sessions = popupWindowsByTab.get(tabId);
    if (!sessions) return null;
    for (let index = sessions.length - 1; index >= 0; index -= 1) {
      const session = sessions[index];
      if (
        session &&
        !session.window.isDestroyed() &&
        !session.webContents.isDestroyed() &&
        !pendingBlankPopupIds.has(session.webContents.id)
      ) {
        return session;
      }
    }
    return null;
  };

  /**
   * Puts a preview page's new sign-in window in front. macOS gives a covered
   * window no frames, so its page stalls on its next animation frame and paints
   * nothing: the window stays white and a phone driving it sees no change.
   * Electron shows a new window by bringing Solla forward, which macOS refuses
   * while someone works in another app; order it to the front without focus.
   */
  const raisePopupWindow = (window: BrowserWindow): void => {
    if (window.isDestroyed() || mutable.mainWindowFocused) return;
    window.showInactive();
  };

  /**
   * Uncovers a sign-in window that something buried after it opened, before a
   * phone or agent reads it. A child window cannot rise above its parent, so a
   * covered one is detached first. A minimized one was put away on purpose.
   */
  const uncoverPopupWindow = (popup: PopupWindowSession): void => {
    const { window } = popup;
    if (window.isDestroyed() || window.isMinimized() || window.isVisible()) return;
    if (window.getParentWindow() !== null) window.setParentWindow(null);
    window.showInactive();
  };

  const currentWebContentsForTab = (tab: PreviewTabState): Electron.WebContents | null => {
    const popup = currentPopupForTab(tab.tabId);
    if (popup) return popup.webContents;
    if (tab.webContentsId === null) return null;
    const wc = webContents.fromId(tab.webContentsId);
    return wc && !wc.isDestroyed() ? wc : null;
  };

  const isCurrentWebContentsForTab = (tab: PreviewTabState, webContentsId: number): boolean =>
    currentWebContentsForTab(tab)?.id === webContentsId;

  const isCurrentOrPopupOpenerWebContentsForTab = (
    tab: PreviewTabState,
    webContentsId: number,
  ): boolean => {
    if (isCurrentWebContentsForTab(tab, webContentsId)) return true;
    // window.open() can synchronously promote the new child before the input
    // command that opened it resolves. The command already landed on the live
    // opener; treating that successful handoff as a vanished target makes an
    // OAuth click report failure and invites an unsafe retry.
    return currentPopupForTab(tab.tabId)?.sourceWebContentsId === webContentsId;
  };

  /** Newest-first, and short: this is a notice, not a download history. */
  const TAB_DOWNLOAD_LIMIT = 5;
  /** Short enough to feel immediate once the user answers. */
  const WAIT_FOR_DOWNLOAD_POLL_MS = 250;
  browserSession.onDownload((webContentsId, download) => {
    runFork(
      Effect.gen(function* () {
        const tabs = yield* SynchronizedRef.get(tabsRef);
        // The guest that started it owns the notice, so it appears on the tab
        // that fetched the file rather than wherever the user happens to be.
        const popupTabId = popupTabByWebContentsId.get(webContentsId);
        const entry = popupTabId
          ? ([popupTabId, tabs.get(popupTabId)] as const)
          : [...tabs.entries()].find(([, tab]) => tab.webContentsId === webContentsId);
        if (!entry?.[1]) return;
        const [tabId, tab] = entry;
        yield* update(tabId, {
          downloads: [download, ...tab.downloads].slice(0, TAB_DOWNLOAD_LIMIT),
        });
      }),
    );
  });

  browserSession.onDownloadApproval((webContentsId, event) => {
    runFork(
      Effect.gen(function* () {
        const tabs = yield* SynchronizedRef.get(tabsRef);
        if (event.kind === "pending") {
          // The guest that asked for the file owns the question, so the card
          // appears on that tab rather than wherever the user happens to be.
          const popupTabId = popupTabByWebContentsId.get(webContentsId);
          const entry = popupTabId
            ? ([popupTabId, tabs.get(popupTabId)] as const)
            : [...tabs.entries()].find(([, tab]) => tab.webContentsId === webContentsId);
          if (!entry?.[1]) return;
          const [tabId, tab] = entry;
          yield* update(tabId, {
            pendingDownloadApprovals: [...tab.pendingDownloadApprovals, event.approval],
          });
          return;
        }
        // Settling searches every tab: the guest may already be gone by the
        // time an answer lands, and a card that outlives its download would
        // never clear.
        for (const [tabId, tab] of tabs) {
          if (!tab.pendingDownloadApprovals.some((held) => held.id === event.id)) continue;
          yield* update(tabId, {
            pendingDownloadApprovals: tab.pendingDownloadApprovals.filter(
              (held) => held.id !== event.id,
            ),
          });
        }
      }),
    );
  });

  /**
   * Passes a guest's sign-in signals along, except while an agent is driving the
   * tab: an agent typing a password is not a person who might want it remembered.
   * Removed with the guest, which takes its `ipc` listeners with it.
   */
  /** Stores what the authenticator made or used, since it forgets with its document. */
  const keepPasskeyFromEvent = (method: string, params: Record<string, unknown>): void => {
    if (
      method !== "WebAuthn.credentialAdded" &&
      method !== "WebAuthn.credentialAsserted" &&
      method !== "WebAuthn.credentialUpdated"
    ) {
      return;
    }
    const credential = passkeyCredentialFromEvent(params);
    if (!credential) return;
    runFork(
      passkeyVault.capture(credential).pipe(
        Effect.catchCause(() =>
          // Says only that it failed: the cause could quote the credential.
          Effect.logWarning("Could not keep a passkey the browser reported."),
        ),
      ),
    );
  };

  /** Keeps every dropdown's list inside the page, in every frame. See `GuestSelectMenu.ts`. */
  const installSelectMenus = (wc: Electron.WebContents): void => {
    if (guestsWithSelectMenus.has(wc)) return;
    guestsWithSelectMenus.add(wc);
    wc.on("did-frame-navigate", (_event, _url, _code, _text, _isMain, processId, routingId) => {
      void webFrameMain
        .fromId(processId, routingId)
        ?.executeJavaScript(GUEST_SELECT_MENU_SOURCE)
        // The frame went away, or the page was replaced before it could run.
        .catch(() => undefined);
    });
  };

  const recheckSignInPage = (wc: Electron.WebContents): void => {
    if (!wc.isDestroyed() && typeof wc.send === "function") {
      wc.send(SIGN_IN_RECHECK_CHANNEL);
    }
  };

  const installSignInListeners = (tabId: string, wc: Electron.WebContents): (() => void) => {
    const webContentsId = wc.id;
    const directoryOf = () => (wc.session.storagePath ?? "").split(/[\\/]/).pop() ?? "";
    const forward = (signal: SignInSignal) => {
      if (signInListeners.size === 0) return;
      runFork(
        Effect.gen(function* () {
          const tab = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
          // Suppress only while an agent CDP command is actively running on this
          // tab. `agentActive` stays true once an agent ever opens or touches a
          // tab, so checking it blocked human sign-in capture and saved-login
          // prompts on every agent-opened tab even after the person took over.
          if (!tab || tab.controller === "agent") return;
          for (const listener of signInListeners) listener(signal);
        }),
      );
    };
    const trustedOriginOf = (event: Electron.IpcMainEvent): string | null => {
      if (wc.isDestroyed()) return null;
      return resolveTrustedSignInOrigin({
        senderFrame: event.senderFrame,
        mainFrame: wc.mainFrame,
        webContentsUrl: wc.getURL(),
      });
    };
    const onUsername = (event: Electron.IpcMainEvent, raw: unknown) => {
      const origin = trustedOriginOf(event);
      const payload = parseSignInUsernamePayload(raw);
      if (origin === null || payload === null) return;
      forward({
        kind: "username",
        webContentsId,
        tabId,
        directory: directoryOf(),
        origin,
        username: payload.username,
      });
    };
    const onAttempt = (event: Electron.IpcMainEvent, raw: unknown) => {
      const origin = trustedOriginOf(event);
      const payload = parseSignInAttemptPayload(raw);
      if (origin === null || payload === null) return;
      forward({
        kind: "attempt",
        webContentsId,
        tabId,
        directory: directoryOf(),
        origin,
        username: payload.username,
        password: payload.password,
      });
    };
    const onPage = (event: Electron.IpcMainEvent, raw: unknown) => {
      const origin = trustedOriginOf(event);
      const payload = parseSignInPagePayload(raw);
      if (origin === null || payload === null) return;
      forward({
        kind: "page",
        webContentsId,
        tabId,
        directory: directoryOf(),
        origin,
        hasPasswordField: payload.hasPasswordField,
      });
    };
    wc.ipc.on(SIGN_IN_USERNAME_CHANNEL, onUsername);
    wc.ipc.on(SIGN_IN_ATTEMPT_CHANNEL, onAttempt);
    wc.ipc.on(SIGN_IN_PAGE_CHANNEL, onPage);
    // Re-check once attached in case the guest finished loading before attach.
    recheckSignInPage(wc);
    let detached = false;
    return () => {
      if (detached) return;
      detached = true;
      for (const listener of signInListeners) {
        listener({ kind: "guest-closed", webContentsId });
      }
      if (wc.isDestroyed()) return;
      wc.ipc.off(SIGN_IN_USERNAME_CHANNEL, onUsername);
      wc.ipc.off(SIGN_IN_ATTEMPT_CHANNEL, onAttempt);
      wc.ipc.off(SIGN_IN_PAGE_CHANNEL, onPage);
    };
  };

  /** Types a saved login into the page's own fields, with no debugger involved. */
  const fillPasswordForPerson = Effect.fn("PreviewManager.fillPasswordForPerson")(function* (
    tabId: string,
    origin: string,
    secret: string,
    username?: string,
  ) {
    const wc = yield* requireWebContents(tabId);
    const secrets = filledSecretsByTab.get(tabId) ?? new Set<string>();
    secrets.add(secret);
    filledSecretsByTab.set(tabId, secrets);
    yield* Effect.tryPromise({
      try: async () => {
        const assertCurrentOrigin = () => {
          if (wc.isDestroyed() || URL.parse(wc.getURL())?.origin !== origin) {
            throw new Error("The browser left the site for this saved login.");
          }
          if (tabControllers.get(tabId) === "agent") {
            throw new Error("Take over the tab before filling a saved login.");
          }
        };
        assertCurrentOrigin();
        if (username && username.trim().length > 0) {
          const focusedUsername = (await wc.executeJavaScript(
            `(() => {
              const visible = (el) => el.getClientRects().length > 0 || el.offsetParent !== null;
              const pass = [...document.querySelectorAll("input[type=password]")].find(visible);
              const scope = pass?.form ?? document;
              const types = new Set(["email", "text", "tel", ""]);
              const hint = /user|email|login|account|identifier|handle|phone/i;
              const candidates = [...scope.querySelectorAll("input")].filter(
                (input) => input !== pass && types.has(input.type) && visible(input) && input.value.trim().length === 0,
              );
              const field =
                candidates.find(
                  (input) =>
                    input.type === "email" ||
                    input.autocomplete.toLowerCase().includes("username") ||
                    hint.test(input.name + " " + input.id + " " + input.placeholder),
                ) ?? candidates[0];
              if (!field) return false;
              field.focus();
              field.select();
              return true;
            })()`,
          )) as boolean;
          assertCurrentOrigin();
          if (focusedUsername) wc.insertText(username);
        }
        const focused = (await wc.executeJavaScript(
          `(() => {
            const field = [...document.querySelectorAll("input[type=password]")]
              .find((input) => !input.disabled && !input.readOnly &&
                (input.getClientRects().length > 0 || input.offsetParent !== null));
            if (!field) return false;
            field.focus();
            field.select();
            return document.activeElement === field && field.isConnected && field.type === "password";
          })()`,
        )) as boolean;
        assertCurrentOrigin();
        if (!focused) throw new Error("The page no longer has a password field.");
        wc.insertText(secret);
      },
      catch: (cause) => new PreviewOperationError({ operation: "fillPasswordForPerson", cause }),
    });
  });

  const requireWebContents = Effect.fn("PreviewManager.requireWebContents")(function* (
    tabId: string,
  ) {
    const tabs = yield* SynchronizedRef.get(tabsRef);
    const tab = tabs.get(tabId);
    if (!tab) {
      return yield* new PreviewTabNotFoundError({ tabId });
    }
    if (tab.webContentsId == null) {
      return yield* new PreviewWebviewNotInitializedError({ tabId });
    }
    const wc = currentWebContentsForTab(tab);
    if (!wc) {
      return yield* new PreviewWebContentsNotFoundError({
        tabId,
        webContentsId: tab.webContentsId,
      });
    }
    return wc;
  });

  const ensureCurrentWebContents = Effect.fn("PreviewManager.ensureCurrentWebContents")(function* (
    tabId: string,
    wc: Electron.WebContents,
  ) {
    const webContentsId = wc.id;
    const tab = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
    if (!tab || (yield* Ref.get(closingTabIdsRef)).has(tabId)) {
      return yield* new PreviewTabNotFoundError({ tabId });
    }
    if (!isCurrentOrPopupOpenerWebContentsForTab(tab, webContentsId) || wc.isDestroyed()) {
      return yield* new PreviewWebContentsNotFoundError({ tabId, webContentsId });
    }
  });

  const failWhenWebContentsUnavailable = Effect.fn("PreviewManager.failWhenWebContentsUnavailable")(
    function* (tabId: string, webContentsId: number) {
      const managed = (yield* Ref.get(attachedRef)).get(webContentsId);
      if (!managed) {
        return yield* new PreviewWebContentsNotFoundError({ tabId, webContentsId });
      }
      yield* Deferred.await(managed.unavailable);
      return yield* new PreviewWebContentsNotFoundError({ tabId, webContentsId });
    },
  );

  const whileWebContentsAvailable = <A, E, R>(
    tabId: string,
    wc: Electron.WebContents,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | PreviewManagerError, R> =>
    Effect.gen(function* () {
      yield* ensureCurrentWebContents(tabId, wc);
      return yield* Effect.raceFirst(effect, failWhenWebContentsUnavailable(tabId, wc.id));
    });

  const markWebContentsUnavailable = Effect.fn("PreviewManager.markWebContentsUnavailable")(
    function* (webContentsId: number) {
      const managed = (yield* Ref.get(attachedRef)).get(webContentsId);
      if (managed) yield* Deferred.succeed(managed.unavailable, undefined);
    },
  );

  const resolveArtifactPath = (artifactPath: string) =>
    attempt({ operation: "resolveArtifactPath", artifactPath }, () => {
      const resolvedPath = path.resolve(artifactPath);
      const relativePath = path.relative(resolvedArtifactDirectory, resolvedPath);
      if (
        relativePath.length === 0 ||
        relativePath === ".." ||
        relativePath.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relativePath)
      ) {
        return null;
      }
      return resolvedPath;
    }).pipe(
      Effect.flatMap((resolvedPath) =>
        resolvedPath === null
          ? Effect.fail(
              new PreviewArtifactPathOutsideDirectoryError({
                artifactPath,
                artifactDirectory: resolvedArtifactDirectory,
              }),
            )
          : Effect.succeed(resolvedPath),
      ),
    );

  const tabIdForWebContents = Effect.fnUntraced(function* (webContentsId: number) {
    const popupTabId = popupTabByWebContentsId.get(webContentsId);
    if (popupTabId) return popupTabId;
    const tabs = yield* SynchronizedRef.get(tabsRef);
    return (
      Array.from(tabs.entries()).find(([, tab]) => tab.webContentsId === webContentsId)?.[0] ?? null
    );
  });

  const mainTabIdForWebContents = Effect.fnUntraced(function* (webContentsId: number) {
    const tabs = yield* SynchronizedRef.get(tabsRef);
    return (
      Array.from(tabs.entries()).find(([, tab]) => tab.webContentsId === webContentsId)?.[0] ?? null
    );
  });

  const cancelTabDiagnosticsPublish = Effect.fnUntraced(function* (tabId: string) {
    lastDiagnosticsPublishMs.delete(tabId);
    const pendingFiber = diagnosticsPublishFibers.get(tabId);
    if (pendingFiber) {
      diagnosticsPublishFibers.delete(tabId);
      yield* Fiber.interrupt(pendingFiber);
    }
  });

  const pushBounded = <A>(buffer: ReadonlyArray<A>, entry: A): ReadonlyArray<A> =>
    [...buffer, entry].slice(-DIAGNOSTIC_BUFFER_LIMIT);

  const publishTabDiagnosticsNow = Effect.fnUntraced(function* (
    tabId: string,
    webContentsId: number,
  ) {
    const now = yield* currentMillis;
    const updatedAt = yield* currentIso;
    const next = yield* SynchronizedRef.modifyEffect(tabsRef, (tabs) =>
      Effect.gen(function* () {
        const current = tabs.get(tabId);
        if (!current || current.webContentsId !== webContentsId) {
          return [Option.none<PreviewTabState>(), tabs] as const;
        }
        const diagnostics = (yield* Ref.get(diagnosticsRef)).get(webContentsId);
        const secrets = filledSecretsByTab.get(tabId);
        const consoleEntries = redactFilledSecrets(
          [...(diagnostics?.consoleEntries ?? [])],
          secrets,
        );
        const networkEntries = redactFilledSecrets(
          [...(diagnostics?.liveNetworkEntries ?? [])],
          secrets,
        );
        lastDiagnosticsPublishMs.set(tabId, now);
        const state: PreviewTabState = {
          ...current,
          consoleEntries,
          networkEntries,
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

  const scheduleTabDiagnosticsPublish = Effect.fnUntraced(function* (
    tabId: string,
    webContentsId: number,
  ) {
    const tab = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
    if (!tab || tab.webContentsId !== webContentsId) return;
    if (diagnosticsPublishFibers.has(tabId)) return;
    const now = yield* currentMillis;
    const lastPublished = lastDiagnosticsPublishMs.get(tabId) ?? 0;
    const elapsed = now - lastPublished;
    if (elapsed >= DIAGNOSTICS_PUBLISH_INTERVAL_MS) {
      yield* publishTabDiagnosticsNow(tabId, webContentsId);
      return;
    }
    const delayMs = Math.max(0, DIAGNOSTICS_PUBLISH_INTERVAL_MS - elapsed);
    let fiber!: Fiber.Fiber<void, never>;
    fiber = runFork(
      Effect.sleep(delayMs).pipe(
        Effect.andThen(publishTabDiagnosticsNow(tabId, webContentsId)),
        Effect.ensuring(
          Effect.sync(() => {
            if (diagnosticsPublishFibers.get(tabId) === fiber) {
              diagnosticsPublishFibers.delete(tabId);
            }
          }),
        ),
        Effect.ignore,
      ),
    );
    diagnosticsPublishFibers.set(tabId, fiber);
  });

  const appendLiveConsoleEntry = Effect.fnUntraced(function* (
    tabId: string,
    webContentsId: number,
    entry: Omit<PreviewAutomationConsoleEntry, "timestamp">,
  ) {
    if (cdpDiagnosticsWebContentsIds.has(webContentsId)) return;
    const timestamp = yield* currentIso;
    yield* Ref.update(diagnosticsRef, (allDiagnostics) => {
      const current = allDiagnostics.get(webContentsId) ?? emptyBrowserDiagnostics();
      return replaceMap(allDiagnostics, (copy) => {
        copy.set(webContentsId, {
          ...current,
          consoleEntries: pushBounded(current.consoleEntries, { ...entry, timestamp }),
        });
      });
    });
    yield* scheduleTabDiagnosticsPublish(tabId, webContentsId);
  });

  browserSession.onNetworkEvent?.((event) => {
    if (cdpDiagnosticsWebContentsIds.has(event.webContentsId)) return;
    runFork(
      Effect.gen(function* () {
        const tabId = yield* mainTabIdForWebContents(event.webContentsId);
        if (!tabId) return;
        const boundedEntry: PreviewAutomationNetworkEntry = {
          ...event.entry,
          url: boundDiagnosticString(event.entry.url, MAX_DIAGNOSTIC_URL_CHARS),
          method: boundDiagnosticString(event.entry.method, 32),
          ...(event.entry.errorText !== undefined
            ? {
                errorText: boundDiagnosticString(event.entry.errorText, MAX_DIAGNOSTIC_ERROR_CHARS),
              }
            : {}),
        };
        const recordForSnapshot = boundedEntry.failed || boundedEntry.cfMitigated === true;
        yield* Ref.update(diagnosticsRef, (allDiagnostics) => {
          const current = allDiagnostics.get(event.webContentsId) ?? emptyBrowserDiagnostics();
          return replaceMap(allDiagnostics, (copy) => {
            copy.set(event.webContentsId, {
              ...current,
              networkEntries: recordForSnapshot
                ? pushBounded(current.networkEntries, boundedEntry)
                : current.networkEntries,
              liveNetworkEntries: pushBounded(current.liveNetworkEntries, boundedEntry),
            });
          });
        });
        yield* scheduleTabDiagnosticsPublish(tabId, event.webContentsId);
      }).pipe(Effect.ignore),
    );
  });

  const captureDiagnosticMessage = Effect.fnUntraced(function* (
    webContentsId: number,
    method: string,
    params: Record<string, unknown>,
  ) {
    const timestamp = yield* currentIso;
    const updatedVisibleDiagnostics = yield* Ref.modify(diagnosticsRef, (allDiagnostics) => {
      const current = allDiagnostics.get(webContentsId);
      if (!current) return [false, allDiagnostics] as const;
      const requestId = typeof params["requestId"] === "string" ? params["requestId"] : null;
      const next = (() => {
        if (method === "Runtime.consoleAPICalled") {
          const args = Array.isArray(params["args"]) ? params["args"] : [];
          const text = args
            .map((arg) => {
              if (typeof arg !== "object" || arg === null) return String(arg);
              const value = arg as Record<string, unknown>;
              return String(value["value"] ?? value["description"] ?? "");
            })
            .join(" ");
          return {
            ...current,
            consoleEntries: pushBounded(current.consoleEntries, {
              level: boundDiagnosticString(
                typeof params["type"] === "string" ? params["type"] : "log",
                32,
              ),
              text: boundDiagnosticString(text, MAX_DIAGNOSTIC_TEXT_CHARS),
              timestamp,
              source: "console",
            }),
          };
        }
        if (method === "Runtime.exceptionThrown") {
          const details =
            typeof params["exceptionDetails"] === "object" && params["exceptionDetails"] !== null
              ? (params["exceptionDetails"] as Record<string, unknown>)
              : {};
          return {
            ...current,
            consoleEntries: pushBounded(current.consoleEntries, {
              level: "error",
              text: boundDiagnosticString(
                String(details["text"] ?? "Uncaught exception"),
                MAX_DIAGNOSTIC_TEXT_CHARS,
              ),
              timestamp,
              source: "exception",
            }),
          };
        }
        if (method === "Log.entryAdded") {
          const entry =
            typeof params["entry"] === "object" && params["entry"] !== null
              ? (params["entry"] as Record<string, unknown>)
              : {};
          return {
            ...current,
            consoleEntries: pushBounded(current.consoleEntries, {
              level: boundDiagnosticString(
                typeof entry["level"] === "string" ? entry["level"] : "info",
                32,
              ),
              text: boundDiagnosticString(String(entry["text"] ?? ""), MAX_DIAGNOSTIC_TEXT_CHARS),
              timestamp,
              source: boundDiagnosticString(
                typeof entry["source"] === "string" ? entry["source"] : "log",
                MAX_DIAGNOSTIC_SOURCE_CHARS,
              ),
            }),
          };
        }
        if (method === "Network.requestWillBeSent" && requestId) {
          const request =
            typeof params["request"] === "object" && params["request"] !== null
              ? (params["request"] as Record<string, unknown>)
              : {};
          return {
            ...current,
            requests: replaceMap(current.requests, (copy) => {
              copy.set(requestId, {
                url: boundDiagnosticString(String(request["url"] ?? ""), MAX_DIAGNOSTIC_URL_CHARS),
                method: boundDiagnosticString(String(request["method"] ?? "GET"), 32),
              });
            }),
          };
        }
        if (method === "Network.responseReceived" && requestId) {
          const request = current.requests.get(requestId);
          const response =
            typeof params["response"] === "object" && params["response"] !== null
              ? (params["response"] as Record<string, unknown>)
              : {};
          const status = typeof response["status"] === "number" ? response["status"] : null;
          const classification =
            status === null ? null : classifyPreviewNetworkResponse(status, response["headers"]);
          const isInteractive =
            isInteractiveCdpResourceType(params["type"]) &&
            request !== undefined &&
            /^https?:/i.test(request.url);
          if (!request || status === null || (!classification?.record && !isInteractive)) {
            return current;
          }
          const networkEntry: PreviewAutomationNetworkEntry = {
            ...request,
            status,
            failed: classification?.failed ?? false,
            ...(classification?.cfMitigated ? { cfMitigated: true } : {}),
            timestamp,
          };
          return {
            ...current,
            networkEntries: classification?.record
              ? pushBounded(current.networkEntries, networkEntry)
              : current.networkEntries,
            liveNetworkEntries: pushBounded(current.liveNetworkEntries, networkEntry),
          };
        }
        if (method === "Network.loadingFailed" && requestId) {
          const request = current.requests.get(requestId);
          const failedEntry: PreviewAutomationNetworkEntry | null = request
            ? {
                ...request,
                status: null,
                failed: true,
                errorText: boundDiagnosticString(
                  String(params["errorText"] ?? "Network request failed"),
                  MAX_DIAGNOSTIC_ERROR_CHARS,
                ),
                timestamp,
              }
            : null;
          return {
            ...current,
            requests: replaceMap(current.requests, (copy) => {
              copy.delete(requestId);
            }),
            networkEntries: failedEntry
              ? pushBounded(current.networkEntries, failedEntry)
              : current.networkEntries,
            liveNetworkEntries: failedEntry
              ? pushBounded(current.liveNetworkEntries, failedEntry)
              : current.liveNetworkEntries,
          };
        }
        if (method === "Network.loadingFinished" && requestId) {
          return {
            ...current,
            requests: replaceMap(current.requests, (copy) => {
              copy.delete(requestId);
            }),
          };
        }
        return current;
      })();
      const changed =
        next.consoleEntries !== current.consoleEntries ||
        next.liveNetworkEntries !== current.liveNetworkEntries;
      return [
        changed,
        replaceMap(allDiagnostics, (copy) => {
          copy.set(webContentsId, next);
        }),
      ] as const;
    });
    if (updatedVisibleDiagnostics) {
      const tabId = yield* mainTabIdForWebContents(webContentsId);
      if (tabId) yield* scheduleTabDiagnosticsPublish(tabId, webContentsId);
    }
  });

  const detachControlSession = Effect.fn("PreviewManager.detachControlSession")(function* (
    webContentsId: number,
  ) {
    // The authenticator goes with the session, and whoever reattaches installs it again.
    const passkeyTabId = passkeyGuestTabs.get(webContentsId);
    if (passkeyTabId !== undefined) {
      passkeyGuestTabs.delete(webContentsId);
      activityLeases.release(passkeyTabId, passkeyLeaseId(webContentsId));
    }
    const control = yield* SynchronizedRef.modify(controlSessionsRef, (sessions) => [
      sessions.get(webContentsId),
      replaceMap(sessions, (copy) => {
        copy.delete(webContentsId);
      }),
    ]);
    if (control) {
      yield* Scope.close(control.scope, Exit.void).pipe(Effect.ignore);
    }
  });

  const clearWebContentsDiagnostics = (webContentsId: number) =>
    Ref.update(diagnosticsRef, (diagnostics) =>
      replaceMap(diagnostics, (copy) => {
        copy.delete(webContentsId);
      }),
    );

  const hasControlActivity = (tabId: string): boolean =>
    activityLeases.has(tabId, PreviewActivityConsumer.Automation) ||
    activityLeases.has(tabId, PreviewActivityConsumer.Diagnostics) ||
    activityLeases.has(tabId, PreviewActivityConsumer.Passkeys) ||
    // The remote frame stream is a screencast on this debugger session.
    activityLeases.has(tabId, PreviewActivityConsumer.RemoteView);

  const detachControlSessionIfIdle = Effect.fn("PreviewManager.detachControlSessionIfIdle")(
    function* (tabId: string, webContentsId: number) {
      if (hasControlActivity(tabId)) return;
      const tab = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
      if (!tab || !isCurrentWebContentsForTab(tab, webContentsId) || tab.colorScheme !== "system") {
        return;
      }
      yield* detachControlSession(webContentsId);
    },
  );

  const ensureControlSession = Effect.fn("PreviewManager.ensureControlSession")(function* (
    tabId: string,
    wc: Electron.WebContents,
  ) {
    yield* ensureCurrentWebContents(tabId, wc);
    return yield* SynchronizedRef.modifyEffect(
      controlSessionsRef,
      (
        sessions,
      ): Effect.Effect<
        readonly [BrowserControlSession, ReadonlyMap<number, BrowserControlSession>],
        PreviewManagerError
      > => {
        if (wc.isDestroyed()) {
          return Effect.fail(new PreviewWebContentsNotFoundError({ tabId, webContentsId: wc.id }));
        }
        const existing = sessions.get(wc.id);
        if (wc.isDevToolsOpened()) {
          return Effect.fail(
            new PreviewAutomationDevToolsOpenError({
              webContentsId: wc.id,
            }),
          );
        }
        if (existing?.debuggerAttachedByManager) {
          return Effect.succeed([existing, sessions] as const);
        }
        if (wc.debugger.isAttached()) {
          return Effect.fail(
            new PreviewAutomationDebuggerAttachedError({
              webContentsId: wc.id,
            }),
          );
        }
        const createControlSession = Effect.fn("PreviewManager.createControlSession")(function* () {
          if (existing) {
            yield* Scope.close(existing.scope, Exit.void).pipe(Effect.ignore);
          }
          // Keep the Debugger wrapper alive until its native client is detached.
          // WebContents destruction does not detach it, and the WebContents
          // getter is no longer safe once that wrapper has been destroyed.
          const debuggerApi = wc.debugger;
          const semaphore = yield* Semaphore.make(1);
          const scope = yield* Scope.fork(parentScope, "sequential");
          const handleDebuggerMessage = Effect.fnUntraced(function* (
            method: string,
            params: Record<string, unknown>,
          ) {
            const remoteTabId =
              method === "Page.screencastFrame" ? yield* tabIdForWebContents(wc.id) : null;
            const remote = remoteTabId === null ? undefined : remoteFrameSessions.get(remoteTabId);
            if (
              remoteTabId !== null &&
              remote?.webContentsId === wc.id &&
              remote.pacer !== null &&
              typeof params["sessionId"] === "number" &&
              typeof params["data"] === "string"
            ) {
              // A remote viewer's picture: hand it on at once, and let the
              // pacer decide when Chromium may draw the next one.
              const frame: DesktopPreviewRemoteFrame = {
                tabId: remoteTabId,
                data: params["data"],
                receivedAt: yield* currentMillis,
              };
              const listeners = yield* Ref.get(remoteFrameListenersRef);
              yield* Effect.forEach(
                listeners,
                (listener) => deliverEvent("remote-frame", remoteTabId, () => listener(frame)),
                { discard: true },
              );
              remote.pacer.onFrame(params["sessionId"]);
            } else if (method === "Page.screencastFrame") {
              const sessionId = params["sessionId"];
              if (typeof sessionId === "number") {
                yield* attemptPromise(
                  {
                    operation: "ackScreencastFrame",
                    webContentsId: wc.id,
                  },
                  () => debuggerApi.sendCommand("Page.screencastFrameAck", { sessionId }),
                ).pipe(Effect.ignore);
              }
              const tabId = yield* tabIdForWebContents(wc.id);
              const metadata =
                typeof params["metadata"] === "object" && params["metadata"] !== null
                  ? (params["metadata"] as Record<string, unknown>)
                  : {};
              if (tabId && typeof params["data"] === "string") {
                const captureSession = (yield* SynchronizedRef.get(frameCaptureSessionsRef)).get(
                  tabId,
                );
                if (captureSession?.consumers.has("recording")) {
                  const receivedAt = yield* currentIso;
                  const listeners = yield* Ref.get(recordingFrameListenersRef);
                  const frame: DesktopPreviewRecordingFrame = {
                    tabId,
                    data: params["data"],
                    width:
                      typeof metadata["deviceWidth"] === "number" ? metadata["deviceWidth"] : 0,
                    height:
                      typeof metadata["deviceHeight"] === "number" ? metadata["deviceHeight"] : 0,
                    receivedAt,
                  };
                  yield* Effect.forEach(
                    listeners,
                    (listener) =>
                      deliverEvent("recording-frame", frame.tabId, () => listener(frame)),
                    { discard: true },
                  );
                }
              }
            }
            if (method === "Page.fileChooserOpened") {
              const tabId = yield* tabIdForWebContents(wc.id);
              const backendNodeId = params["backendNodeId"];
              // Only an <input type=file> picker names its node; it is what
              // preview_upload fills, even when the page never attached it.
              if (tabId && typeof backendNodeId === "number") {
                pendingFileChoosers.set(tabId, {
                  webContentsId: wc.id,
                  backendNodeId,
                  openedAt: yield* currentMillis,
                });
              }
            }
            yield* captureDiagnosticMessage(wc.id, method, params);
          });
          const onMessage: BrowserControlSession["onMessage"] = (
            _event,
            method,
            params,
            sessionId,
          ) => {
            if (method === "Target.attachedToTarget" || method === "Target.detachedFromTarget") {
              trackFrameTarget(control, method, params);
              return;
            }
            // An auto-attached iframe's own events are not the page's: they
            // must not reach diagnostics or invalidate the page's contexts.
            if (typeof sessionId === "string" && sessionId.length > 0) return;
            // These carry private keys, so they stop here: past this point
            // messages reach diagnostics.
            if (method.startsWith("WebAuthn.")) {
              keepPasskeyFromEvent(method, params);
              return;
            }
            if (method === "Runtime.executionContextDestroyed") {
              invalidateDestroyedPlaywrightExecutionContext(
                tabId,
                wc.id,
                params["executionContextId"],
              );
            } else if (method === "Runtime.executionContextsCleared") {
              invalidatePlaywrightExecutionContext(tabId, wc.id);
            }
            runFork(handleDebuggerMessage(method, params));
          };
          const onDetach: BrowserControlSession["onDetach"] = (_event, reason) => {
            control.debuggerAttachedByManager = false;
            cdpDiagnosticsWebContentsIds.delete(wc.id);
            agentFileChooserWebContentsIds.delete(wc.id);
            // Every flattened child session ends with the debugger.
            control.frameSessions.clear();
            control.frameAutoAttachSessions.clear();
            if (control.detachRequested) return;
            const remote = remoteFrameSessions.get(tabId);
            if (remote?.webContentsId === wc.id) {
              remote.pacer?.dispose();
              remote.pacer = null;
              remote.webContentsId = null;
              runFork(
                Effect.gen(function* () {
                  const frame: DesktopPreviewRemoteFrame = {
                    tabId,
                    receivedAt: yield* currentMillis,
                    unavailable: "The browser capture connection was interrupted.",
                  };
                  const listeners = yield* Ref.get(remoteFrameListenersRef);
                  yield* Effect.forEach(
                    listeners,
                    (listener) => deliverEvent("remote-frame", tabId, () => listener(frame)),
                    { discard: true },
                  );
                }),
              );
            }
            // Close the availability gap synchronously. Until a replacement
            // control session is attached and focus emulation succeeds, MCP
            // status must treat this guest as not foreground-ready.
            automationForegroundWebContentsIds.delete(wc.id);
            invalidatePlaywrightExecutionContext(tabId, wc.id);
            runFork(
              automationForegroundMutationMutex
                .withPermit(
                  Effect.gen(function* () {
                    if (control.detachRequested) return;
                    const removed = yield* SynchronizedRef.modify(
                      controlSessionsRef,
                      (sessions) => {
                        if (sessions.get(wc.id) !== control) return [false, sessions] as const;
                        return [
                          true,
                          replaceMap(sessions, (copy) => {
                            copy.delete(wc.id);
                          }),
                        ] as const;
                      },
                    );
                    control.detachRequested = true;
                    yield* Scope.close(control.scope, Exit.void).pipe(Effect.ignore);
                    if (!removed) return;
                    if (!wc.isDestroyed() && passkeyGuestTabs.has(wc.id)) {
                      yield* lateHooks.syncPasskeysForGuest(tabId, wc, wc.getURL());
                    }
                    if (!mutable.automationForegroundActive || wc.isDestroyed()) return;
                    yield* lateHooks.activateAutomationForegroundForTab(tabId, wc);
                    yield* recordActivityLeaseMetrics();
                  }),
                )
                .pipe(
                  // Restart outside the foreground mutation permit: remote
                  // capture owns its own per-tab lifecycle lock.
                  Effect.andThen(
                    Effect.suspend(() =>
                      remoteFrameSessions.has(tabId) && !wc.isDestroyed()
                        ? lateHooks.refreshRemoteFrame(tabId)
                        : Effect.void,
                    ),
                  ),
                  Effect.catch((cause) =>
                    Effect.logWarning(
                      "Preview debugger detached and foreground reactivation failed closed.",
                      { tabId, webContentsId: wc.id, reason, cause },
                    ),
                  ),
                ),
            );
          };
          const control: BrowserControlSession = {
            webContentsId: wc.id,
            semaphore,
            scope,
            debuggerAttachedByManager: false,
            detachRequested: false,
            frameSessions: new Map(),
            frameAutoAttachSessions: new Set(),
            onMessage,
            onDetach,
          };
          yield* Scope.addFinalizer(
            scope,
            // This targets the retained Debugger, not WebContents. The generic
            // liveness guard would skip the required detach after guest teardown.
            Effect.try({
              try: () => {
                control.detachRequested = true;
                cdpDiagnosticsWebContentsIds.delete(wc.id);
                agentFileChooserWebContentsIds.delete(wc.id);
                debuggerApi.off("message", onMessage);
                debuggerApi.off("detach", onDetach);
                if (control.debuggerAttachedByManager && debuggerApi.isAttached()) {
                  debuggerApi.detach();
                }
              },
              catch: (cause) =>
                new PreviewOperationError({
                  operation: "detachNativeDebugger",
                  webContentsId: wc.id,
                  cause,
                }),
            }).pipe(Effect.ignore),
          );
          const initialize = Effect.fn("PreviewManager.initializeControlSession")(function* () {
            yield* Ref.update(diagnosticsRef, (diagnostics) =>
              replaceMap(diagnostics, (copy) => {
                if (!copy.has(wc.id)) {
                  copy.set(wc.id, emptyBrowserDiagnostics());
                }
              }),
            );
            const attached = yield* Effect.exit(
              attempt({ operation: "attachDebuggerListeners", webContentsId: wc.id }, () => {
                debuggerApi.on("message", onMessage);
                debuggerApi.on("detach", onDetach);
                debuggerApi.attach("1.3");
                control.debuggerAttachedByManager = true;
              }),
            );
            if (Exit.isFailure(attached)) {
              if (wc.isDevToolsOpened()) {
                return yield* new PreviewAutomationDevToolsOpenError({ webContentsId: wc.id });
              }
              if (debuggerApi.isAttached()) {
                return yield* new PreviewAutomationDebuggerAttachedError({
                  webContentsId: wc.id,
                });
              }
              return yield* Effect.failCause(attached.cause);
            }
            // Mark CDP diagnostics ownership BEFORE enabling CDP domains so Chromium's
            // domain-enablement replay does not race or duplicate live webRequest/console events.
            cdpDiagnosticsWebContentsIds.add(wc.id);
            const initialized = yield* Effect.exit(
              Effect.all(
                ["Runtime.enable", "Accessibility.enable", "Network.enable", "Log.enable"].map(
                  (method) =>
                    attemptPromise(
                      { operation: `initializeDebugger.${method}`, webContentsId: wc.id },
                      () => debuggerApi.sendCommand(method),
                    ),
                ),
                { concurrency: "unbounded", discard: true },
              ),
            );
            if (Exit.isFailure(initialized)) {
              cdpDiagnosticsWebContentsIds.delete(wc.id);
              if (wc.isDevToolsOpened()) {
                return yield* new PreviewAutomationDevToolsOpenError({ webContentsId: wc.id });
              }
              if (!control.debuggerAttachedByManager) {
                return yield* new PreviewAutomationDebuggerAttachedError({
                  webContentsId: wc.id,
                });
              }
              return yield* Effect.failCause(initialized.cause);
            }
            // CDP may emit detach while resolving an initialization command.
            // Do not publish a control that already lost debugger ownership;
            // the queued detach cleanup can run after this synchronized block.
            if (wc.isDevToolsOpened()) {
              cdpDiagnosticsWebContentsIds.delete(wc.id);
              return yield* new PreviewAutomationDevToolsOpenError({ webContentsId: wc.id });
            }
            if (!control.debuggerAttachedByManager) {
              cdpDiagnosticsWebContentsIds.delete(wc.id);
              return yield* new PreviewAutomationDebuggerAttachedError({
                webContentsId: wc.id,
              });
            }
            return [
              control,
              replaceMap(sessions, (copy) => {
                copy.set(wc.id, control);
              }),
            ] as const;
          });
          return yield* initialize().pipe(
            Effect.onError(() => Scope.close(scope, Exit.void).pipe(Effect.ignore)),
          );
        });
        return createControlSession();
      },
    );
  });

  const isAutomationDebuggerOwnershipConflict = (
    cause: Cause.Cause<PreviewManagerError>,
  ): boolean => {
    const error = Option.getOrNull(Cause.findErrorOption(cause));
    return (
      error?._tag === "PreviewAutomationDevToolsOpenError" ||
      error?._tag === "PreviewAutomationDebuggerAttachedError"
    );
  };

  const pushAction = (tabId: string, event: PreviewAutomationActionEvent) =>
    Ref.update(actionTimelineRef, (timelines) =>
      replaceMap(timelines, (copy) => {
        copy.set(tabId, [...(timelines.get(tabId) ?? []), event].slice(-200));
      }),
    );
  const replaceAction = (tabId: string, event: PreviewAutomationActionEvent) =>
    Ref.update(actionTimelineRef, (timelines) => {
      const timeline = timelines.get(tabId);
      if (!timeline) return timelines;
      return replaceMap(timelines, (copy) => {
        copy.set(
          tabId,
          timeline.map((candidate) => (candidate.id === event.id ? event : candidate)),
        );
      });
    });

  const prepareAutomationInput = Effect.fn("PreviewManager.prepareAutomationInput")(function* (
    send: SendCommand,
    enableRuntime: boolean,
  ) {
    yield* Effect.all(
      [
        ...(enableRuntime ? [send("Runtime.enable")] : []),
        send("Input.setIgnoreInputEvents", { ignore: false }),
      ],
      { concurrency: 2, discard: true },
    );
  });

  /**
   * Where a mouse event at a page point has to be sent: the page's own
   * session, or the session of the cross-origin iframe under the point with
   * the transform into that frame's coordinates. See `frameInputRouting.ts`
   * for why the page's session cannot reach those frames in a parked tab.
   */
  interface MouseInputTarget {
    readonly sessionId: string | undefined;
    readonly transform: FrameTransform;
  }
  const PAGE_MOUSE_INPUT_TARGET: MouseInputTarget = {
    sessionId: undefined,
    transform: IDENTITY_FRAME_TRANSFORM,
  };
  const FRAME_ROUTING_OBJECT_GROUP = "t3-frame-input-routing";

  const frameSessionFor = Effect.fn("PreviewManager.frameSessionFor")(function* (
    control: BrowserControlSession,
    send: SendCommand,
    parentSessionId: string | undefined,
    frameId: string,
  ) {
    const key = parentSessionId ?? "";
    if (!control.frameAutoAttachSessions.has(key)) {
      // Existing iframes are announced before this command answers.
      yield* send(
        "Target.setAutoAttach",
        {
          autoAttach: true,
          waitForDebuggerOnStart: false,
          flatten: true,
          filter: [{ type: "iframe", exclude: false }],
        },
        parentSessionId,
      );
      control.frameAutoAttachSessions.add(key);
    }
    return control.frameSessions.get(frameId);
  });

  /** The frame id of the `<iframe>` an expression returns, in the given session. */
  const frameIdOfElement = (
    send: SendCommand,
    sessionId: string | undefined,
    expression: string,
  ): Effect.Effect<string | undefined, PreviewManagerError> =>
    Effect.gen(function* () {
      const elementResponse = (yield* send(
        "Runtime.evaluate",
        { expression, returnByValue: false, objectGroup: FRAME_ROUTING_OBJECT_GROUP },
        sessionId,
      )) as CdpEvaluationResult | undefined;
      const objectId = elementResponse?.exceptionDetails
        ? undefined
        : elementResponse?.result?.objectId;
      if (!objectId) return undefined;
      const described = (yield* send("DOM.describeNode", { objectId }, sessionId)) as
        | { readonly node?: { readonly frameId?: unknown } }
        | undefined;
      const frameId = described?.node?.frameId;
      return typeof frameId === "string" ? frameId : undefined;
    }).pipe(
      Effect.ensuring(
        send(
          "Runtime.releaseObjectGroup",
          { objectGroup: FRAME_ROUTING_OBJECT_GROUP },
          sessionId,
        ).pipe(Effect.ignore),
      ),
    );

  const resolveMouseInputTarget = Effect.fn("PreviewManager.resolveMouseInputTarget")(function* (
    control: BrowserControlSession,
    send: SendCommand,
    point: FramePoint,
  ) {
    let target = PAGE_MOUSE_INPUT_TARGET;
    for (let depth = 0; depth < MAX_FRAME_ROUTING_DEPTH; depth += 1) {
      const local = toFramePoint(target.transform, point);
      const geometryResponse = (yield* send(
        "Runtime.evaluate",
        { expression: frameAtPointExpression(local, "geometry"), returnByValue: true },
        target.sessionId,
      )) as CdpEvaluationResult | undefined;
      const geometry = geometryResponse?.exceptionDetails ? null : geometryResponse?.result?.value;
      if (!isFrameHitGeometry(geometry)) break;
      const parentSessionId = target.sessionId;
      const frameId = yield* frameIdOfElement(
        send,
        parentSessionId,
        frameAtPointExpression(local, "element"),
      );
      if (frameId === undefined) break;
      const sessionId = yield* frameSessionFor(control, send, parentSessionId, frameId);
      // A cross-origin frame that shares the page's process has no target of
      // its own, and the session that holds it already reaches it.
      if (sessionId === undefined) break;
      target = { sessionId, transform: composeFrameTransform(target.transform, geometry) };
    }
    return target;
  });

  /**
   * Routing is best effort: if it cannot work out the frame, the event goes
   * to the page as it always did. A human interrupt still stops the action.
   */
  const mouseInputTargetAt = (
    control: BrowserControlSession,
    send: SendCommand,
    point: FramePoint,
  ): Effect.Effect<MouseInputTarget, PreviewManagerError> =>
    resolveMouseInputTarget(control, send, point).pipe(
      Effect.catch((error: PreviewManagerError) =>
        isPreviewAutomationControlInterruptedError(error)
          ? Effect.fail(error)
          : Effect.succeed(PAGE_MOUSE_INPUT_TARGET),
      ),
    );

  /** The session of the cross-origin iframe that holds keyboard focus, if any. */
  const focusedFrameSession = (
    control: BrowserControlSession,
    send: SendCommand,
  ): Effect.Effect<string | undefined, PreviewManagerError> =>
    Effect.gen(function* () {
      let sessionId: string | undefined;
      for (let depth = 0; depth < MAX_FRAME_ROUTING_DEPTH; depth += 1) {
        const frameId = yield* frameIdOfElement(
          send,
          sessionId,
          FOCUSED_CROSS_ORIGIN_FRAME_EXPRESSION,
        );
        if (frameId === undefined) break;
        const child = yield* frameSessionFor(control, send, sessionId, frameId);
        if (child === undefined) break;
        sessionId = child;
      }
      return sessionId;
    }).pipe(
      Effect.catch((error: PreviewManagerError) =>
        isPreviewAutomationControlInterruptedError(error)
          ? Effect.fail(error)
          : Effect.succeed(undefined),
      ),
    );

  const withControlSession = Effect.fn("PreviewManager.withControlSession")(function* <A>(
    tabId: string,
    wc: Electron.WebContents,
    action: string,
    use: (
      send: SendCommand,
      sendCleanup: SendCommand,
      control: BrowserControlSession,
    ) => Effect.Effect<A, PreviewManagerError>,
    remoteUserInput?: true,
  ) {
    const sequence = yield* nextCounter(actionSequenceRef);
    const startedAt = yield* currentIso;
    const millis = yield* currentMillis;
    const actionEvent: PreviewAutomationActionEvent = {
      id: `browser-action-${millis.toString(36)}-${sequence.toString(36)}`,
      action,
      status: "running",
      startedAt,
    };
    if (!remoteUserInput) yield* pushAction(tabId, actionEvent);
    const epoch = (yield* Ref.get(controlEpochRef)).get(tabId) ?? 0;
    const inputGeneration = mutable.userInputGeneration;
    const inputAction = ["type", "press", "click", "drag"].includes(action);
    activityLeases.acquire(tabId, actionEvent.id, PreviewActivityConsumer.Automation);
    yield* recordActivityLeaseMetrics();
    const finalize = Effect.fn("PreviewManager.finalizeControlAction")(function* (
      exit: Exit.Exit<A, PreviewManagerError>,
    ) {
      if (remoteUserInput) return;
      const completedAt = yield* currentIso;
      if (exit._tag === "Success") {
        yield* replaceAction(tabId, {
          ...actionEvent,
          status: "succeeded",
          completedAt,
        });
      } else {
        const error = Option.getOrNull(Cause.findErrorOption(exit.cause));
        const interrupted = isPreviewAutomationControlInterruptedError(error);
        const errorMessage = isPreviewOperationError(error)
          ? PreviewOperationError.toTimelineMessage(error)
          : isPreviewAutomationEvaluationError(error)
            ? PreviewAutomationEvaluationError.toTimelineMessage(error)
            : isPreviewAutomationInvalidSelectorError(error)
              ? PreviewAutomationInvalidSelectorError.toTimelineMessage(error)
              : error instanceof Error
                ? error.message
                : String(error);
        yield* replaceAction(tabId, {
          ...actionEvent,
          status: interrupted ? "interrupted" : "failed",
          completedAt,
          error: errorMessage,
        });
      }
      const tabs = yield* SynchronizedRef.get(tabsRef);
      if (tabs.has(tabId)) yield* update(tabId, { controller: "none" });
    });
    return yield* Effect.gen(function* () {
      const control = yield* whileWebContentsAvailable(tabId, wc, ensureControlSession(tabId, wc));
      const execute = Effect.fn("PreviewManager.executeControlAction")(function* () {
        if (!remoteUserInput) {
          yield* update(tabId, { controller: "agent" });
          yield* markAgentWorkingTab(tabId);
        }
        const send: SendCommand = Effect.fn("PreviewManager.sendCommand")(
          function* (method, commandParams, sessionId) {
            const before = (yield* Ref.get(controlEpochRef)).get(tabId) ?? 0;
            if (
              !remoteUserInput &&
              (before !== epoch || (inputAction && inputGeneration !== mutable.userInputGeneration))
            ) {
              return yield* new PreviewAutomationControlInterruptedError({
                operation: action,
                tabId,
                webContentsId: wc.id,
              });
            }
            yield* ensureCurrentWebContents(tabId, wc);
            const result = yield* attemptPromise(
              { operation: `${action}.${method}`, tabId, webContentsId: wc.id },
              () => sendDebuggerCommand(wc, method, commandParams, sessionId),
            );
            yield* ensureCurrentWebContents(tabId, wc);
            const after = (yield* Ref.get(controlEpochRef)).get(tabId) ?? 0;
            if (
              !remoteUserInput &&
              (after !== epoch || (inputAction && inputGeneration !== mutable.userInputGeneration))
            ) {
              return yield* new PreviewAutomationControlInterruptedError({
                operation: action,
                tabId,
                webContentsId: wc.id,
              });
            }
            return result;
          },
        );
        // Cleanup commands must still run after human input invalidates the action's
        // control epoch. Otherwise a partially dispatched input can leave Chromium
        // with a held key or focus emulation enabled for subsequent actions.
        const sendCleanup: SendCommand = Effect.fn("PreviewManager.sendCleanupCommand")(
          function* (method, commandParams, sessionId) {
            yield* ensureCurrentWebContents(tabId, wc);
            return yield* attemptPromise(
              {
                operation: `${action}.cleanup.${method}`,
                tabId,
                webContentsId: wc.id,
              },
              () => sendDebuggerCommand(wc, method, commandParams, sessionId),
            );
          },
        );
        // Best effort: without it a picker simply opens natively, as before.
        if (inputAction)
          yield* lateHooks.holdFileChoosersForAgent(tabId, wc, send).pipe(Effect.ignore);
        return yield* use(send, sendCleanup, control);
      });
      return yield* whileWebContentsAvailable(tabId, wc, control.semaphore.withPermit(execute()));
    }).pipe(
      Effect.onExit(finalize),
      Effect.ensuring(
        Effect.gen(function* () {
          activityLeases.release(tabId, actionEvent.id);
          yield* recordActivityLeaseMetrics();
          if (
            !hasControlActivity(tabId) &&
            (yield* SynchronizedRef.get(tabsRef)).get(tabId)?.colorScheme === "system"
          ) {
            yield* detachControlSession(wc.id);
          }
        }),
      ),
    );
  });

  const evaluateWithDebugger = <A = unknown>(
    tabId: string,
    send: SendCommand,
    expression: string,
    options: DebuggerEvaluationOptions,
  ): Effect.Effect<A, PreviewManagerError> =>
    send(
      "Runtime.evaluate",
      {
        expression,
        awaitPromise: options.awaitPromise ?? true,
        returnByValue: options.returnByValue,
        userGesture: options.userGesture ?? false,
        ...(options.contextId === undefined ? {} : { contextId: options.contextId }),
      },
      options.sessionId,
    ).pipe(
      Effect.flatMap((rawResponse) => {
        const response = rawResponse as CdpEvaluationResult;
        if (!response.exceptionDetails) {
          return Effect.succeed(response.result?.value as A);
        }
        const detail = previewAutomationEvaluationDetail(response.exceptionDetails);
        return Effect.fail(
          new PreviewAutomationEvaluationError({
            tabId,
            detailKind: detail.detailKind,
            detailLength: detail.detail?.length ?? 0,
            cause: response.exceptionDetails,
          }),
        );
      }),
    );

  const automationLocator = (input: {
    readonly selector?: string | undefined;
    readonly locator?: string | undefined;
  }): string | null => input.locator ?? (input.selector ? `css=${input.selector}` : null);

  const automationSelectorDiagnostics = (input: {
    readonly selector?: string | undefined;
    readonly locator?: string | undefined;
  }): {
    readonly selectorKind: PreviewAutomationSelectorKind;
    readonly selectorLength?: number;
  } => {
    if (input.locator !== undefined) {
      return { selectorKind: "locator", selectorLength: input.locator.length };
    }
    if (input.selector !== undefined) {
      return { selectorKind: "selector", selectorLength: input.selector.length };
    }
    return { selectorKind: "focused-element" };
  };

  const ensurePlaywrightInjected = Effect.fn("PreviewManager.ensurePlaywrightInjected")(function* (
    tabId: string,
    send: SendCommand,
  ) {
    while (true) {
      const wc = yield* requireWebContents(tabId);
      const cached = playwrightExecutionContexts.get(tabId);
      if (cached?.webContentsId === wc.id) return cached.executionContextId;
      if (cached) invalidatePlaywrightExecutionContext(tabId);

      const generation = playwrightExecutionContextGenerations.get(tabId) ?? 0;
      yield* send("Page.enable");
      const frameTreeResponse = (yield* send("Page.getFrameTree")) as {
        readonly frameTree?: { readonly frame?: { readonly id?: unknown } };
      };
      const frameId = frameTreeResponse.frameTree?.frame?.id;
      if (typeof frameId !== "string" || frameId.length === 0) {
        return yield* new PreviewOperationError({
          operation: "ensurePlaywrightInjected.getMainFrame",
          tabId,
          webContentsId: wc.id,
          cause: new Error("Chromium did not return a main frame for the preview."),
        });
      }
      const isolatedWorldResponse = (yield* send("Page.createIsolatedWorld", {
        frameId,
        worldName: "t3-preview-playwright",
      })) as { readonly executionContextId?: unknown };
      const executionContextId = isolatedWorldResponse.executionContextId;
      if (typeof executionContextId !== "number") {
        return yield* new PreviewOperationError({
          operation: "ensurePlaywrightInjected.createIsolatedWorld",
          tabId,
          webContentsId: wc.id,
          cause: new Error("Chromium did not create a utility-world execution context."),
        });
      }
      const expression = yield* playwrightInstallExpression.pipe(
        Effect.mapError(
          (cause) =>
            new PreviewOperationError({
              operation: "ensurePlaywrightInjected",
              tabId,
              webContentsId: wc.id,
              cause,
            }),
        ),
      );
      yield* evaluateWithDebugger<boolean>(tabId, send, expression, {
        returnByValue: true,
        contextId: executionContextId,
      });
      yield* ensureCurrentWebContents(tabId, wc);
      if (generation !== (playwrightExecutionContextGenerations.get(tabId) ?? 0)) continue;
      playwrightExecutionContexts.set(tabId, {
        webContentsId: wc.id,
        executionContextId,
      });
      return executionContextId;
    }
  });

  const cancelPickElement = Effect.fn("PreviewManager.cancelPickElement")(function* (
    tabId: string,
  ) {
    const session = (yield* Ref.get(pickSessionsRef)).get(tabId);
    if (session) yield* session.cancel;
  });

  const detachListeners = Effect.fn("PreviewManager.detachListeners")(function* (
    webContentsId: number,
  ) {
    const managed = yield* Ref.modify(attachedRef, (attached) => [
      attached.get(webContentsId),
      replaceMap(attached, (copy) => {
        copy.delete(webContentsId);
      }),
    ]);
    if (managed) {
      yield* Deferred.succeed(managed.unavailable, undefined);
      yield* Scope.close(managed.scope, Exit.void).pipe(Effect.ignore);
    }
  });

  const handleWebContentsDestroyed = Effect.fn("PreviewManager.handleWebContentsDestroyed")(
    function* (tabId: string, webContentsId: number) {
      const currentTab = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
      if (currentTab?.webContentsId === webContentsId) {
        yield* closePopupWindowsForTab(tabId);
        yield* cancelTabDiagnosticsPublish(tabId);
      }
      // Wake any action blocked on Chromium before closing its debugger/listener
      // scopes. This prevents teardown from leaving an in-flight Promise holding
      // the dead Electron wrapper until a command timeout fires.
      invalidatePlaywrightExecutionContext(tabId, webContentsId);
      automationForegroundWebContentsIds.delete(webContentsId);
      yield* markWebContentsUnavailable(webContentsId);
      const updatedAt = yield* currentIso;
      const next = yield* SynchronizedRef.modify(tabsRef, (tabs) => {
        const current = tabs.get(tabId);
        if (current?.webContentsId !== webContentsId) {
          return [Option.none<PreviewTabState>(), tabs] as const;
        }
        const state: PreviewTabState = {
          ...current,
          webContentsId: null,
          snapshotStageId: null,
          controller: "none",
          devToolsOpen: false,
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
      });
      if (Option.isSome(next)) {
        yield* Ref.update(controlEpochRef, (epochs) =>
          replaceMap(epochs, (copy) => {
            copy.set(tabId, (epochs.get(tabId) ?? 0) + 1);
          }),
        );
      }
      yield* Effect.all(
        [
          detachControlSession(webContentsId),
          detachListeners(webContentsId),
          clearWebContentsDiagnostics(webContentsId),
        ],
        { concurrency: 3, discard: true },
      );
      if (Option.isSome(next)) yield* emit(tabId, next.value);
    },
  );

  const detachPopupWindow = Effect.fn("PreviewManager.detachPopupWindow")(function* (
    tabId: string,
    webContentsId: number,
  ) {
    const sessions = popupWindowsByTab.get(tabId) ?? [];
    const session = sessions.find((candidate) => candidate.webContents.id === webContentsId);
    if (!session) return;

    const remaining = sessions.filter((candidate) => candidate.webContents.id !== webContentsId);
    if (remaining.length > 0) popupWindowsByTab.set(tabId, remaining);
    else popupWindowsByTab.delete(tabId);
    popupTabByWebContentsId.delete(webContentsId);
    invalidatePlaywrightExecutionContext(tabId, webContentsId);
    automationForegroundWebContentsIds.delete(webContentsId);
    yield* markWebContentsUnavailable(webContentsId);
    yield* Effect.all(
      [
        detachControlSession(webContentsId),
        detachListeners(webContentsId),
        clearWebContentsDiagnostics(webContentsId),
      ],
      { concurrency: 3, discard: true },
    );
    if ((yield* SynchronizedRef.get(tabsRef)).has(tabId)) {
      // The remote frame switches back to the opener as soon as the child
      // closes. Emit even though the persisted tab fields did not change so
      // every client refreshes that surface promptly.
      yield* update(tabId, {});
    }
  });

  const closePopupWindowsForTab = Effect.fn("PreviewManager.closePopupWindowsForTab")(function* (
    tabId: string,
  ) {
    const sessions = [...(popupWindowsByTab.get(tabId) ?? [])];
    for (const session of sessions) {
      yield* detachPopupWindow(tabId, session.webContents.id);
      yield* attempt(
        {
          operation: "closePopupWindow",
          tabId,
          webContentsId: session.webContents.id,
        },
        () => {
          if (session.window.isDestroyed()) return;
          recordWindowsDesktopShutdown(environment, {
            event: "preview-popup-close-requested",
            windowId: session.window.id,
            source: "tab-cleanup",
          });
          session.window.close();
        },
      ).pipe(Effect.ignore);
    }
  });

  const tabControllers = new Map<string, "agent" | "user">();
  /**
   * Answers a download held for the user's approval.
   *
   * The tab card is cleared by the session's settled event rather than here,
   * so an answer arriving from anywhere — a second window, a reload — clears
   * every copy of the card rather than only the one that was clicked.
   */
  const answerDownloadApproval = Effect.fn("PreviewManager.answerDownloadApproval")(function* (
    id: string,
    decision: "allow-domain" | "allow-once" | "deny",
  ) {
    yield* browserSession.answerDownloadApproval(id, decision);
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
    DIAGNOSTICS_PUBLISH_INTERVAL_MS,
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
    noteUserInput,
    recordActivityLeaseMetrics,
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
    isWebContentsGone,
    webContentsGoneError,
    attempt,
    attemptPromise,
    attemptPromiseWithin,
    currentIso,
    inputClock,
    currentMillis,
    encodeJson,
    nextCounter,
    replaceMap,
    invalidatePlaywrightExecutionContext,
    invalidateDestroyedPlaywrightExecutionContext,
    withTabLifecycleLock,
    stopFrameCapture,
    deliverEvent,
    emitVideoSourceChanged,
    emit,
    emitNewTabRequest,
    update,
    markAgentWorkingTab,
    currentPopupForTab,
    raisePopupWindow,
    uncoverPopupWindow,
    currentWebContentsForTab,
    isCurrentWebContentsForTab,
    isCurrentOrPopupOpenerWebContentsForTab,
    TAB_DOWNLOAD_LIMIT,
    WAIT_FOR_DOWNLOAD_POLL_MS,
    keepPasskeyFromEvent,
    installSelectMenus,
    recheckSignInPage,
    installSignInListeners,
    fillPasswordForPerson,
    requireWebContents,
    ensureCurrentWebContents,
    failWhenWebContentsUnavailable,
    whileWebContentsAvailable,
    markWebContentsUnavailable,
    resolveArtifactPath,
    tabIdForWebContents,
    mainTabIdForWebContents,
    cancelTabDiagnosticsPublish,
    pushBounded,
    publishTabDiagnosticsNow,
    scheduleTabDiagnosticsPublish,
    appendLiveConsoleEntry,
    captureDiagnosticMessage,
    detachControlSession,
    clearWebContentsDiagnostics,
    hasControlActivity,
    detachControlSessionIfIdle,
    ensureControlSession,
    isAutomationDebuggerOwnershipConflict,
    pushAction,
    replaceAction,
    prepareAutomationInput,
    PAGE_MOUSE_INPUT_TARGET,
    FRAME_ROUTING_OBJECT_GROUP,
    frameSessionFor,
    frameIdOfElement,
    resolveMouseInputTarget,
    mouseInputTargetAt,
    focusedFrameSession,
    withControlSession,
    evaluateWithDebugger,
    automationLocator,
    automationSelectorDiagnostics,
    ensurePlaywrightInjected,
    cancelPickElement,
    detachListeners,
    handleWebContentsDestroyed,
    detachPopupWindow,
    closePopupWindowsForTab,
    mutable,
    tabControllers,
    answerDownloadApproval,
  };
});

export type PreviewControlContext = Effect.Success<ReturnType<typeof makePreviewControlContext>>;
