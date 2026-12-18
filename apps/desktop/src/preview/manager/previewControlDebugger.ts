import type {
  DesktopPreviewRecordingFrame,
  DesktopPreviewRemoteFrame,
  PreviewAutomationActionEvent,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SynchronizedRef from "effect/SynchronizedRef";

import { PreviewActivityConsumer, type PreviewActivityLeases } from "../ActivityLeases.ts";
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
import type { playwrightInjectedRuntimeInstallExpression } from "../PlaywrightInjectedRuntime.ts";
import {
  isPreviewAutomationControlInterruptedError,
  isPreviewAutomationEvaluationError,
  isPreviewAutomationInvalidSelectorError,
  isPreviewOperationError,
  PreviewAutomationControlInterruptedError,
  PreviewAutomationDebuggerAttachedError,
  PreviewAutomationDevToolsOpenError,
  PreviewAutomationEvaluationError,
  PreviewAutomationInvalidSelectorError,
  PreviewAutomationSelectorKind,
  PreviewManagerError,
  PreviewOperationError,
  PreviewTabNotFoundError,
  PreviewWebContentsNotFoundError,
  PreviewWebviewNotInitializedError,
  previewAutomationEvaluationDetail,
} from "../PreviewErrors.ts";
import { passkeyLeaseId, type PreviewTabState } from "../previewManagerHelpers.ts";
import type { PreviewControlDiagnostics } from "./previewControlDiagnostics.ts";
import {
  emptyBrowserDiagnostics,
  sendDebuggerCommand,
  type BrowserControlSession,
  type BrowserDiagnostics,
  type CdpEvaluationResult,
  type DebuggerEvaluationOptions,
  type FrameCaptureSession,
  type PlaywrightExecutionContext,
  type PreviewLateHooks,
  type PreviewMutableState,
  type PreviewOperationContext,
  type RecordingFrameListener,
  type RemoteFrameListener,
  type RemoteFrameSession,
  type SendCommand,
} from "./previewHelpers.ts";

/**
 * Where a mouse event at a page point has to be sent: the page's own
 * session, or the session of the cross-origin iframe under the point with
 * the transform into that frame's coordinates. See `frameInputRouting.ts`
 * for why the page's session cannot reach those frames in a parked tab.
 */
export interface MouseInputTarget {
  readonly sessionId: string | undefined;
  readonly transform: FrameTransform;
}

export interface PreviewControlDebuggerDeps {
  readonly parentScope: Scope.Scope;
  readonly runFork: <A, E>(effect: Effect.Effect<A, E>) => Fiber.Fiber<A, E>;
  readonly playwrightInstallExpression: ReturnType<
    typeof playwrightInjectedRuntimeInstallExpression
  >;
  readonly mutable: PreviewMutableState;
  readonly tabsRef: SynchronizedRef.SynchronizedRef<ReadonlyMap<string, PreviewTabState>>;
  readonly recordingFrameListenersRef: Ref.Ref<ReadonlySet<RecordingFrameListener>>;
  readonly remoteFrameListenersRef: Ref.Ref<ReadonlySet<RemoteFrameListener>>;
  readonly remoteFrameSessions: Map<string, RemoteFrameSession>;
  readonly controlSessionsRef: SynchronizedRef.SynchronizedRef<
    ReadonlyMap<number, BrowserControlSession>
  >;
  readonly diagnosticsRef: Ref.Ref<ReadonlyMap<number, BrowserDiagnostics>>;
  readonly cdpDiagnosticsWebContentsIds: Set<number>;
  readonly agentFileChooserWebContentsIds: Set<number>;
  readonly pendingFileChoosers: Map<
    string,
    { readonly webContentsId: number; readonly backendNodeId: number; readonly openedAt: number }
  >;
  readonly controlEpochRef: Ref.Ref<ReadonlyMap<string, number>>;
  readonly actionTimelineRef: Ref.Ref<
    ReadonlyMap<string, ReadonlyArray<PreviewAutomationActionEvent>>
  >;
  readonly actionSequenceRef: Ref.Ref<number>;
  readonly frameCaptureSessionsRef: SynchronizedRef.SynchronizedRef<
    ReadonlyMap<string, FrameCaptureSession>
  >;
  readonly activityLeases: PreviewActivityLeases;
  readonly automationForegroundMutationMutex: Semaphore.Semaphore;
  readonly passkeyGuestTabs: Map<number, string>;
  readonly automationForegroundWebContentsIds: Set<number>;
  readonly playwrightExecutionContexts: Map<string, PlaywrightExecutionContext>;
  readonly playwrightExecutionContextGenerations: Map<string, number>;
  readonly currentIso: Effect.Effect<string>;
  readonly currentMillis: Effect.Effect<number>;
  readonly attempt: <A>(
    errorContext: PreviewOperationContext,
    evaluate: () => A,
  ) => Effect.Effect<A, PreviewOperationError>;
  readonly attemptPromise: <A>(
    errorContext: PreviewOperationContext,
    evaluate: () => PromiseLike<A>,
  ) => Effect.Effect<A, PreviewOperationError>;
  readonly nextCounter: (ref: Ref.Ref<number>) => Effect.Effect<number>;
  readonly replaceMap: <K, V>(
    source: ReadonlyMap<K, V>,
    update: (copy: Map<K, V>) => void,
  ) => ReadonlyMap<K, V>;
  readonly recordActivityLeaseMetrics: () => Effect.Effect<void>;
  readonly invalidatePlaywrightExecutionContext: (tabId: string, webContentsId?: number) => void;
  readonly invalidateDestroyedPlaywrightExecutionContext: (
    tabId: string,
    webContentsId: number,
    executionContextId: unknown,
  ) => void;
  readonly deliverEvent: (
    eventKind:
      | "state-change"
      | "recording-frame"
      | "remote-frame"
      | "pointer-event"
      | "new-tab-request"
      | "video-source-change",
    tabId: string,
    delivery: () => Effect.Effect<void>,
  ) => Effect.Effect<void>;
  readonly update: (tabId: string, patch: Partial<PreviewTabState>) => Effect.Effect<void>;
  readonly markAgentWorkingTab: (tabId: string) => Effect.Effect<void>;
  readonly isCurrentWebContentsForTab: (tab: PreviewTabState, webContentsId: number) => boolean;
  readonly keepPasskeyFromEvent: (method: string, params: Record<string, unknown>) => void;
  readonly requireWebContents: (
    tabId: string,
  ) => Effect.Effect<
    Electron.WebContents,
    PreviewTabNotFoundError | PreviewWebviewNotInitializedError | PreviewWebContentsNotFoundError
  >;
  readonly ensureCurrentWebContents: (
    tabId: string,
    wc: Electron.WebContents,
  ) => Effect.Effect<void, PreviewTabNotFoundError | PreviewWebContentsNotFoundError>;
  readonly whileWebContentsAvailable: <A, E, R>(
    tabId: string,
    wc: Electron.WebContents,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | PreviewManagerError, R>;
  readonly tabIdForWebContents: (webContentsId: number) => Effect.Effect<string | null>;
}

export function makePreviewControlDebugger(
  deps: PreviewControlDebuggerDeps,
  diagnostics: PreviewControlDiagnostics,
  lateHooks: PreviewLateHooks,
) {
  const {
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
  } = deps;
  const { captureDiagnosticMessage } = diagnostics;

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

  return {
    detachControlSession,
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
  };
}

export type PreviewControlDebugger = ReturnType<typeof makePreviewControlDebugger>;
