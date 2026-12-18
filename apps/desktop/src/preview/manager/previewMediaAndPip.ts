import type { DesktopPreviewVideoSource, DesktopPreviewRecordingFrame } from "@t3tools/contracts";
import { BrowserWindow, webContents } from "electron";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as SynchronizedRef from "effect/SynchronizedRef";

import { PREVIEW_PICTURE_IN_PICTURE_FRAME_CHANNEL } from "../../ipc/channels.ts";
import { attachAuxiliaryWebContentsGuards } from "../../window/DesktopWindowSecurity.ts";
import { PreviewActivityConsumer } from "../ActivityLeases.ts";
import {
  createScreencastPacer,
  REMOTE_FRAME_MIN_INTERVAL_MS,
  REMOTE_FRAME_SCREENCAST_QUALITY,
  REMOTE_FRAME_SETTLE_MS,
} from "../remoteFrameScreencast.ts";

import {
  PreviewTabNotFoundError,
  PreviewOperationError,
  PreviewManagerError,
} from "../PreviewErrors.ts";
import {
  PICTURE_IN_PICTURE_ASPECT_RATIO_EPSILON,
  PICTURE_IN_PICTURE_INITIAL_HEIGHT,
  PICTURE_IN_PICTURE_INITIAL_WIDTH,
  PICTURE_IN_PICTURE_MIN_HEIGHT,
  PICTURE_IN_PICTURE_MIN_WIDTH,
  RECORDING_FRAME_INTERVAL_MS,
  RECORDING_JPEG_QUALITY,
  isDesktopPreviewVideoSource,
  type PreviewTabState,
} from "../previewManagerHelpers.ts";

import {
  buildPreviewPictureInPictureDataUrl,
  fitPictureInPictureContentSize,
  artifactSiteSlug,
  REMOTE_VIEW_STAGE_ID,
  REMOTE_VIEW_LEASE_ID,
  type FrameCaptureConsumer,
  type PictureInPictureSession,
} from "./previewHelpers.ts";
import type { PreviewControlContext } from "./previewControlContext.ts";

export function makePreviewMediaOperations(
  ctx: PreviewControlContext,
  pictureInPicturePreloadPath: string,
) {
  const {
    fileSystem,
    hostPlatform,
    path,
    parentScope,
    runFork,
    resolvedArtifactDirectory,
    tabsRef,
    recordingFrameListenersRef,
    remoteFrameSessions,
    frameCaptureSessionsRef,
    activityLeases,
    recordActivityLeaseMetrics,
    pictureInPictureSessionsRef,
    pictureInPictureAspectRatiosRef,
    pictureInPictureMutationSemaphore,
    closingTabIdsRef,
    attempt,
    attemptPromise,
    attemptPromiseWithin,
    currentIso,
    currentMillis,
    replaceMap,
    withTabLifecycleLock,
    stopFrameCapture,
    deliverEvent,
    emit,
    update,
    currentWebContentsForTab,
    requireWebContents,
    detachControlSessionIfIdle,
    ensureControlSession,
  } = ctx;

  const captureScreenshot = Effect.fn("PreviewManager.captureScreenshot")(function* (
    tabId: string,
  ) {
    const wc = yield* requireWebContents(tabId);
    const [createdAt, millis, image] = yield* Effect.all([
      currentIso,
      currentMillis,
      attemptPromise(
        {
          operation: "captureScreenshot.capturePage",
          tabId,
          webContentsId: wc.id,
        },
        () => wc.capturePage(),
      ),
    ]);
    const id = `browser-screenshot-${artifactSiteSlug(wc.getURL())}-${millis.toString(36)}`;
    const artifactPath = path.join(resolvedArtifactDirectory, `${id}.png`);
    const data = image.toPNG();
    yield* fileSystem.makeDirectory(resolvedArtifactDirectory, { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new PreviewOperationError({
            operation: "captureScreenshot.makeDirectory",
            tabId,
            webContentsId: wc.id,
            artifactPath,
            cause,
          }),
      ),
    );
    yield* fileSystem.writeFile(artifactPath, data).pipe(
      Effect.mapError(
        (cause) =>
          new PreviewOperationError({
            operation: "captureScreenshot.writeFile",
            tabId,
            webContentsId: wc.id,
            artifactPath,
            cause,
          }),
      ),
    );
    return {
      id,
      tabId,
      path: artifactPath,
      mimeType: "image/png" as const,
      sizeBytes: data.byteLength,
      createdAt,
    };
  });

  const capturePreviewFrame = Effect.fn("PreviewManager.capturePreviewFrame")(function* (
    tabId: string,
  ) {
    const captureSession = (yield* SynchronizedRef.get(frameCaptureSessionsRef)).get(tabId);
    if (!captureSession) return;
    const wc = yield* requireWebContents(tabId);
    const image = yield* attemptPromise(
      {
        operation: "frameCapture.capturePage",
        tabId,
        webContentsId: wc.id,
      },
      () => wc.capturePage(),
    );
    const currentCaptureSession = yield* Effect.all(
      [SynchronizedRef.get(frameCaptureSessionsRef), SynchronizedRef.get(tabsRef)],
      { concurrency: 2 },
    ).pipe(
      Effect.map(([captureSessions, tabs]) => {
        const current = captureSessions.get(tabId);
        return current?.scope === captureSession.scope &&
          tabs.get(tabId)?.webContentsId === wc.id &&
          !wc.isDestroyed()
          ? current
          : undefined;
      }),
    );
    if (!currentCaptureSession) return;
    const size = yield* attempt(
      {
        operation: "frameCapture.measureFrame",
        tabId,
        webContentsId: wc.id,
      },
      () => image.getSize(),
    );
    if (
      !Number.isFinite(size.width) ||
      !Number.isFinite(size.height) ||
      size.width <= 0 ||
      size.height <= 0
    ) {
      return;
    }
    const encoded = yield* attempt(
      {
        operation: "frameCapture.encodeFrame",
        tabId,
        webContentsId: wc.id,
      },
      () => image.toJPEG(RECORDING_JPEG_QUALITY).toString("base64"),
    );
    const receivedAt = yield* currentIso;
    const frame: DesktopPreviewRecordingFrame = {
      tabId,
      data: encoded,
      width: size.width,
      height: size.height,
      receivedAt,
    };
    const deliveries: Array<Effect.Effect<void>> = [];
    if (currentCaptureSession.consumers.has("recording")) {
      const listeners = yield* Ref.get(recordingFrameListenersRef);
      deliveries.push(
        Effect.forEach(
          listeners,
          (listener) => deliverEvent("recording-frame", frame.tabId, () => listener(frame)),
          { discard: true },
        ),
      );
    }
    if (currentCaptureSession.consumers.has("picture-in-picture")) {
      const pictureInPictureWindow = (yield* SynchronizedRef.get(pictureInPictureSessionsRef)).get(
        tabId,
      )?.window;
      if (pictureInPictureWindow && !pictureInPictureWindow.isDestroyed()) {
        deliveries.push(
          Effect.gen(function* () {
            const previousAspectRatio = (yield* Ref.get(pictureInPictureAspectRatiosRef)).get(
              tabId,
            );
            const aspectRatio = frame.width / frame.height;
            if (
              previousAspectRatio === undefined ||
              Math.abs(previousAspectRatio - aspectRatio) > PICTURE_IN_PICTURE_ASPECT_RATIO_EPSILON
            ) {
              yield* attempt(
                {
                  operation: "pictureInPicture.setAspectRatio",
                  tabId,
                  webContentsId: wc.id,
                },
                () => {
                  const contentSize = fitPictureInPictureContentSize(
                    pictureInPictureWindow.getContentSize(),
                    aspectRatio,
                  );
                  pictureInPictureWindow.setAspectRatio(0);
                  pictureInPictureWindow.setContentSize(contentSize[0], contentSize[1], false);
                  pictureInPictureWindow.setAspectRatio(aspectRatio);
                },
              );
              yield* Ref.update(pictureInPictureAspectRatiosRef, (aspectRatios) =>
                replaceMap(aspectRatios, (copy) => {
                  copy.set(tabId, aspectRatio);
                }),
              );
            }
            yield* attempt(
              {
                operation: "pictureInPicture.deliverFrame",
                tabId,
                webContentsId: wc.id,
              },
              () => {
                pictureInPictureWindow.webContents.send(
                  PREVIEW_PICTURE_IN_PICTURE_FRAME_CHANNEL,
                  frame,
                );
              },
            );
          }).pipe(
            Effect.catch((error) =>
              Effect.logWarning("Picture-in-picture frame delivery failed.", {
                tabId,
                error,
              }),
            ),
          ),
        );
      }
    }
    yield* Effect.all(deliveries, { concurrency: 2, discard: true });
  });

  const startFrameCapture = Effect.fn("PreviewManager.startFrameCapture")(function* (
    tabId: string,
    consumer: FrameCaptureConsumer,
  ) {
    // Validate the tab synchronously, but treat capturePage failures as
    // transient. Chromium can return UnknownVizError while a hidden guest is
    // warming its first compositor frame; the scheduled loop should keep the
    // consumer alive and recover instead of tearing recording/PiP back down.
    yield* requireWebContents(tabId);
    const captureNextFrame = Effect.sleep(RECORDING_FRAME_INTERVAL_MS).pipe(
      Effect.andThen(capturePreviewFrame(tabId)),
      Effect.catch((error) =>
        Effect.logWarning("Background preview frame capture failed.", {
          tabId,
          error,
        }),
      ),
    );
    const created = yield* SynchronizedRef.modifyEffect(frameCaptureSessionsRef, (sessions) => {
      return Effect.gen(function* () {
        const tab = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
        if (!tab || (yield* Ref.get(closingTabIdsRef)).has(tabId)) {
          return yield* new PreviewTabNotFoundError({ tabId });
        }
        const current = sessions.get(tabId);
        if (current) {
          if (current.consumers.has(consumer)) {
            return [false, sessions] as const;
          }
          return [
            false,
            replaceMap(sessions, (copy) => {
              copy.set(tabId, {
                ...current,
                consumers: new Set([...current.consumers, consumer]),
              });
            }),
          ] as const;
        }
        const scope = yield* Scope.fork(parentScope, "sequential");
        yield* Effect.forkIn(Effect.forever(captureNextFrame), scope);
        return [
          true,
          replaceMap(sessions, (copy) => {
            copy.set(tabId, {
              scope,
              consumers: new Set([consumer]),
            });
          }),
        ] as const;
      });
    });
    activityLeases.acquire(
      tabId,
      `frame-capture:${consumer}`,
      consumer === "recording"
        ? PreviewActivityConsumer.Recording
        : PreviewActivityConsumer.PictureInPicture,
    );
    yield* recordActivityLeaseMetrics();
    if (!created) return;
    yield* capturePreviewFrame(tabId).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Initial background preview frame was not ready; capture will retry.", {
          tabId,
          consumer,
          error,
        }),
      ),
    );
  });

  /**
   * Puts a watched tab on (or takes it off) its resting stage, so a background
   * guest keeps drawing while a remote viewer watches it. A snapshot that
   * stages the tab meanwhile hands the stage back when it finishes.
   */
  const setRemoteViewStage = Effect.fn("PreviewManager.setRemoteViewStage")(function* (
    tabId: string,
    active: boolean,
  ) {
    const updatedAt = yield* currentIso;
    const staged = yield* SynchronizedRef.modify(tabsRef, (tabs) => {
      const current = tabs.get(tabId);
      if (!current) return [Option.none<PreviewTabState>(), tabs] as const;
      const snapshotStageId = active
        ? (current.snapshotStageId ?? REMOTE_VIEW_STAGE_ID)
        : current.snapshotStageId === REMOTE_VIEW_STAGE_ID
          ? null
          : current.snapshotStageId;
      if (snapshotStageId === current.snapshotStageId) {
        return [Option.none<PreviewTabState>(), tabs] as const;
      }
      const state: PreviewTabState = { ...current, snapshotStageId, updatedAt };
      return [
        Option.some(state),
        replaceMap(tabs, (copy) => {
          copy.set(tabId, state);
        }),
      ] as const;
    });
    if (Option.isSome(staged)) yield* emit(tabId, staged.value);
  });

  /**
   * (Re)starts the screencast of a watched tab on its current guest. The
   * pacer acknowledges frames; `invalidate` makes a still page draw once, so
   * the first picture arrives now rather than at the page's next change.
   */
  const startRemoteScreencast = Effect.fn("PreviewManager.startRemoteScreencast")(function* (
    tabId: string,
    wc: Electron.WebContents,
  ) {
    const session = remoteFrameSessions.get(tabId);
    if (!session) return;
    yield* ensureControlSession(tabId, wc);
    if (remoteFrameSessions.get(tabId) !== session || wc.isDestroyed()) return;
    session.pacer?.dispose();
    session.webContentsId = wc.id;
    session.pacer = createScreencastPacer({
      minIntervalMs: REMOTE_FRAME_MIN_INTERVAL_MS,
      settleMs: REMOTE_FRAME_SETTLE_MS,
      now: () => performance.now(),
      setTimer: (run, ms) => {
        const timer = runFork(
          Effect.sleep(Duration.millis(ms)).pipe(Effect.andThen(Effect.sync(run))),
        );
        return () => {
          runFork(Fiber.interrupt(timer));
        };
      },
      ack: (sessionId) => {
        if (wc.isDestroyed()) return;
        wc.debugger.sendCommand("Page.screencastFrameAck", { sessionId }).catch(() => undefined);
      },
      refresh: () => {
        if (!wc.isDestroyed()) wc.invalidate();
      },
    });
    yield* attemptPromise(
      { operation: "remoteFrames.startScreencast", tabId, webContentsId: wc.id },
      () =>
        wc.debugger.sendCommand("Page.startScreencast", {
          format: "jpeg",
          quality: REMOTE_FRAME_SCREENCAST_QUALITY,
          maxWidth: session.maxWidth,
          maxHeight: session.maxHeight,
          everyNthFrame: 1,
        }),
    );
    yield* attempt({ operation: "remoteFrames.invalidate", tabId, webContentsId: wc.id }, () =>
      wc.invalidate(),
    );
  });

  const stopRemoteFramesUnlocked = Effect.fn("PreviewManager.stopRemoteFrames")(function* (
    tabId: string,
  ) {
    const session = remoteFrameSessions.get(tabId);
    if (!session) return;
    remoteFrameSessions.delete(tabId);
    session.pacer?.dispose();
    activityLeases.release(tabId, REMOTE_VIEW_LEASE_ID);
    yield* recordActivityLeaseMetrics();
    yield* setRemoteViewStage(tabId, false);
    const webContentsId = session.webContentsId;
    if (webContentsId === null) return;
    const wc = webContents.fromId(webContentsId);
    if (wc && !wc.isDestroyed() && wc.debugger.isAttached()) {
      yield* attemptPromise(
        { operation: "remoteFrames.stopScreencast", tabId, webContentsId },
        () => wc.debugger.sendCommand("Page.stopScreencast"),
      ).pipe(Effect.ignore);
    }
    yield* detachControlSessionIfIdle(tabId, webContentsId);
  });

  /**
   * Streams a tab to remote viewers at up to `size` device pixels. Starting
   * again at the same size only asks the page to draw, so a viewer that joins
   * gets a current picture at once.
   */
  const startRemoteFramesUnlocked = Effect.fn("PreviewManager.startRemoteFrames")(function* (
    tabId: string,
    size: { readonly maxWidth: number; readonly maxHeight: number },
  ) {
    const wc = yield* requireWebContents(tabId);
    const existing = remoteFrameSessions.get(tabId);
    if (
      existing?.maxWidth === size.maxWidth &&
      existing.maxHeight === size.maxHeight &&
      existing.webContentsId === wc.id &&
      existing.pacer !== null
    ) {
      yield* attempt({ operation: "remoteFrames.invalidate", tabId, webContentsId: wc.id }, () =>
        wc.invalidate(),
      );
      return;
    }
    existing?.pacer?.dispose();
    remoteFrameSessions.set(tabId, {
      maxWidth: size.maxWidth,
      maxHeight: size.maxHeight,
      webContentsId: null,
      pacer: null,
    });
    activityLeases.acquire(tabId, REMOTE_VIEW_LEASE_ID, PreviewActivityConsumer.RemoteView);
    yield* recordActivityLeaseMetrics();
    yield* setRemoteViewStage(tabId, true);
    yield* startRemoteScreencast(tabId, wc).pipe(
      Effect.tapError(() => stopRemoteFramesUnlocked(tabId).pipe(Effect.ignore)),
    );
  });

  /** Asks a watched tab for one fresh picture; restarts its screencast on a replaced guest. */
  const refreshRemoteFrameUnlocked = Effect.fn("PreviewManager.refreshRemoteFrame")(function* (
    tabId: string,
  ) {
    const session = remoteFrameSessions.get(tabId);
    if (!session) return;
    const wc = yield* requireWebContents(tabId);
    if (session.webContentsId !== wc.id || session.pacer === null) {
      yield* setRemoteViewStage(tabId, true);
      yield* startRemoteScreencast(tabId, wc);
      return;
    }
    yield* attempt({ operation: "remoteFrames.invalidate", tabId, webContentsId: wc.id }, () =>
      wc.invalidate(),
    );
  });

  const stopRemoteFrames = (tabId: string) =>
    withTabLifecycleLock(tabId, stopRemoteFramesUnlocked(tabId));
  const startRemoteFrames = (
    tabId: string,
    size: { readonly maxWidth: number; readonly maxHeight: number },
  ) => withTabLifecycleLock(tabId, startRemoteFramesUnlocked(tabId, size));
  const refreshRemoteFrame = (tabId: string) =>
    withTabLifecycleLock(tabId, refreshRemoteFrameUnlocked(tabId));

  const releasePictureInPicture = Effect.fn("PreviewManager.releasePictureInPicture")(function* (
    tabId: string,
    expectedSession: PictureInPictureSession,
    closeWindow: boolean,
  ) {
    const removed = yield* SynchronizedRef.modify(pictureInPictureSessionsRef, (sessions) => {
      if (sessions.get(tabId) !== expectedSession) {
        return [false, sessions] as const;
      }
      return [
        true,
        replaceMap(sessions, (copy) => {
          copy.delete(tabId);
        }),
      ] as const;
    });
    if (!removed) return;
    yield* Deferred.interrupt(expectedSession.ready);
    yield* Scope.close(expectedSession.initializationScope, Exit.void).pipe(Effect.ignore);
    yield* Ref.update(pictureInPictureAspectRatiosRef, (aspectRatios) =>
      replaceMap(aspectRatios, (copy) => {
        copy.delete(tabId);
      }),
    );
    yield* stopFrameCapture(tabId, "picture-in-picture");
    const tabs = yield* SynchronizedRef.get(tabsRef);
    if (tabs.has(tabId)) {
      yield* update(tabId, { pictureInPicture: false });
    }
    if (closeWindow && !expectedSession.window.isDestroyed()) {
      yield* attempt({ operation: "pictureInPicture.close", tabId }, () =>
        expectedSession.window.close(),
      ).pipe(Effect.ignore);
    }
  });

  const closePictureInPictureUnlocked = Effect.fn("PreviewManager.closePictureInPictureUnlocked")(
    function* (tabId: string) {
      const pictureInPictureSession = (yield* SynchronizedRef.get(pictureInPictureSessionsRef)).get(
        tabId,
      );
      if (!pictureInPictureSession) {
        yield* stopFrameCapture(tabId, "picture-in-picture");
        const tabs = yield* SynchronizedRef.get(tabsRef);
        if (tabs.has(tabId)) {
          yield* update(tabId, { pictureInPicture: false });
        }
        return;
      }
      yield* releasePictureInPicture(tabId, pictureInPictureSession, true);
    },
  );

  const closePictureInPicture = Effect.fn("PreviewManager.closePictureInPicture")(function* (
    tabId: string,
  ) {
    yield* pictureInPictureMutationSemaphore.withPermit(closePictureInPictureUnlocked(tabId));
  });

  const closeAllPictureInPicture = Effect.fn("PreviewManager.closeAllPictureInPicture")(
    function* () {
      const sessions = yield* SynchronizedRef.get(pictureInPictureSessionsRef);
      yield* Effect.forEach(sessions.keys(), closePictureInPicture, {
        concurrency: "unbounded",
        discard: true,
      });
    },
  );

  const openPictureInPicture = Effect.fn("PreviewManager.openPictureInPicture")(function* (
    tabId: string,
  ) {
    const claim = yield* pictureInPictureMutationSemaphore.withPermit(
      Effect.gen(function* () {
        const existing = (yield* SynchronizedRef.get(pictureInPictureSessionsRef)).get(tabId);
        if (existing && !existing.window.isDestroyed()) {
          return { kind: "existing" as const, session: existing };
        }
        if (existing) {
          yield* releasePictureInPicture(tabId, existing, false);
        }
        const wc = yield* requireWebContents(tabId);
        const title = yield* attempt(
          {
            operation: "pictureInPicture.readTitle",
            tabId,
            webContentsId: wc.id,
          },
          () => wc.getTitle().trim(),
        );
        const pictureInPictureWindow = yield* attempt(
          {
            operation: "pictureInPicture.create",
            tabId,
            webContentsId: wc.id,
          },
          () =>
            new BrowserWindow({
              width: PICTURE_IN_PICTURE_INITIAL_WIDTH,
              height: PICTURE_IN_PICTURE_INITIAL_HEIGHT,
              minWidth: PICTURE_IN_PICTURE_MIN_WIDTH,
              minHeight: PICTURE_IN_PICTURE_MIN_HEIGHT,
              title: title.length > 0 ? `Preview · ${title}` : "Browser preview",
              show: false,
              alwaysOnTop: true,
              autoHideMenuBar: true,
              fullscreenable: false,
              maximizable: false,
              minimizable: false,
              resizable: true,
              skipTaskbar: true,
              backgroundColor: "#111111",
              ...(hostPlatform === "darwin" ? { type: "panel" as const } : {}),
              webPreferences: {
                preload: pictureInPicturePreloadPath,
                backgroundThrottling: false,
                contextIsolation: true,
                nodeIntegration: false,
                sandbox: true,
              },
            }),
        );
        const initializationScope = yield* Scope.fork(parentScope, "sequential");
        const ready = yield* Deferred.make<void, PreviewManagerError>();
        const session: PictureInPictureSession = {
          window: pictureInPictureWindow,
          webContentsId: wc.id,
          ready,
          initializationScope,
        };
        const onClosed = () => {
          runFork(
            pictureInPictureMutationSemaphore.withPermit(
              releasePictureInPicture(tabId, session, false),
            ),
          );
        };
        yield* attempt(
          {
            operation: "pictureInPicture.configure",
            tabId,
            webContentsId: wc.id,
          },
          () => {
            attachAuxiliaryWebContentsGuards(pictureInPictureWindow.webContents);
            pictureInPictureWindow.once("closed", onClosed);
            pictureInPictureWindow.setAlwaysOnTop(
              true,
              hostPlatform === "darwin" ? "floating" : "normal",
            );
            if (hostPlatform === "darwin") {
              pictureInPictureWindow.setVisibleOnAllWorkspaces(true, {
                visibleOnFullScreen: true,
                // Electron otherwise temporarily transforms the entire app into
                // a UIElement process, which removes the owning app from the Dock.
                skipTransformProcessType: true,
              });
            }
          },
        ).pipe(
          Effect.onError(() =>
            Effect.all(
              [
                Scope.close(initializationScope, Exit.void).pipe(Effect.ignore),
                attempt({ operation: "pictureInPicture.close", tabId }, () =>
                  pictureInPictureWindow.close(),
                ).pipe(Effect.ignore),
              ],
              { discard: true },
            ),
          ),
        );
        yield* SynchronizedRef.update(pictureInPictureSessionsRef, (sessions) =>
          replaceMap(sessions, (copy) => {
            copy.set(tabId, session);
          }),
        );
        return { kind: "created" as const, session };
      }),
    );
    const pictureInPictureSession = claim.session;
    if (claim.kind === "existing") {
      yield* Deferred.await(pictureInPictureSession.ready);
      return yield* pictureInPictureMutationSemaphore.withPermit(
        Effect.gen(function* () {
          const current = (yield* SynchronizedRef.get(pictureInPictureSessionsRef)).get(tabId);
          if (current !== pictureInPictureSession || pictureInPictureSession.window.isDestroyed()) {
            return yield* new PreviewOperationError({
              operation: "pictureInPicture.showExisting",
              tabId,
              webContentsId: pictureInPictureSession.webContentsId,
              cause: new Error("Picture-in-picture session closed before it became visible."),
            });
          }
          yield* attempt(
            {
              operation: "pictureInPicture.showExisting",
              tabId,
              webContentsId: pictureInPictureSession.webContentsId,
            },
            () => pictureInPictureSession.window.showInactive(),
          );
        }),
      );
    }

    const initialize = Effect.gen(function* () {
      yield* attemptPromise(
        {
          operation: "pictureInPicture.load",
          tabId,
          webContentsId: pictureInPictureSession.webContentsId,
        },
        () => pictureInPictureSession.window.loadURL(buildPreviewPictureInPictureDataUrl()),
      );
      const currentWebContents = yield* requireWebContents(tabId);
      if (
        currentWebContents.id !== pictureInPictureSession.webContentsId ||
        currentWebContents.isDestroyed()
      ) {
        return yield* new PreviewOperationError({
          operation: "pictureInPicture.validateWebContents",
          tabId,
          webContentsId: pictureInPictureSession.webContentsId,
          cause: new Error("Preview webview changed while picture-in-picture was opening."),
        });
      }
      yield* startFrameCapture(tabId, "picture-in-picture");
      yield* attempt(
        {
          operation: "pictureInPicture.show",
          tabId,
          webContentsId: pictureInPictureSession.webContentsId,
        },
        () => pictureInPictureSession.window.showInactive(),
      );
    });
    const initializationExit = yield* Effect.gen(function* () {
      const initializationFiber = yield* Effect.forkIn(
        initialize,
        pictureInPictureSession.initializationScope,
      );
      return yield* Fiber.await(initializationFiber);
    }).pipe(
      Effect.onInterrupt(() =>
        pictureInPictureMutationSemaphore.withPermit(
          releasePictureInPicture(tabId, pictureInPictureSession, true),
        ),
      ),
    );
    if (Exit.isSuccess(initializationExit)) {
      const published = yield* pictureInPictureMutationSemaphore.withPermit(
        Effect.gen(function* () {
          const current = (yield* SynchronizedRef.get(pictureInPictureSessionsRef)).get(tabId);
          if (current !== pictureInPictureSession || pictureInPictureSession.window.isDestroyed()) {
            if (current === pictureInPictureSession) {
              yield* releasePictureInPicture(tabId, pictureInPictureSession, false);
            }
            return false;
          }
          yield* update(tabId, { pictureInPicture: true });
          yield* Deferred.done(pictureInPictureSession.ready, initializationExit);
          return true;
        }),
      );
      if (published) return;
      return yield* Deferred.await(pictureInPictureSession.ready);
    }
    yield* Deferred.done(pictureInPictureSession.ready, initializationExit);
    const current = (yield* SynchronizedRef.get(pictureInPictureSessionsRef)).get(tabId);
    if (current === pictureInPictureSession) {
      yield* pictureInPictureMutationSemaphore.withPermit(
        releasePictureInPicture(tabId, pictureInPictureSession, true),
      );
    }
    return yield* Effect.failCause(initializationExit.cause);
  });

  /** Measures and captures exactly the surface receiving preview input. */
  const getTabVideoSource = Effect.fn("PreviewManager.getTabVideoSource")(function* (
    tabId: string,
    requesterWebContentsId: number,
  ): Effect.fn.Return<DesktopPreviewVideoSource | null> {
    const tab = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
    if (!tab || tab.webContentsId === null) return null;
    const opener = webContents.fromId(tab.webContentsId);
    const requester = webContents.fromId(requesterWebContentsId);
    const wc = currentWebContentsForTab(tab);
    if (
      !opener ||
      opener.isDestroyed() ||
      !requester ||
      requester.isDestroyed() ||
      opener.hostWebContents !== requester ||
      !wc ||
      wc.isDestroyed()
    )
      return null;
    const geometry = yield* attemptPromiseWithin<unknown>(
      { operation: "getTabVideoSource.viewport", tabId, webContentsId: wc.id },
      () =>
        wc.executeJavaScriptInIsolatedWorld(991, [
          {
            code: "({width: window.innerWidth, height: window.innerHeight, devicePixelRatio: window.devicePixelRatio})",
          },
        ]),
      2_000,
    ).pipe(Effect.orElseSucceed(() => null));
    if (typeof geometry !== "object" || geometry === null) return null;
    const current = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
    if (
      !current ||
      current.webContentsId !== tab.webContentsId ||
      currentWebContentsForTab(current) !== wc ||
      wc.isDestroyed() ||
      requester.isDestroyed()
    )
      return null;
    const descriptor = { ...geometry, sourceId: "pending", webContentsId: wc.id };
    if (!isDesktopPreviewVideoSource(descriptor)) return null;
    const sourceId = yield* attempt(
      { operation: "getTabVideoSource", tabId, webContentsId: wc.id },
      () => wc.getMediaSourceId(requester),
    ).pipe(Effect.orElseSucceed(() => null));
    return sourceId ? { ...descriptor, sourceId } : null;
  });

  /**
   * A one-shot id the window showing this tab can pass to getUserMedia to
   * capture the tab's sound. Chromium binds it to that window, so it is only
   * ever minted for the guest's own embedder.
   */
  const getTabAudioSource = Effect.fn("PreviewManager.getTabAudioSource")(function* (
    tabId: string,
  ) {
    const tab = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
    if (!tab || tab.webContentsId === null) return null;
    const wc = webContents.fromId(tab.webContentsId);
    if (!wc || wc.isDestroyed() || !wc.hostWebContents || wc.hostWebContents.isDestroyed()) {
      return null;
    }
    const embedder = wc.hostWebContents;
    return yield* attempt({ operation: "getTabAudioSource", tabId, webContentsId: wc.id }, () =>
      wc.getMediaSourceId(embedder),
    ).pipe(Effect.orElseSucceed(() => null));
  });

  const startRecording = Effect.fn("PreviewManager.startRecording")(function* (tabId: string) {
    yield* startFrameCapture(tabId, "recording");
  });

  const stopRecording = Effect.fn("PreviewManager.stopRecording")(function* (tabId: string) {
    yield* stopFrameCapture(tabId, "recording");
  });

  const saveRecording = Effect.fn("PreviewManager.saveRecording")(function* (
    tabId: string,
    mimeType: string,
    data: Uint8Array,
  ) {
    const [createdAt, millis] = yield* Effect.all([currentIso, currentMillis]);
    const id = `browser-recording-${millis.toString(36)}`;
    const extension = mimeType.includes("mp4") ? "mp4" : "webm";
    const artifactPath = path.join(resolvedArtifactDirectory, `${id}.${extension}`);
    yield* fileSystem.makeDirectory(resolvedArtifactDirectory, { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new PreviewOperationError({
            operation: "saveRecording.makeDirectory",
            tabId,
            artifactPath,
            cause,
          }),
      ),
    );
    yield* fileSystem.writeFile(artifactPath, data).pipe(
      Effect.mapError(
        (cause) =>
          new PreviewOperationError({
            operation: "saveRecording.writeFile",
            tabId,
            artifactPath,
            cause,
          }),
      ),
    );
    return {
      id,
      tabId,
      path: artifactPath,
      mimeType,
      sizeBytes: data.byteLength,
      createdAt,
    };
  });

  return {
    captureScreenshot,
    capturePreviewFrame,
    startFrameCapture,
    setRemoteViewStage,
    startRemoteScreencast,
    stopRemoteFrames,
    startRemoteFrames,
    refreshRemoteFrame,
    closePictureInPicture,
    closeAllPictureInPicture,
    openPictureInPicture,
    getTabVideoSource,
    getTabAudioSource,
    startRecording,
    stopRecording,
    saveRecording,
  };
}

export type PreviewMediaOperations = ReturnType<typeof makePreviewMediaOperations>;
