"use client";

import { mediaChannelUrl } from "@t3tools/client-runtime/media/media-channel-socket";
import {
  createVideoStreamPublisher,
  supportsVideoStreamPublishing,
  type VideoStreamPublisher,
} from "@t3tools/client-runtime/media/video-stream-publisher";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  REMOTE_CONTROL_CHUNK_MAX_BASE64_LENGTH,
  REMOTE_CONTROL_MEDIA_DISPLAYS_KEY,
  type EnvironmentId,
  type RemoteControlDisplay,
} from "@t3tools/contracts";
import { useEffect, type RefObject } from "react";

import { remoteControlEnvironment } from "~/state/remoteControl";
import { readPreparedConnection } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";

import {
  encodeBlobToBase64,
  higherCaptureLimits,
  openDisplayStream,
  openSecureDesktopStream,
  REMOTE_CONTROL_TIMESLICE_MS,
  REMOTE_CONTROL_VIDEO_BITS_PER_SECOND,
  selectRemoteControlMimeType,
  stopStream,
  supportsRemoteControlVideo,
} from "./remoteControlEncoder";
import {
  REMOTE_CONTROL_PERMISSION_RETRY_ATTEMPTS,
  REMOTE_CONTROL_RECOVERY_GIVE_UP_MS,
  classifyCaptureFailure,
  recoveryDelayMs,
} from "./remoteControlHostStatus";
import { createRemoteControlVideoPublishQueue } from "./remoteControlVideoPublishQueue";
import type { ActiveShare } from "./RemoteControlHostOverlays";

export function commandError(result: Parameters<typeof squashAtomCommandFailure>[0]): Error {
  const cause = squashAtomCommandFailure(result);
  return cause instanceof Error ? cause : new Error(String(cause));
}

interface UseRemoteControlHostCaptureOptions {
  readonly active: ActiveShare | null;
  readonly activeRef: RefObject<ActiveShare | null>;
  readonly bridge: NonNullable<typeof window.desktopBridge>;
  readonly clientId: string;
  readonly environmentId: EnvironmentId;
  readonly imageFallback: boolean;
  readonly legacyWatchers: number | null | undefined;
  readonly pointerLockedRef: RefObject<boolean>;
  readonly cursorShapeRef: RefObject<string | undefined>;
  readonly selectedDisplayIdRef: RefObject<string | undefined>;
  readonly activeDisplayIdRef: RefObject<string | undefined>;
  readonly displaysRef: RefObject<ReadonlyArray<RemoteControlDisplay>>;
  readonly secureDesktopActiveRef: RefObject<boolean>;
  readonly captureInterruptedRef: RefObject<boolean>;
  readonly mediaPublisherRef: RefObject<VideoStreamPublisher | null>;
  readonly displaySelectionListenerRef: RefObject<(() => void) | null>;
  readonly videoRestartListenerRef: RefObject<(() => void) | null>;
  readonly syncHostStatus: () => void;
  readonly onSessionFailure: (session: ActiveShare, message: string) => void;
}

/**
 * Manages the host's screen capture and publishing pipelines while a share is
 * active: the binary video stream publisher, the legacy MediaRecorder WebM
 * encoder, and the JPEG fallback loop.
 */
export function useRemoteControlHostCapture({
  active,
  activeRef,
  bridge,
  clientId,
  environmentId,
  imageFallback,
  legacyWatchers,
  pointerLockedRef,
  cursorShapeRef,
  selectedDisplayIdRef,
  activeDisplayIdRef,
  displaysRef,
  secureDesktopActiveRef,
  captureInterruptedRef,
  mediaPublisherRef,
  displaySelectionListenerRef,
  videoRestartListenerRef,
  syncHostStatus,
  onSessionFailure,
}: UseRemoteControlHostCaptureOptions) {
  const publishVideoChunk = useAtomCommand(remoteControlEnvironment.publishVideoChunk, {
    label: "remote control video chunk",
    reportFailure: false,
  });
  const publishFrame = useAtomCommand(remoteControlEnvironment.publishFrame, {
    label: "remote control screen frame",
    reportFailure: false,
  });
  const hostMediaTicket = useAtomCommand(remoteControlEnvironment.hostMediaTicket, {
    reportFailure: false,
  });

  useEffect(() => {
    if (!active || !supportsVideoStreamPublishing()) return;
    const publisher = createVideoStreamPublisher({
      resolveUrl: async () => {
        const result = await hostMediaTicket({
          environmentId,
          input: {
            clientId,
            connectionId: active.connectionId,
            sessionId: active.session.sessionId,
          },
        });
        if (result._tag === "Failure") throw commandError(result);
        const connection = readPreparedConnection(environmentId);
        if (!connection) throw new Error("The environment is disconnected.");
        return mediaChannelUrl(connection.socketUrl, result.value.ticket);
      },
      openSource: async ({ highResolution }) => {
        if (secureDesktopActiveRef.current) {
          const secure = await openSecureDesktopStream(() =>
            bridge.captureRemoteControlFrame({
              maxWidth: 1_600,
              jpegQuality: 65,
              ...(selectedDisplayIdRef.current !== undefined
                ? { displayId: selectedDisplayIdRef.current }
                : {}),
            }),
          );
          const track = secure.stream.getVideoTracks()[0];
          if (!track) {
            secure.close();
            throw new Error("No secure-desktop video track was captured.");
          }
          activeDisplayIdRef.current = secure.displayId;
          displaysRef.current = secure.displays;
          publisher.broadcast(REMOTE_CONTROL_MEDIA_DISPLAYS_KEY, {
            ...(secure.displayId ? { activeDisplayId: secure.displayId } : {}),
            displays: secure.displays.map(({ scaleFactor: _scaleFactor, ...display }) => display),
          });
          return { track, close: secure.close, canCaptureHigher: false };
        }
        const catalog = await bridge.listRemoteControlCaptureSources();
        const match =
          catalog.sources.find(
            (candidate) => candidate.displayId === selectedDisplayIdRef.current,
          ) ??
          catalog.sources.find(
            (candidate) =>
              candidate.displayId === catalog.displays.find((display) => display.isPrimary)?.id,
          ) ??
          catalog.sources[0];
        if (!match) throw new Error("No capturable display was found.");
        const higher = higherCaptureLimits(
          catalog.displays.find((display) => display.id === match.displayId) ?? null,
        );
        const stream = await openDisplayStream(
          match.sourceId,
          ...(highResolution && higher ? [higher] : []),
        );
        const track = stream.getVideoTracks()[0];
        if (!track) {
          stopStream(stream);
          throw new Error("No video track was captured.");
        }
        activeDisplayIdRef.current = match.displayId;
        displaysRef.current = catalog.displays;
        publisher.broadcast(REMOTE_CONTROL_MEDIA_DISPLAYS_KEY, {
          ...(match.displayId ? { activeDisplayId: match.displayId } : {}),
          displays: catalog.displays.map(({ scaleFactor: _scaleFactor, ...display }) => display),
        });
        return { track, close: () => stopStream(stream), canCaptureHigher: higher !== null };
      },
      onCaptureError: () => {
        captureInterruptedRef.current = true;
        syncHostStatus();
      },
      onCaptureFrame: () => {
        captureInterruptedRef.current = false;
        syncHostStatus();
      },
    });
    mediaPublisherRef.current = publisher;
    return () => {
      publisher.stop();
      mediaPublisherRef.current = null;
    };
  }, [
    active,
    activeDisplayIdRef,
    bridge,
    captureInterruptedRef,
    clientId,
    displaysRef,
    environmentId,
    hostMediaTicket,
    mediaPublisherRef,
    secureDesktopActiveRef,
    selectedDisplayIdRef,
    syncHostStatus,
  ]);

  // Video path: a live MediaStream encoded by the platform codec. Falls back to
  // the JPEG loop below when this runtime cannot encode video, or when the
  // encoder fails to start.
  useEffect(() => {
    if (!active || legacyWatchers === 0 || imageFallback || !supportsRemoteControlVideo()) return;
    let cancelled = false;
    let sequence = 0;
    let stream: MediaStream | null = null;
    let closeCustomStream: (() => void) | null = null;
    let recorder: MediaRecorder | null = null;
    let restartTimer: number | null = null;
    let recoveryTimer: number | null = null;
    let recoveryAttempt = 0;
    // When the current outage began, so a host that never comes back is still
    // eventually given up on.
    let outageStartedAt: number | null = null;
    // Permission failures get a budget rather than ending the session on the
    // first frame; see REMOTE_CONTROL_PERMISSION_RETRY_ATTEMPTS.
    let permissionAttempts = 0;
    // Identifies the capture attempt an event belongs to. A recorder we tore
    // down ourselves fires its own stop/error afterwards, and without this its
    // late events would restart capture a second time.
    let generation = 0;
    type PublishItem = {
      readonly blob: Blob;
      readonly capturedAt: string;
      readonly displayId: string | undefined;
      readonly isInit: boolean;
    };
    let publishQueue: ReturnType<typeof createRemoteControlVideoPublishQueue<PublishItem>> | null =
      null;
    const mimeType = selectRemoteControlMimeType();
    if (!mimeType) return;

    const endSession = (message: string) => {
      if (cancelled) return;
      cancelled = true;
      publishQueue?.close();
      onSessionFailure(active, message);
    };

    const stopCapture = () => {
      generation += 1;
      publishQueue?.close();
      publishQueue = null;
      try {
        recorder?.stop();
      } catch {
        // A recorder already stopped by an error path throws; nothing to undo.
      }
      recorder = null;
      closeCustomStream?.();
      closeCustomStream = null;
      stopStream(stream);
      stream = null;
    };

    /**
     * The recovery path.
     *
     * Windows moves the desktop out from under a capture whenever it shows a
     * UAC prompt, which invalidates the duplication surface and ends the
     * capture track. That used to arrive here as a fatal encoder error and end
     * the session; it is really a pause, so capture is rebuilt on a backoff and
     * the session is only abandoned if the host stays gone for minutes.
     */
    const handleCaptureIssue = (cause: unknown) => {
      if (cancelled) return;
      const failure = classifyCaptureFailure(cause);
      if (failure.kind === "fatal") {
        permissionAttempts += 1;
        if (permissionAttempts > REMOTE_CONTROL_PERMISSION_RETRY_ATTEMPTS) {
          endSession(failure.message);
          return;
        }
        // Otherwise fall through and rebuild capture on the same backoff a
        // transient failure uses.
      }
      const now = performance.now();
      outageStartedAt ??= now;
      if (now - outageStartedAt > REMOTE_CONTROL_RECOVERY_GIVE_UP_MS) {
        endSession(failure.message);
        return;
      }
      captureInterruptedRef.current = true;
      syncHostStatus();
      stopCapture();
      if (recoveryTimer !== null) return;
      recoveryTimer = window.setTimeout(() => {
        recoveryTimer = null;
        if (cancelled) return;
        void startRecorder().catch(handleCaptureIssue);
      }, recoveryDelayMs(recoveryAttempt++));
    };

    const startRecorder = async () => {
      const attempt = generation;
      if (secureDesktopActiveRef.current) {
        const secure = await openSecureDesktopStream(() =>
          bridge.captureRemoteControlFrame({
            maxWidth: 1_600,
            jpegQuality: 65,
            ...(selectedDisplayIdRef.current !== undefined
              ? { displayId: selectedDisplayIdRef.current }
              : {}),
          }),
        );
        if (cancelled || attempt !== generation) {
          secure.close();
          return;
        }
        displaysRef.current = secure.displays;
        activeDisplayIdRef.current = secure.displayId;
        stream = secure.stream;
        closeCustomStream = secure.close;
      } else {
        const catalog = await bridge.listRemoteControlCaptureSources();
        if (cancelled || attempt !== generation) return;
        displaysRef.current = catalog.displays;
        const requested = selectedDisplayIdRef.current;
        const match =
          catalog.sources.find((candidate) => candidate.displayId === requested) ??
          catalog.sources.find(
            (candidate) =>
              candidate.displayId === catalog.displays.find((display) => display.isPrimary)?.id,
          ) ??
          catalog.sources[0];
        if (!match) throw new Error("No capturable display was found on this computer.");
        activeDisplayIdRef.current = match.displayId;

        stream = await openDisplayStream(match.sourceId);
        if (cancelled || attempt !== generation) {
          stopStream(stream);
          stream = null;
          return;
        }
      }
      // A capture whose surface is invalidated ends its track rather than
      // raising anything, so without this the stream simply goes quiet and the
      // viewer sits on a frozen frame with no explanation.
      for (const track of stream.getVideoTracks()) {
        track.addEventListener("ended", () => {
          if (attempt !== generation) return;
          handleCaptureIssue(new Error("The remote screen capture stopped."));
        });
      }

      // Each attempt gets its own queue: a queue that has reported an error is
      // permanently closed, so reusing it across a recovery would silently
      // drop every chunk that followed.
      const currentQueue = createRemoteControlVideoPublishQueue<PublishItem>({
        // A binary payload this large encodes to the contract's 4 MB base64
        // ceiling. Keeping this as the total retained budget also guarantees one
        // malformed MediaRecorder event cannot allocate an oversized base64 copy.
        maxPendingBytes: Math.floor(REMOTE_CONTROL_CHUNK_MAX_BASE64_LENGTH / 4) * 3,
        pauseAtBytes: 512 * 1_024,
        resumeAtBytes: 128 * 1_024,
        sizeOf: (item) => item.blob.size,
        publish: async ({ blob, capturedAt, displayId, isInit }) => {
          const data = await encodeBlobToBase64(blob);
          if (cancelled || attempt !== generation) return;
          const outcome = await publishVideoChunk({
            environmentId,
            input: {
              clientId,
              connectionId: active.connectionId,
              pointerLocked: pointerLockedRef.current,
              ...(cursorShapeRef.current !== undefined
                ? { cursorShape: cursorShapeRef.current }
                : {}),
              chunk: {
                sessionId: active.session.sessionId,
                sequence: sequence++,
                capturedAt,
                mimeType,
                isInit,
                data,
                ...(displayId !== undefined ? { displayId } : {}),
                ...(displaysRef.current.length > 0 ? { displays: displaysRef.current } : {}),
              },
            },
          });
          if (outcome._tag === "Failure") throw commandError(outcome);
        },
        onError: (cause) => {
          if (attempt !== generation) return;
          handleCaptureIssue(cause);
        },
      });
      publishQueue = currentQueue;

      const currentRecorder = new MediaRecorder(stream, {
        mimeType,
        videoBitsPerSecond: REMOTE_CONTROL_VIDEO_BITS_PER_SECOND,
      });
      recorder = currentRecorder;
      // MediaRecorder emits the container header in its first blob, so that one
      // is the init segment the broker retains for late-joining controllers.
      let isFirstBlob = true;
      currentRecorder.addEventListener("dataavailable", (event) => {
        if (cancelled || attempt !== generation || event.data.size === 0) return;
        // Real encoded output is the only proof capture recovered — `start()`
        // returning is not, since a dead surface still starts cleanly.
        if (outageStartedAt !== null) {
          outageStartedAt = null;
          recoveryAttempt = 0;
          captureInterruptedRef.current = false;
          syncHostStatus();
        }
        const isInit = isFirstBlob;
        isFirstBlob = false;
        currentQueue.enqueue(
          {
            blob: event.data,
            capturedAt: new Date().toISOString(),
            displayId: activeDisplayIdRef.current,
            isInit,
          },
          currentRecorder,
        );
      });
      currentRecorder.addEventListener("error", () => {
        if (attempt !== generation) return;
        handleCaptureIssue(new Error("The screen encoder stopped unexpectedly."));
      });
      // A recorder that stops on its own — rather than because we replaced it —
      // has lost its source and needs the same rebuild.
      currentRecorder.addEventListener("stop", () => {
        if (attempt !== generation) return;
        handleCaptureIssue(new Error("The screen encoder stopped unexpectedly."));
      });
      currentRecorder.start(REMOTE_CONTROL_TIMESLICE_MS);
    };

    // Switching monitors means a new stream, which means a new container: stop
    // the old recorder and start a fresh one whose first blob re-inits decoding.
    const applyDisplaySelection = () => {
      if (cancelled || selectedDisplayIdRef.current === activeDisplayIdRef.current) return;
      if (restartTimer !== null) return;
      restartTimer = window.setTimeout(() => {
        restartTimer = null;
        if (cancelled) return;
        stopCapture();
        void startRecorder().catch(handleCaptureIssue);
      }, 0);
    };

    // Debounced so several controllers attaching at once cost one restart.
    // Reuses the display-switch restart timer: both are "cut a new container".
    const applyVideoRestart = () => {
      if (cancelled || restartTimer !== null) return;
      restartTimer = window.setTimeout(() => {
        restartTimer = null;
        if (cancelled) return;
        stopCapture();
        void startRecorder().catch(handleCaptureIssue);
      }, 150);
    };

    displaySelectionListenerRef.current = applyDisplaySelection;
    videoRestartListenerRef.current = applyVideoRestart;
    void startRecorder().catch(handleCaptureIssue);

    return () => {
      cancelled = true;
      generation += 1;
      publishQueue?.close();
      displaySelectionListenerRef.current = null;
      videoRestartListenerRef.current = null;
      if (restartTimer !== null) window.clearTimeout(restartTimer);
      if (recoveryTimer !== null) window.clearTimeout(recoveryTimer);
      try {
        recorder?.stop();
      } catch {
        // A recorder already stopped by an error path throws; nothing to undo.
      }
      closeCustomStream?.();
      closeCustomStream = null;
      stopStream(stream);
    };
  }, [
    active,
    activeDisplayIdRef,
    bridge,
    captureInterruptedRef,
    clientId,
    cursorShapeRef,
    displaySelectionListenerRef,
    displaysRef,
    environmentId,
    imageFallback,
    legacyWatchers,
    onSessionFailure,
    pointerLockedRef,
    publishVideoChunk,
    secureDesktopActiveRef,
    selectedDisplayIdRef,
    syncHostStatus,
    videoRestartListenerRef,
  ]);

  useEffect(() => {
    // Only the fallback path runs the JPEG loop; the video encoder owns capture
    // whenever this runtime supports it.
    if (!active || legacyWatchers === 0 || (supportsRemoteControlVideo() && !imageFallback)) return;
    let cancelled = false;
    let sequence = 0;

    // The previous loop captured, awaited the publish round trip, then slept a
    // fixed 180ms — so the frame period was capture + network + 180ms, capping
    // the stream near 3-4fps regardless of how fast the machine or link was.
    // Now publishing overlaps the next capture and the pace is set by measured
    // work, so the stream runs as fast as the slower of the two stages allows.
    const TARGET_FRAME_INTERVAL_MS = 1_000 / 30;
    // One outstanding publish keeps capture busy while the previous frame is in
    // flight without letting a slow link build an unbounded backlog of stale
    // frames — on a congested link, dropping to the newest frame beats queueing.
    let inFlight: Promise<void> | null = null;
    let recoveryAttempt = 0;
    let outageStartedAt: number | null = null;
    // Permission failures get a budget rather than ending the session on the
    // first frame; see REMOTE_CONTROL_PERMISSION_RETRY_ATTEMPTS.
    let permissionAttempts = 0;

    const sleep = (ms: number) =>
      new Promise<void>((resolve) => window.setTimeout(resolve, Math.max(0, ms)));

    const endSession = (message: string) => {
      onSessionFailure(active, message);
    };

    const run = async () => {
      while (true) {
        if (cancelled || activeRef.current?.session.sessionId !== active.session.sessionId) {
          return;
        }
        const startedAt = performance.now();
        try {
          const captured = await bridge.captureRemoteControlFrame({
            maxWidth: 1_600,
            jpegQuality: 65,
            ...(selectedDisplayIdRef.current !== undefined
              ? { displayId: selectedDisplayIdRef.current }
              : {}),
          });
          if (cancelled) return;
          // Input mapping keys off this, so the fallback path has to keep it
          // current too — otherwise pointer coordinates are never remapped.
          activeDisplayIdRef.current = captured.displayId;
          displaysRef.current = captured.displays;

          // Settle the previous publish before starting another so at most one
          // frame is ever in flight.
          if (inFlight) {
            await inFlight;
            if (cancelled) return;
          }
          const frameSequence = sequence;
          sequence += 1;
          inFlight = publishFrame({
            environmentId,
            input: {
              clientId,
              connectionId: active.connectionId,
              pointerLocked: pointerLockedRef.current,
              ...(cursorShapeRef.current !== undefined
                ? { cursorShape: cursorShapeRef.current }
                : {}),
              frame: {
                sessionId: active.session.sessionId,
                sequence: frameSequence,
                ...captured,
              },
            },
          }).then((outcome) => {
            if (outcome._tag === "Failure") throw commandError(outcome);
          });

          if (outageStartedAt !== null) {
            outageStartedAt = null;
            recoveryAttempt = 0;
            permissionAttempts = 0;
            captureInterruptedRef.current = false;
            syncHostStatus();
          }
        } catch (cause) {
          if (cancelled) return;
          // A frame that cannot be captured is almost always a desktop the OS
          // has taken away for a moment — a UAC prompt, the lock screen, a
          // resolution change. Keep the session and try again.
          const failure = classifyCaptureFailure(cause);
          const now = performance.now();
          outageStartedAt ??= now;
          if (failure.kind === "fatal") permissionAttempts += 1;
          if (
            permissionAttempts > REMOTE_CONTROL_PERMISSION_RETRY_ATTEMPTS ||
            now - outageStartedAt > REMOTE_CONTROL_RECOVERY_GIVE_UP_MS
          ) {
            endSession(failure.message);
            return;
          }
          captureInterruptedRef.current = true;
          syncHostStatus();
          // A failed capture leaves the previous publish unobserved; drop it so
          // its rejection cannot surface later as an unhandled one.
          inFlight = inFlight?.catch(() => undefined) ?? null;
          await sleep(recoveryDelayMs(recoveryAttempt++));
          continue;
        }

        const elapsed = performance.now() - startedAt;
        // Yield to the event loop even when already behind, so input events
        // and session updates are not starved by a saturated capture loop.
        await sleep(TARGET_FRAME_INTERVAL_MS - elapsed);
      }
    };

    void run();
    return () => {
      cancelled = true;
      void bridge.resetRemoteControlInput();
    };
  }, [
    active,
    activeDisplayIdRef,
    activeRef,
    bridge,
    captureInterruptedRef,
    clientId,
    cursorShapeRef,
    displaysRef,
    environmentId,
    imageFallback,
    legacyWatchers,
    onSessionFailure,
    pointerLockedRef,
    publishFrame,
    selectedDisplayIdRef,
    syncHostStatus,
  ]);
}
