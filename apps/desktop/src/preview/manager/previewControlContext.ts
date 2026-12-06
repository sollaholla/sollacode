import type { DesktopPreviewNewTabRequest, PreviewAutomationActionEvent } from "@t3tools/contracts";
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
import { GUEST_SELECT_MENU_SOURCE } from "../GuestSelectMenu.ts";
import { playwrightInjectedRuntimeInstallExpression } from "../PlaywrightInjectedRuntime.ts";

import {
  PreviewTabNotFoundError,
  PreviewWebContentsNotFoundError,
  PreviewWebviewNotInitializedError,
  PreviewOperationError,
  PreviewArtifactPathOutsideDirectoryError,
  PreviewManagerError,
} from "../PreviewErrors.ts";
import { type NavigationAttempt, type PreviewTabState } from "../previewManagerHelpers.ts";

import { makePreviewControlDebugger } from "./previewControlDebugger.ts";
import { makePreviewControlDiagnostics } from "./previewControlDiagnostics.ts";
import {
  previewActivityLeasesCurrent,
  encodeUnknownJson,
  DEFAULT_ANNOTATION_THEME,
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
  type BrowserDiagnostics,
  type PointerEventListener,
  type ExpectedAgentInput,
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
  const tabControllers = new Map<string, "agent" | "user">();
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
    replaceMap,
    emit,
    mainTabIdForWebContents,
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
      attempt,
      attemptPromise,
      nextCounter,
      replaceMap,
      recordActivityLeaseMetrics,
      invalidatePlaywrightExecutionContext,
      invalidateDestroyedPlaywrightExecutionContext,
      deliverEvent,
      update,
      markAgentWorkingTab,
      isCurrentWebContentsForTab,
      keepPasskeyFromEvent,
      requireWebContents,
      ensureCurrentWebContents,
      whileWebContentsAvailable,
      tabIdForWebContents,
    },
    diagnostics,
    lateHooks,
  );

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
        yield* diagnostics.cancelTabDiagnosticsPublish(tabId);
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
          debuggerControl.detachControlSession(webContentsId),
          detachListeners(webContentsId),
          diagnostics.clearWebContentsDiagnostics(webContentsId),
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
        debuggerControl.detachControlSession(webContentsId),
        detachListeners(webContentsId),
        diagnostics.clearWebContentsDiagnostics(webContentsId),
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
    ...debuggerControl,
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
