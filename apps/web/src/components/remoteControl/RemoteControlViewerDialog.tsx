"use client";

import { useLatestRef, useIsomorphicLayoutEffect } from "~/hooks/useLatestRef";
import {
  createVideoStreamSubscriber,
  type VideoStreamSubscriber,
} from "@t3tools/client-runtime/media/video-stream-subscriber";
import { detectDecodableCodecs } from "@t3tools/client-runtime/media/video-codecs";
import { mediaChannelUrl } from "@t3tools/client-runtime/media/media-channel-socket";
import { RemoteControlMediaDisplays, REMOTE_CONTROL_MEDIA_DISPLAYS_KEY } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { usePreviewPageVisible } from "../preview/previewPageVisibility";
import { useEnvironment } from "~/state/environments";
import { readPreparedConnection } from "~/state/session";

import { RemoteClickMarkers, useRemoteClickFeedback } from "../preview/RemoteClickMarkers";

import { TOUCH_PRESS_MARKER_DELAY_MS } from "@t3tools/client-runtime/preview/click-feedback";
import { splitTextRuns } from "@t3tools/client-runtime/preview/text-runs";
import { createTouchActionMenu, TOUCH_TAP_GRACE_MS, type TouchMenuState } from "./touchActionMenu";
import { TouchActionRadialMenu } from "./TouchActionRadialMenu";

import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  RemoteControlControllerStreamEvent,
  RemoteControlDisplay,
  RemoteControlInput,
  RemoteControlPointerButton,
  RemoteControlSession,
  RemoteControlVideoChunk,
} from "@t3tools/contracts";
import {
  ClipboardPasteIcon,
  CopyIcon,
  Gamepad2Icon,
  KeyboardIcon,
  MaximizeIcon,
  MinimizeIcon,
  MonitorIcon,
  ShieldCheckIcon,
  SquareStackIcon,
} from "lucide-react";
import {
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";

import { useEnvironmentQuery } from "~/state/query";
import { isElectron } from "~/env";
import { useMacosDesktopTrafficLightsInset } from "~/hooks/useMacosDesktopTrafficLightsInset";
import { cn } from "~/lib/utils";
import { MACOS_TRAFFIC_LIGHTS_LEFT_INSET } from "~/workspaceTitlebar";
import {
  INITIAL_EVENT_CURSOR,
  takeUnseenEvents,
  type EventCursor,
} from "@t3tools/client-runtime/state/event-window";
import { remoteControlEnvironment } from "~/state/remoteControl";
import { useAtomCommand } from "~/state/use-atom-command";
import { useOnScreenKeyboard } from "~/hooks/useOnScreenKeyboard";

import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Spinner } from "../ui/spinner";
import { RemoteViewRegionLayer } from "../remoteView/RemoteViewRegionLayer";
import { remoteViewVisibleRegion } from "../remoteView/remoteViewTransform";
import { RemoteViewZoomReadout, useRemoteViewZoom } from "../remoteView/RemoteViewZoom";
import {
  announceArrivingCopy,
  announceClipboardRead,
  copyArrivingText,
  readThisDeviceClipboard,
  remotePasteSteps,
} from "../remoteView/remoteClipboard";
import { toastManager } from "../ui/toast";
import {
  controllerPlatform,
  objectContainContentRect,
  normalizeRemoteControlKeyCode,
  normalizedRemotePoint,
  remotePointerButton,
  remoteSurfaceCursorStyle,
  requestPointerLockIfSupported,
  shouldForwardEscapeOnPointerUnlock,
  shouldForwardRemoteSurfaceInput,
} from "./remoteControlInput";
import { RemoteControlFpsOverlay } from "./RemoteControlFpsOverlay";
import {
  advanceFpsLookPointer,
  type FpsMovementCode,
  shouldShowFpsController,
} from "./remoteControlFpsController";
import { createRemoteControlInputScheduler } from "./remoteControlInputScheduler";
import { describeHostStatus } from "./remoteControlHostStatus";
import { clampPointerDelta } from "./remoteControlPointerMotion";
import { resolveRemoteControlSurface } from "./remoteControlSurfaceState";
import {
  createRemoteControlVideoSink,
  describeUnsupportedCodec,
  formatVideoStats,
  VIDEO_MAX_QUEUED_BYTES,
  VIDEO_MAX_QUEUED_CHUNKS,
  type RemoteControlVideoSink,
} from "./remoteControlPlayer";

/**
 * How long an approved session may show nothing before the spinner admits that
 * this is longer than it should be. Comfortably past the 5s video watchdog, so
 * a session that merely fell back to JPEG never trips it.
 */
const FIRST_FRAME_SLOW_MS = 12_000;
/** Longest `text` input the remote-control contract accepts. */
const REMOTE_CONTROL_TEXT_MAX_CHARS = 256;
/** Longest paste typed on a remote computer, which types it a key at a time. */
const REMOTE_CONTROL_PASTE_MAX_CHARS = 2_000;
/** The host waits up to a second for its clipboard; this allows for the trip both ways. */
const REMOTE_CONTROL_COPY_TIMEOUT_MS = 8_000;

function failureMessage(result: Parameters<typeof squashAtomCommandFailure>[0]): string {
  const cause = squashAtomCommandFailure(result);
  return cause instanceof Error && cause.message.trim()
    ? cause.message
    : "Remote control could not be started.";
}

/** Magnification steps the two magnifier buttons walk between. */
const isMediaDisplays = Schema.is(RemoteControlMediaDisplays);

export function RemoteControlViewerDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const { environmentId, environmentLabel, open, onOpenChange } = props;
  const environment = useEnvironment(environmentId);
  const pageVisible = usePreviewPageVisible();
  const needsMacosTrafficLightsInset = useMacosDesktopTrafficLightsInset();
  const [mediaCodecs, setMediaCodecs] = useState<ReadonlyArray<string>>([]);
  const [mediaDisabled, setMediaDisabled] = useState(false);
  const frameCanvasRef = useRef<HTMLCanvasElement>(null);
  const regionCanvasRef = useRef<HTMLCanvasElement>(null);
  const mediaSubscriberRef = useRef<VideoStreamSubscriber | null>(null);
  const mediaEnabled =
    !mediaDisabled &&
    mediaCodecs.length > 0 &&
    environment?.serverConfig?.environment.capabilities.remoteControlMediaChannel === true;
  const mediaTicket = useAtomCommand(remoteControlEnvironment.mediaTicket, {
    reportFailure: false,
  });
  useEffect(() => {
    let cancelled = false;
    void detectDecodableCodecs().then((codecs) => {
      if (!cancelled) setMediaCodecs(codecs);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  const generatedId = useId();
  const clientId = `controller-${generatedId}`;
  const [session, setSession] = useState<RemoteControlSession | null>(null);
  const [frameData, setFrameData] = useState<string | null>(null);
  const [displays, setDisplays] = useState<ReadonlyArray<RemoteControlDisplay>>([]);
  const [activeDisplayId, setActiveDisplayId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [inputError, setInputError] = useState<string | null>(null);
  // A host condition that suspends the stream without ending it — a UAC prompt
  // being the usual one. Cleared by the host reporting itself healthy again.
  const [hostNotice, setHostNotice] = useState<string | null>(null);
  const [inputCaptured, setInputCaptured] = useState(false);
  const inputCapturedRef = useRef(false);
  // Mirrors the remote pointer grab. `remoteLocked` is what the host reports;
  // `pointerLocked` is what the browser actually granted, which can lag or be
  // refused (pointer lock needs a user gesture and can be denied outright).
  const [remoteLocked, setRemoteLocked] = useState(false);
  const remoteLockedRef = useRef(false);
  useIsomorphicLayoutEffect(() => {
    remoteLockedRef.current = remoteLocked;
  });
  // Host OS cursor shape, mirrored onto the local cursor while input is
  // captured so hovering a remote text field shows the beam, a link the hand.
  const [remoteCursorShape, setRemoteCursorShape] = useState("default");
  const [pointerLocked, setPointerLocked] = useState(false);
  const pointerLockedRef = useRef(false);
  // Armed by the user; the controller only appears once something actually
  // locks the pointer, which is when relative motion starts meaning anything.
  const [fpsArmed, setFpsArmed] = useState(false);
  const programmaticPointerUnlockRef = useRef(false);
  const surfaceElementRef = useRef<HTMLDivElement | null>(null);
  const requestStartedRef = useRef(false);
  const frameImageRef = useRef<HTMLImageElement>(null);
  const frameVideoRef = useRef<HTMLVideoElement>(null);
  const [videoMimeType, setVideoMimeType] = useState<string | null>(null);
  // Bumped per init segment: each container needs a fresh MediaSource even
  // when the codec string is identical across encoder restarts.
  const [videoEpoch, setVideoEpoch] = useState(0);
  const videoSinkRef = useRef<RemoteControlVideoSink | null>(null);
  const videoMimeTypeRef = useRef<string | null>(null);
  const pendingChunksRef = useRef<RemoteControlVideoChunk[]>([]);
  const pendingChunkBytesRef = useRef(0);
  // Set once video is confirmed undecodable here, which permanently hands the
  // session back to the JPEG frames the host also understands.
  //
  // Deliberately not shown to the user. Falling back is the session working as
  // designed — the picture arrives either way — so the string is a diagnostic,
  // surfaced on the surface element as a data attribute for debugging and
  // nowhere else. It used to render as an amber banner over the desktop and as
  // a headline explaining itself, which read as a failure at the exact moment
  // the viewer was successfully recovering.
  const [videoUnavailable, setVideoUnavailable] = useState<string | null>(null);
  const videoUnavailableRef = useRef<string | null>(null);
  useIsomorphicLayoutEffect(() => {
    videoUnavailableRef.current = videoUnavailable;
  });
  // Whether anything has actually been painted yet, by either path. Until this
  // flips, the surface is a black rectangle that looks broken.
  const [hasRenderedFrame, setHasRenderedFrame] = useState(false);
  const [firstFrameSlow, setFirstFrameSlow] = useState(false);
  const [isFullScreen, setIsFullScreen] = useState(false);
  /**
   * iPhone Safari implements the Fullscreen API for <video> only — an
   * arbitrary element cannot go fullscreen at all, so the button did nothing
   * on the one device most likely to want it. This fills the viewport with CSS
   * instead, which is what the user was asking for either way.
   */
  const [pseudoFullScreen, setPseudoFullScreen] = useState(false);
  // Two fingers own the picture (pinch to zoom, drag both to move) and one
  // finger owns the remote machine; nothing reaches the host while two are
  // down. See `RemoteViewZoom`.
  const zoomView = useRemoteViewZoom();
  // Read inside event handlers that are not re-created per render. Flipped
  // synchronously by the pointer handlers as well: the gate must close on
  // the very sample that starts the pinch, not one render later.
  const zoomViewAdjustingRef = useLatestRef(zoomView.pinching);
  const zoomAdjusting = zoomView.pinching;
  // Touch devices have no hardware keyboard to capture; this summons the
  // on-screen one via a hidden input and forwards its text natively.
  const [virtualKeyboardOpen, setVirtualKeyboardOpen] = useState(false);
  // The FPS thumbsticks and the on-screen keyboard summoner are touch
  // affordances. A desktop client captures the real mouse and keyboard
  // directly, so there the buttons are dead weight.
  const touchClient = useOnScreenKeyboard();
  const virtualKeyboardInputRef = useRef<HTMLInputElement>(null);
  const { feedback: clickFeedback, markers: clickMarkers } = useRemoteClickFeedback(
    JSON.stringify([environmentId, session?.sessionId, session?.status, activeDisplayId]),
  );
  const [clickFrameSize, setClickFrameSize] = useState<{ width: number; height: number } | null>(
    null,
  );
  const updateClickFrameSize = (width: number, height: number) => {
    setClickFrameSize((current) =>
      current?.width === width && current.height === height ? current : { width, height },
    );
  };
  const sessionRef = useLatestRef(session);
  const inputSequenceRef = useRef(0);
  /** Copy receipts awaited, by `${sessionId}:${sequence}`; null when none will come. */
  const copyReceiptsRef = useRef(new Map<string, (text: string | null) => void>());
  const pressedKeysRef = useRef(new Map<string, string>());
  const [touchMenu, setTouchMenu] = useState<TouchMenuState | null>(null);
  const touchCallbacksRef = useRef<Parameters<typeof createTouchActionMenu>[0] | null>(null);
  const [touchActions] = useState(() =>
    createTouchActionMenu({
      menu: (state) => {
        if (state) clickFeedback.cancelPress();
        setTouchMenu(state);
      },
      pointer: (...args) => touchCallbacksRef.current?.pointer(...args),
      scroll: (...args) => touchCallbacksRef.current?.scroll(...args),
      tapGraceMs: TOUCH_TAP_GRACE_MS,
    }),
  );
  const pressedPointerButtonRef = useRef<RemoteControlPointerButton | null>(null);
  const lastPointerPointRef = useRef({ x: 0.5, y: 0.5 });
  const platform = useMemo(() => controllerPlatform(navigator.userAgent), []);
  const requestAccess = useAtomCommand(remoteControlEnvironment.requestAccess, {
    label: "request remote control",
    reportFailure: false,
  });
  const cancel = useAtomCommand(remoteControlEnvironment.cancel, {
    label: "cancel remote control",
    reportFailure: false,
  });
  const sendInputCommand = useAtomCommand(remoteControlEnvironment.sendInput, {
    label: "send remote-control input",
    reportFailure: false,
  });
  const watch = useEnvironmentQuery(
    open && session
      ? remoteControlEnvironment.watch({
          environmentId,
          input: { sessionId: session.sessionId, mediaChannel: mediaEnabled },
        })
      : null,
  );

  useEffect(() => {
    if (!open || requestStartedRef.current) return;
    requestStartedRef.current = true;
    setError(null);
    setFrameData(null);
    setMediaDisabled(false);
    setHasRenderedFrame(false);
    setFirstFrameSlow(false);

    void (async () => {
      const result = await requestAccess({
        environmentId,
        input: {
          clientId,
          requestedCapabilities: ["screen", "pointer", "keyboard"],
        },
      });
      if (result._tag === "Failure") {
        setError(failureMessage(result));
        return;
      }
      setSession(result.value);
    })();
  }, [clientId, environmentId, open, requestAccess]);

  /**
   * Buffers chunks until the <video> element exists, then hands them to the
   * sink. The codec is only known from the first chunk, so the element cannot
   * be rendered any earlier — and a chunk that arrives in between must not be
   * lost, or decoding starts mid-container and never recovers.
   */
  const appendVideoChunk = useCallback((chunk: RemoteControlVideoChunk) => {
    if (videoUnavailableRef.current) return;
    if (Math.ceil((chunk.data.length * 3) / 4) > VIDEO_MAX_QUEUED_BYTES) {
      pendingChunksRef.current = [];
      pendingChunkBytesRef.current = 0;
      setVideoUnavailable(
        "A video chunk exceeded the playback budget. Falling back to image frames.",
      );
      return;
    }
    // EVERY init segment supersedes the current container, same codec or not:
    // a host encoder restart (watcher joined, monitor switch, capture
    // recovery) restarts timestamps at zero, and appending a second WebM
    // header into a live SourceBuffer is exactly the "stream parsing failed"
    // demuxer error that used to kill video. A fresh MediaSource per
    // container is the only shape Chromium accepts.
    if (chunk.isInit) {
      videoSinkRef.current?.dispose();
      videoSinkRef.current = null;
      videoMimeTypeRef.current = chunk.mimeType;
      pendingChunksRef.current = [chunk];
      pendingChunkBytesRef.current = Math.ceil((chunk.data.length * 3) / 4);
      setVideoMimeType(chunk.mimeType);
      // The mime is often unchanged across restarts, so a separate nonce is
      // what actually re-runs the sink-attach effect.
      setVideoEpoch((epoch) => epoch + 1);
      return;
    }
    if (videoSinkRef.current) {
      videoSinkRef.current.append(chunk);
      return;
    }
    // The element may not mount promptly in a throttled/background renderer.
    if (pendingChunksRef.current.length > 0) {
      const bytes = Math.ceil((chunk.data.length * 3) / 4);
      if (
        pendingChunksRef.current.length >= VIDEO_MAX_QUEUED_CHUNKS ||
        pendingChunkBytesRef.current + bytes > VIDEO_MAX_QUEUED_BYTES
      ) {
        pendingChunksRef.current = [];
        pendingChunkBytesRef.current = 0;
        setVideoUnavailable("The video surface fell behind. Falling back to image frames.");
        return;
      }
      pendingChunksRef.current.push(chunk);
      pendingChunkBytesRef.current += bytes;
    }
  }, []);

  // Attaches the sink once the element for this codec has mounted; re-runs per
  // init segment (videoEpoch) because each container needs its own MediaSource.
  useEffect(() => {
    if (!videoMimeType || videoSinkRef.current) return;
    const unsupported = describeUnsupportedCodec(videoMimeType);
    if (unsupported) {
      setVideoUnavailable(unsupported);
      return;
    }
    const video = frameVideoRef.current;
    if (!video) return;
    const sink = createRemoteControlVideoSink(videoMimeType, video, (detail) => {
      // A failed sink cannot resume without a new container. The image path
      // keeps control usable even when a decoder stalls after its first frame.
      setVideoUnavailable(detail);
    });
    if (!sink) {
      setVideoUnavailable(`This client could not start video playback (${videoMimeType}).`);
      return;
    }
    videoSinkRef.current = sink;
    video.src = sink.url;
    for (const pending of pendingChunksRef.current) sink.append(pending);
    pendingChunksRef.current = [];
    pendingChunkBytesRef.current = 0;
  }, [videoEpoch, videoMimeType]);

  /**
   * Watchdog. Chunks can arrive and append cleanly yet still decode to nothing,
   * which renders as an unexplained black rectangle. If no frame has decoded a
   * few seconds in, say so and fall back to JPEG rather than sit on black.
   */
  useEffect(() => {
    if (!videoMimeType || videoUnavailable) return;
    const timer = window.setTimeout(() => {
      const video = frameVideoRef.current;
      if (video && video.videoWidth > 0) {
        return;
      }
      const stats = videoSinkRef.current?.stats();
      setVideoUnavailable(
        `No video decoded from the host after 5s (${videoMimeType}). Falling back to image frames.` +
          (stats ? ` [${formatVideoStats(stats)}]` : " [no video sink was created]"),
      );
    }, 5_000);
    return () => window.clearTimeout(timer);
    // videoEpoch re-arms the window per container: an encoder restart replaces
    // the element's media, so the previous container's verdict is stale.
  }, [videoEpoch, videoMimeType, videoUnavailable]);

  useEffect(
    () => () => {
      videoSinkRef.current?.dispose();
      videoSinkRef.current = null;
    },
    [],
  );

  // Everything the host and broker have sent that this component has not yet
  // handled. `watch.data` is a window of recent events, not the latest one: an
  // instantly-approved session delivers "approved" and the retained video chunk
  // together, and reacting to only the newest of them left this on "Approve on
  // <host>" while the host streamed.
  const watchCursorRef = useRef<EventCursor>(INITIAL_EVENT_CURSOR);
  useEffect(() => {
    const unseen = takeUnseenEvents(watch.data, watchCursorRef.current);
    watchCursorRef.current = unseen.cursor;
    const applyWatchEvent = (event: RemoteControlControllerStreamEvent): void => {
      if (event.type === "input-acknowledged") {
        const key = `${event.sessionId}:${event.sequence}`;
        const copied = copyReceiptsRef.current.get(key);
        if (copied) {
          copyReceiptsRef.current.delete(key);
          // Not applied means the host copied nothing (or could not press keys).
          copied(event.applied ? (event.clipboardText ?? "") : "");
          return;
        }
        clickFeedback.settle(key, event.applied);
        return;
      }
      if (event.type === "video-chunk") {
        if (event.chunk.displays) setDisplays(event.chunk.displays);
        if (event.chunk.displayId) setActiveDisplayId(event.chunk.displayId);
        appendVideoChunk(event.chunk);
        return;
      }
      if (event.type === "pointer-lock-changed") {
        setRemoteLocked(event.locked);
        return;
      }
      if (event.type === "cursor-changed") {
        setRemoteCursorShape(event.shape);
        return;
      }
      if (event.type === "host-status") {
        // Transient by definition: the session is still approved and the stream
        // is expected back, so this is a notice rather than an error.
        setHostNotice(describeHostStatus(event.status));
        if (event.status.state === "ok") setInputError(null);
        return;
      }
      if (event.type === "frame") {
        setFrameData(`data:${event.frame.mimeType};base64,${event.frame.data}`);
        if (event.frame.displays) setDisplays(event.frame.displays);
        // Track what the host is actually sending rather than what we asked for,
        // so the picker self-corrects if a requested monitor was unavailable.
        if (event.frame.displayId) setActiveDisplayId(event.frame.displayId);
        return;
      }
      setSession(event.session);
      if (event.session.status === "declined") {
        setError(`${environmentLabel} declined the screen-sharing request.`);
      } else if (event.session.status === "failed") {
        setError(
          event.session.failureReason ?? `${environmentLabel} could not start screen sharing.`,
        );
      }
    };
    for (const event of unseen.events) applyWatchEvent(event);
  }, [environmentLabel, watch.data]);

  useEffect(() => {
    if (watch.error) setError(watch.error);
  }, [watch.error]);

  /**
   * Sends one input. A copy's text comes back on its receipt, to `onCopied`
   * (null when no receipt will come).
   */
  const dispatchInput = useCallback(
    async (input: RemoteControlInput, onCopied?: (text: string | null) => void) => {
      const currentSession = sessionRef.current;
      if (currentSession?.status !== "approved") {
        onCopied?.(null);
        return;
      }
      const sequence = inputSequenceRef.current++;
      const isCopy = input.type === "copy-selection";
      const acknowledge = (input.type === "pointer" && input.action === "down") || isCopy;
      const receiptKey = `${currentSession.sessionId}:${sequence}`;
      const clickId = acknowledge && !isCopy ? clickFeedback.submit(input, receiptKey) : null;
      if (isCopy) copyReceiptsRef.current.set(receiptKey, onCopied ?? (() => undefined));
      const outcome = await sendInputCommand({
        environmentId,
        input: {
          sessionId: currentSession.sessionId,
          sequence,
          input,
          ...(acknowledge ? { acknowledge: true } : {}),
        },
      });
      if (outcome._tag === "Failure") {
        if (clickId !== null) clickFeedback.settle(clickId, false);
        copyReceiptsRef.current.get(receiptKey)?.(null);
        copyReceiptsRef.current.delete(receiptKey);
        throw new Error(failureMessage(outcome));
      }
      // Recovery is only observable here, so a stale error must not outlive
      // the condition that caused it.
      setInputError((current) => (current === null ? current : null));
    },
    [clickFeedback, environmentId, sendInputCommand],
  );

  const inputScheduler = useMemo(
    () =>
      createRemoteControlInputScheduler({
        send: dispatchInput,
        onError: (cause) => {
          setInputError(
            cause instanceof Error && cause.message.trim()
              ? cause.message
              : "The remote computer could not apply that input.",
          );
        },
        scheduleFrame: (callback) => window.requestAnimationFrame(callback),
        cancelFrame: (handle) => window.cancelAnimationFrame(handle),
      }),
    [dispatchInput],
  );

  const enqueueInput = useCallback(
    (input: RemoteControlInput) => inputScheduler.enqueue(input),
    [inputScheduler],
  );

  // The media elements fill the pane (so the stream scales up to the window,
  // fullscreen included) and object-contain letterboxes INSIDE the element —
  // so pointer math must use the picture's rectangle, not the element's.
  const remoteSurfaceRect = useCallback(() => {
    const canvas = frameCanvasRef.current;
    if (canvas)
      return objectContainContentRect(canvas.getBoundingClientRect(), {
        width: canvas.width,
        height: canvas.height,
      });
    const video = frameVideoRef.current;
    if (video) {
      return objectContainContentRect(video.getBoundingClientRect(), {
        width: video.videoWidth,
        height: video.videoHeight,
      });
    }
    const image = frameImageRef.current;
    if (image) {
      return objectContainContentRect(image.getBoundingClientRect(), {
        width: image.naturalWidth,
        height: image.naturalHeight,
      });
    }
    return null;
  }, []);

  // Tell the host to stop encoding video once this client has given up on it,
  // otherwise it keeps sending chunks nobody can render and the view stays black.
  useEffect(() => {
    if (!videoUnavailable) return;
    videoSinkRef.current?.dispose();
    videoSinkRef.current = null;
    pendingChunksRef.current = [];
    pendingChunkBytesRef.current = 0;
    enqueueInput({ type: "request-image-fallback" });
  }, [enqueueInput, videoUnavailable]);

  const releasePressedInputs = useCallback(() => {
    touchActions.cancel();
    for (const [code, key] of pressedKeysRef.current) {
      enqueueInput({ type: "key", action: "up", code, key, repeat: false });
    }
    pressedKeysRef.current.clear();
    const pressedPointerButton = pressedPointerButtonRef.current;
    if (pressedPointerButton) {
      enqueueInput({
        type: "pointer",
        action: "up",
        ...lastPointerPointRef.current,
        button: pressedPointerButton,
      });
    }
    pressedPointerButtonRef.current = null;
  }, [enqueueInput, touchActions]);

  const releaseInputCapture = useCallback(() => {
    inputCapturedRef.current = false;
    setInputCaptured(false);
    releasePressedInputs();
  }, [releasePressedInputs]);

  const captureInput = useCallback(() => {
    inputCapturedRef.current = true;
    setInputCaptured(true);
    setInputError(null);
  }, []);

  /**
   * Mirror the remote pointer grab into browser pointer lock.
   *
   * Without this the local cursor keeps wandering across the viewer — and off
   * it — while the remote cursor is pinned inside a game, so the two disagree
   * about where the mouse is and the local pointer eventually leaves the
   * window entirely. Pointer lock also unlocks `movementX/Y`, which is the
   * only way to get the relative deltas mouse-look needs.
   *
   * Escape exits pointer lock natively and the browser consumes that key event.
   * `pointerlockchange` is therefore also the only reliable place to forward
   * the same Escape edge to the host. Programmatic exits are marked separately
   * so closing the dialog or leaving control mode never invents a key press.
   */
  useEffect(() => {
    const handlePointerLockChange = () => {
      const wasLocked = pointerLockedRef.current;
      const locked = document.pointerLockElement === surfaceElementRef.current;
      const programmatic = programmaticPointerUnlockRef.current;
      programmaticPointerUnlockRef.current = false;
      pointerLockedRef.current = locked;
      setPointerLocked(locked);
      // A mode edge invalidates any unsent motion sampled in the previous mode.
      inputScheduler.discardPointerMotion();
      if (
        shouldForwardEscapeOnPointerUnlock({
          wasLocked,
          isLocked: locked,
          programmatic,
          inputCaptured: inputCapturedRef.current,
          keyboardGranted:
            sessionRef.current?.status === "approved" &&
            sessionRef.current.grantedCapabilities.includes("keyboard"),
          documentVisible: document.visibilityState === "visible",
          documentFocused: document.hasFocus(),
        })
      ) {
        enqueueInput({ type: "key", action: "down", code: "Escape", key: "Escape", repeat: false });
        enqueueInput({ type: "key", action: "up", code: "Escape", key: "Escape", repeat: false });
      }
    };
    document.addEventListener("pointerlockchange", handlePointerLockChange);
    return () => {
      document.removeEventListener("pointerlockchange", handlePointerLockChange);
      pointerLockedRef.current = false;
      inputScheduler.discardPointerMotion();
    };
  }, [enqueueInput, inputScheduler]);

  useEffect(() => {
    if (!inputCaptured) return;
    const handleWindowBlur = () => releaseInputCapture();
    const handleVisibilityChange = () => {
      if (document.visibilityState !== "visible") releaseInputCapture();
    };
    window.addEventListener("blur", handleWindowBlur);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      window.removeEventListener("blur", handleWindowBlur);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [inputCaptured, releaseInputCapture]);

  useEffect(
    () => () => {
      inputCapturedRef.current = false;
      inputScheduler.clear();
      touchActions.cancel();
      pressedKeysRef.current.clear();
      pressedPointerButtonRef.current = null;
    },
    [inputScheduler, touchActions],
  );

  const close = async () => {
    const current = session;
    requestStartedRef.current = false;
    setSession(null);
    setFrameData(null);
    setError(null);
    setInputError(null);
    setHostNotice(null);
    inputCapturedRef.current = false;
    setInputCaptured(false);
    setPseudoFullScreen(false);
    inputScheduler.clear();
    pressedKeysRef.current.clear();
    onOpenChange(false);
    if (
      current &&
      (current.status === "waiting-for-host-approval" || current.status === "approved")
    ) {
      await cancel({
        environmentId,
        input: { sessionId: current.sessionId },
      });
    }
  };

  const status = session?.status ?? "waiting-for-host-approval";
  const isWaiting = !error && status === "waiting-for-host-approval";
  const isApproved = !error && status === "approved";
  const isTerminal =
    status === "declined" || status === "cancelled" || status === "ended" || status === "failed";
  const canPointer = isApproved && session?.grantedCapabilities.includes("pointer") === true;
  const canKeyboard = isApproved && session?.grantedCapabilities.includes("keyboard") === true;
  const canControl = canPointer || canKeyboard;

  /**
   * Types this device's clipboard on the remote computer, line by line with
   * Enter between, as a touch keyboard's text would arrive. Read inside the
   * tap: Safari offers its clipboard only to a gesture.
   */
  const pasteIntoRemote = useCallback(async () => {
    const read = await readThisDeviceClipboard();
    if (read._tag !== "Text") {
      announceClipboardRead(read);
      return;
    }
    if (zoomViewAdjustingRef.current) return;
    const [text = ""] = splitTextRuns(read.text, REMOTE_CONTROL_PASTE_MAX_CHARS);
    for (const step of remotePasteSteps(text, REMOTE_CONTROL_TEXT_MAX_CHARS)) {
      if (step.kind === "text") {
        enqueueInput({ type: "text", text: step.text });
        continue;
      }
      enqueueInput({ type: "key", action: "down", code: "Enter", key: "Enter", repeat: false });
      enqueueInput({ type: "key", action: "up", code: "Enter", key: "Enter", repeat: false });
    }
    if (text.length < read.text.length) {
      toastManager.add({
        type: "info",
        title: `Pasted the first ${text.length.toLocaleString()} characters`,
        description: "Typing on the remote computer is slow, so long pastes are cut short.",
      });
    }
  }, [enqueueInput]);

  /**
   * Copies what is selected on the remote computer onto this device. The
   * clipboard write starts inside the tap (Safari's rule); the host's answer
   * fills it, or nothing does within the wait.
   */
  const copyFromRemote = () => {
    if (zoomViewAdjustingRef.current) return;
    const text = new Promise<string | null>((resolve) => {
      const timer = window.setTimeout(() => {
        toastManager.add({ type: "error", title: "The remote computer did not answer the copy" });
        resolve(null);
      }, REMOTE_CONTROL_COPY_TIMEOUT_MS);
      const finish = (value: string | null) => {
        window.clearTimeout(timer);
        resolve(value);
      };
      dispatchInput({ type: "copy-selection" }, finish).catch((cause: unknown) => {
        finish(null);
        toastManager.add({
          type: "error",
          title: "Could not copy from the remote computer",
          ...(cause instanceof Error ? { description: cause.message } : {}),
        });
      });
    });
    void copyArrivingText(text).then((outcome) =>
      announceArrivingCopy(outcome, "on the remote computer"),
    );
  };

  // Receipts never come once the session is gone; nobody should wait on them.
  useEffect(() => {
    const receipts = copyReceiptsRef.current;
    return () => {
      for (const settle of receipts.values()) settle(null);
      receipts.clear();
    };
  }, [session?.sessionId]);

  useEffect(() => {
    if (!canPointer) releasePressedInputs();
  }, [canPointer, releasePressedInputs]);
  // The host only hears where the fingers settled: every step of a pinch would
  // cost it a new crop and a key frame nobody gets to read.
  const settledViewRef = useRef(zoomView.view);
  useIsomorphicLayoutEffect(() => {
    if (!zoomView.pinching) settledViewRef.current = zoomView.view;
  });
  const clickFrameSizeRef = useLatestRef(clickFrameSize);
  useEffect(() => {
    const canvas = frameCanvasRef.current;
    if (!open || !pageVisible || !isApproved || !session || !mediaEnabled || !canvas) return;
    const subscriber = createVideoStreamSubscriber({
      canvas,
      regionCanvas: regionCanvasRef.current,
      codecs: mediaCodecs,
      resolveUrl: async () => {
        const result = await mediaTicket({
          environmentId,
          input: { sessionId: session.sessionId },
        });
        if (result._tag === "Failure") throw new Error(failureMessage(result));
        const connection = readPreparedConnection(environmentId);
        if (!connection) throw new Error("The environment is disconnected.");
        return mediaChannelUrl(connection.socketUrl, result.value.ticket);
      },
      viewport: () => {
        const rect = canvas.parentElement?.getBoundingClientRect();
        const width = Math.max(1, rect?.width ?? 640);
        const height = Math.max(1, rect?.height ?? 480);
        const view = settledViewRef.current;
        const picture = clickFrameSizeRef.current;
        const region = picture
          ? remoteViewVisibleRegion({ view, pane: { width, height }, picture })
          : null;
        return {
          width,
          height,
          devicePixelRatio: window.devicePixelRatio || 1,
          zoom: view.zoom,
          ...(region ? { region } : {}),
        };
      },
      onFrame: (_frame, config) => {
        setHasRenderedFrame(true);
        setClickFrameSize((current) =>
          current?.width === config.sourceWidth && current.height === config.sourceHeight
            ? current
            : { width: config.sourceWidth, height: config.sourceHeight },
        );
      },
      onBroadcast: (key, body) => {
        if (key !== REMOTE_CONTROL_MEDIA_DISPLAYS_KEY || !isMediaDisplays(body)) return;
        setDisplays(body.displays);
        if (body.activeDisplayId) setActiveDisplayId(body.activeDisplayId);
      },
      onFatal: () => setMediaDisabled(true),
    });
    mediaSubscriberRef.current = subscriber;
    const resize = new ResizeObserver(() => subscriber.updateViewport());
    resize.observe(canvas.parentElement ?? canvas);
    return () => {
      resize.disconnect();
      subscriber.stop();
      mediaSubscriberRef.current = null;
    };
  }, [
    environmentId,
    isApproved,
    mediaCodecs,
    mediaEnabled,
    mediaTicket,
    open,
    pageVisible,
    session?.sessionId,
  ]);
  useEffect(() => {
    if (!zoomView.pinching) mediaSubscriberRef.current?.updateViewport();
  }, [zoomView.pinching, zoomView.view]);

  const surface = resolveRemoteControlSurface({
    isApproved,
    videoMimeType,
    videoUnavailable,
    frameData,
    hasRenderedFrame,
  });

  // The exit control lives on the remote surface. If that surface disappears
  // while Safari is using our CSS fullscreen fallback, restore the normal
  // dialog chrome so the terminal/error state always retains a Close button.
  useEffect(() => {
    if (pseudoFullScreen && !surface.showSurface) setPseudoFullScreen(false);
  }, [pseudoFullScreen, surface.showSurface]);

  /**
   * Ask the browser to actually lock the mouse to the surface. Chromium only
   * grants pointer lock with transient user activation, so a request fired
   * from an effect (the host reporting "locked" mid-session) can be refused
   * even with the permission granted. This is therefore called from BOTH
   * places: the state effect below (works when the state change follows a
   * recent click) and directly inside pointer-down handlers, where activation
   * is guaranteed — the first click on the surface after a game grabs the
   * remote cursor is what reliably engages the local lock.
   */
  const engagePointerLock = useCallback(() => {
    const surface = surfaceElementRef.current;
    if (!surface || document.pointerLockElement === surface) return;
    requestPointerLockIfSupported(surface);
  }, []);

  useEffect(() => {
    const surface = surfaceElementRef.current;
    if (!surface) return;
    if (remoteLocked && inputCaptured && canPointer) {
      engagePointerLock();
      return;
    }
    if (document.pointerLockElement === surface) {
      programmaticPointerUnlockRef.current = true;
      document.exitPointerLock();
    }
  }, [canPointer, engagePointerLock, inputCaptured, remoteLocked]);

  useEffect(() => {
    if (!canControl && inputCaptured) releaseInputCapture();
  }, [canControl, inputCaptured, releaseInputCapture]);

  /**
   * Says so when the first frame is taking unusually long.
   *
   * The 5s video watchdog hands the session to JPEG silently, which fixes most
   * stalls without the user ever knowing. This covers the case that outlives
   * even that: approved, connected, and still nothing painted. It stays a
   * notice rather than an error — the session is not dead and frames may yet
   * arrive — so it only adds a line under the spinner.
   */
  useEffect(() => {
    if (!isApproved || hasRenderedFrame) {
      setFirstFrameSlow(false);
      return;
    }
    const timer = window.setTimeout(() => setFirstFrameSlow(true), FIRST_FRAME_SLOW_MS);
    return () => window.clearTimeout(timer);
  }, [hasRenderedFrame, isApproved]);

  /**
   * Full screen is driven by the browser, not by us: the user can leave with
   * Escape or the system chrome without touching our button, so the flag is
   * only ever a mirror of the fullscreen element. WebKit engines that predate
   * the unprefixed API fire the prefixed event and expose the prefixed
   * element, so both spellings are mirrored.
   */
  useEffect(() => {
    const sync = () => {
      const fullscreenElement =
        document.fullscreenElement ??
        (document as { webkitFullscreenElement?: Element | null }).webkitFullscreenElement ??
        null;
      setIsFullScreen(
        fullscreenElement !== null && fullscreenElement === surfaceElementRef.current,
      );
    };
    document.addEventListener("fullscreenchange", sync);
    document.addEventListener("webkitfullscreenchange", sync);
    return () => {
      document.removeEventListener("fullscreenchange", sync);
      document.removeEventListener("webkitfullscreenchange", sync);
    };
  }, []);

  const toggleFullScreen = useCallback(() => {
    // The CSS fallback owns the toggle once it is on: there is no browser
    // fullscreen state to exit, so asking the document would leave it stuck.
    if (pseudoFullScreen) {
      setPseudoFullScreen(false);
      return;
    }
    const doc = document as Document & {
      webkitFullscreenElement?: Element | null;
      webkitExitFullscreen?: () => void;
    };
    if (doc.fullscreenElement || doc.webkitFullscreenElement) {
      if (doc.exitFullscreen) {
        void Promise.resolve(doc.exitFullscreen()).catch(() => undefined);
      } else {
        doc.webkitExitFullscreen?.();
      }
      return;
    }
    const surface = surfaceElementRef.current as
      | (HTMLDivElement & { webkitRequestFullscreen?: () => void })
      | null;
    if (!surface) return;
    // Fallback ladder: standard element fullscreen → prefixed WebKit element
    // fullscreen → our CSS app overlay. iPhone Safari's video-only fullscreen
    // is intentionally skipped because it replaces the interactive viewer with
    // Safari's media player and drops the remote-control affordances.
    const reportUnavailable = () => {
      // iPhone Safari only offers native fullscreen for <video>, which ejects
      // the stream into Safari's player UI and loses our remote-control chrome.
      // The useful fullscreen on mobile is therefore the app-level overlay:
      // keep the live surface interactive and consume the entire dynamic
      // webpage viewport underneath Safari's unavoidable browser chrome.
      setPseudoFullScreen(true);
    };
    if (surface.requestFullscreen) {
      void Promise.resolve(surface.requestFullscreen({ navigationUI: "hide" })).catch(
        reportUnavailable,
      );
      return;
    }
    if (surface.webkitRequestFullscreen) {
      try {
        surface.webkitRequestFullscreen();
        return;
      } catch {
        // Fall through to the app-level overlay.
      }
    }
    reportUnavailable();
  }, [pseudoFullScreen]);

  // Leaving the dialog while still full screen would strand the browser there.
  useEffect(() => {
    if (open) return;
    if (document.fullscreenElement === surfaceElementRef.current && document.fullscreenElement) {
      void Promise.resolve(document.exitFullscreen()).catch(() => undefined);
    }
  }, [open]);

  const pointerSample = (event: ReactPointerEvent<HTMLDivElement>) => ({
    button: event.button,
    clientX: event.clientX,
    clientY: event.clientY,
    movementX: event.movementX,
    movementY: event.movementY,
    currentTarget: event.currentTarget,
    preventDefault: () => {},
  });

  const sendPointer = (
    event: Pick<
      ReactPointerEvent<HTMLDivElement>,
      | "button"
      | "clientX"
      | "clientY"
      | "movementX"
      | "movementY"
      | "currentTarget"
      | "preventDefault"
    >,
    action: "move" | "down" | "up",
    button = remotePointerButton(event.button),
  ) => {
    if (
      !shouldForwardRemoteSurfaceInput({
        viewAdjusting: zoomViewAdjustingRef.current,
        capabilityGranted: canPointer,
        inputCaptured: inputCapturedRef.current,
        kind: `pointer-${action}`,
        hasActivePointerPress: pressedPointerButtonRef.current !== null,
      })
    ) {
      return;
    }
    event.preventDefault();

    // Locked: the remote app is in mouse-look, so it reads deltas and the
    // cursor position is meaningless to it. The scheduler samples these at
    // display-frame cadence and keeps only one replaceable successor; there is
    // deliberately no residual motion to replay later.
    //
    // The HOST's lock state decides the mode, not just the local browser
    // lock: the moment a remote game captures the cursor, absolute warps
    // would spin its aim, and movementX/Y are available on ordinary moves
    // too. Local pointer lock (which can lag behind by one click) only adds
    // cursor confinement on top.
    if (pointerLockedRef.current || remoteLockedRef.current) {
      const point = lastPointerPointRef.current ?? { x: 0.5, y: 0.5 };
      if (action === "move") {
        const dx = clampPointerDelta(event.movementX);
        const dy = clampPointerDelta(event.movementY);
        if (dx !== 0 || dy !== 0) {
          enqueueInput({ type: "pointer", action, ...point, button, dx, dy });
        }
        return;
      }
      // A click must not carry motion, or pressing fire would nudge the aim.
      enqueueInput({ type: "pointer", action, ...point, button, dx: 0, dy: 0 });
      return;
    }

    const point = normalizedRemotePoint({
      clientX: event.clientX,
      clientY: event.clientY,
      rect: remoteSurfaceRect() ?? event.currentTarget.getBoundingClientRect(),
    });
    lastPointerPointRef.current = point;
    enqueueInput({
      type: "pointer",
      action,
      ...point,
      button,
    });
  };

  const sendWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    if (
      !shouldForwardRemoteSurfaceInput({
        viewAdjusting: zoomViewAdjustingRef.current,
        capabilityGranted: canPointer,
        inputCaptured: inputCapturedRef.current,
        kind: "wheel",
      })
    ) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const point = normalizedRemotePoint({
      clientX: event.clientX,
      clientY: event.clientY,
      rect: remoteSurfaceRect() ?? event.currentTarget.getBoundingClientRect(),
    });
    enqueueInput({
      type: "wheel",
      ...point,
      deltaX: Math.max(-2_000, Math.min(2_000, event.deltaX)),
      deltaY: Math.max(-2_000, Math.min(2_000, event.deltaY)),
    });
  };

  useIsomorphicLayoutEffect(() => {
    touchCallbacksRef.current = {
      menu: setTouchMenu,
      pointer: (action, point, button) => {
        if (action === "up") {
          if (pressedPointerButtonRef.current === button) {
            enqueueInput({ type: "pointer", action: "up", ...lastPointerPointRef.current, button });
            pressedPointerButtonRef.current = null;
          }
          return;
        }
        const target = surfaceElementRef.current;
        if (!target) return;
        if (action === "down") {
          if (!canPointer || !inputCapturedRef.current || zoomViewAdjustingRef.current) return;
          pressedPointerButtonRef.current = button;
        }
        sendPointer(
          {
            button: button === "right" ? 2 : 0,
            clientX: point.x,
            clientY: point.y,
            movementX: 0,
            movementY: 0,
            currentTarget: target,
            preventDefault: () => {},
          },
          action,
          button,
        );
      },
      scroll: (anchor, delta) => {
        if (
          !shouldForwardRemoteSurfaceInput({
            viewAdjusting: zoomViewAdjustingRef.current,
            capabilityGranted: canPointer,
            inputCaptured: inputCapturedRef.current,
            kind: "wheel",
          })
        )
          return;
        const rect = remoteSurfaceRect();
        if (!rect) return;
        const point = normalizedRemotePoint({ clientX: anchor.x, clientY: anchor.y, rect });
        enqueueInput({
          type: "wheel",
          ...point,
          deltaX: Math.max(-2000, Math.min(2000, delta.x)),
          deltaY: Math.max(-2000, Math.min(2000, delta.y)),
        });
      },
    };
  });

  /**
   * FPS controller wiring.
   *
   * Every one of these mirrors what the locked-pointer path in `sendPointer`
   * already does, so the host cannot tell a thumb from a mouse: motion carries
   * `dx`/`dy` and no position, and a button edge carries no motion at all —
   * otherwise pressing fire would nudge the aim.
   */
  const fpsActive = shouldShowFpsController({
    armed: fpsArmed,
    canControl,
    canPointer,
    canKeyboard,
    remoteLocked,
    pointerLocked,
  });

  /**
   * The controller takes the whole screen.
   *
   * A game pad drawn over a letterboxed picture inside a dialog inside browser
   * chrome leaves the actual game a few hundred pixels tall, with the thumbs
   * resting on window furniture. Entering full screen is the only way the pad
   * has room to be a controller.
   *
   * It only undoes what it did: someone who was already full screen before
   * arming FPS keeps it afterwards.
   */
  /**
   * Arming is enough. The controller only becomes "active" once the remote game
   * captures the mouse, but the whole point of going full screen is to give the
   * game room BEFORE that happens - waiting for capture means the player sets
   * up inside a letterboxed dialog and the screen only expands once they are
   * already playing.
   */
  const fpsWantsFullScreen = fpsArmed && canControl && canPointer && canKeyboard;
  const fpsClaimedFullScreenRef = useRef(false);
  const fpsWasActiveRef = useRef(false);
  const fullScreenStateRef = useLatestRef({ real: isFullScreen, pseudo: pseudoFullScreen });
  useEffect(() => {
    // Only on the transition. Reacting to the full-screen state as well would
    // turn a deliberate Esc into a fight: the viewer leaves, this puts them
    // straight back, and the browser starts refusing the request for want of a
    // gesture.
    if (fpsWantsFullScreen === fpsWasActiveRef.current) return;
    fpsWasActiveRef.current = fpsWantsFullScreen;
    const { real, pseudo } = fullScreenStateRef.current;
    if (fpsWantsFullScreen) {
      if (real || pseudo) return;
      fpsClaimedFullScreenRef.current = true;
      toggleFullScreen();
      return;
    }
    if (!fpsClaimedFullScreenRef.current) return;
    fpsClaimedFullScreenRef.current = false;
    if (real || pseudo) toggleFullScreen();
  }, [fpsWantsFullScreen, toggleFullScreen]);

  // A pinch stops forwarding, which would otherwise strand a key or mouse
  // button that was down at that instant - the remote machine would sit on a
  // stuck W or a held left-click for as long as the viewer spent zooming.
  // The pointer handler releases the press that started it synchronously;
  // this catches anything else that was held.
  useEffect(() => {
    if (zoomAdjusting) releasePressedInputs();
  }, [zoomAdjusting, releasePressedInputs]);

  // The controller takes the whole surface and swallows every touch, so no
  // pinch can happen under it; a picture left magnified from before would sit
  // behind the pad with no way to move it. Start the game at fit.
  const resetZoomView = zoomView.reset;
  useEffect(() => {
    if (fpsActive) resetZoomView();
  }, [fpsActive, resetZoomView]);

  const sendFpsKey = useCallback(
    (code: string, key: string, action: "down" | "up") => {
      // Same gate as the physical keyboard path. The pad can be on screen with
      // capture lost — the host's lock state raises it, not this window's
      // focus — and without this it would keep feeding a surface the rest of
      // the component considers unfocused.
      if (
        !shouldForwardRemoteSurfaceInput({
          viewAdjusting: zoomViewAdjustingRef.current,
          capabilityGranted: canKeyboard,
          inputCaptured: inputCapturedRef.current,
          kind: "key",
        })
      ) {
        // A release still has to land, or the key stays down on the host
        // forever. Only new presses are suppressed.
        if (action === "down" || !pressedKeysRef.current.has(code)) return;
      }
      // Same one-edge-per-key bookkeeping the physical keyboard path uses, so
      // a thumb held on Sprint cannot stack duplicate downs, and a release
      // with nothing held is dropped rather than inventing an up edge.
      if (action === "down") {
        if (pressedKeysRef.current.has(code)) return;
        pressedKeysRef.current.set(code, key);
      } else if (!pressedKeysRef.current.delete(code)) {
        return;
      }
      enqueueInput({ type: "key", action, code, key, repeat: false });
    },
    [canKeyboard, enqueueInput],
  );

  const sendFpsMovementKey = useCallback(
    (code: FpsMovementCode, action: "down" | "up") => {
      sendFpsKey(code, code.slice(3).toLowerCase(), action);
    },
    [sendFpsKey],
  );

  const sendFpsLook = useCallback(
    (dx: number, dy: number) => {
      if (
        !shouldForwardRemoteSurfaceInput({
          viewAdjusting: zoomViewAdjustingRef.current,
          capabilityGranted: canPointer,
          inputCaptured: inputCapturedRef.current,
          kind: "pointer-move",
        })
      ) {
        return;
      }
      // Carry a position that actually moves, not just the deltas. The macOS
      // host has no relative path at all - it derives the cursor from x/y - so
      // a frozen point warped it to the same place on every sample and the aim
      // never moved. The deltas still ride along for a Windows game in
      // mouse-look, where the host takes its relative branch and ignores the
      // position entirely.
      const rect = remoteSurfaceRect();
      const point = advanceFpsLookPointer({
        point: lastPointerPointRef.current ?? { x: 0.5, y: 0.5 },
        dx,
        dy,
        surface: rect ? { width: rect.width, height: rect.height } : null,
      });
      lastPointerPointRef.current = point;
      enqueueInput({ type: "pointer", action: "move", ...point, button: "left", dx, dy });
    },
    [canPointer, enqueueInput, remoteSurfaceRect],
  );

  const sendFpsPointerButton = useCallback(
    (button: "left" | "right", action: "down" | "up") => {
      if (
        !shouldForwardRemoteSurfaceInput({
          viewAdjusting: zoomViewAdjustingRef.current,
          capabilityGranted: canPointer,
          inputCaptured: inputCapturedRef.current,
          kind: action === "down" ? "pointer-down" : "pointer-up",
          hasActivePointerPress: true,
        })
      ) {
        return;
      }
      const point = lastPointerPointRef.current ?? { x: 0.5, y: 0.5 };
      enqueueInput({ type: "pointer", action, ...point, button, dx: 0, dy: 0 });
    },
    [canPointer, enqueueInput],
  );

  const sendKey = useCallback(
    (event: KeyboardEvent, action: "down" | "up") => {
      if (
        !event.code ||
        !shouldForwardRemoteSurfaceInput({
          viewAdjusting: zoomViewAdjustingRef.current,
          capabilityGranted: canKeyboard,
          inputCaptured: inputCapturedRef.current,
          kind: "key",
        })
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      const code = normalizeRemoteControlKeyCode(event.code, platform);
      const pressedKey = pressedKeysRef.current.get(code);
      // One down edge holds the remote key until its up edge. Forwarding every
      // browser auto-repeat adds no state and creates a latency queue.
      if (action === "down") {
        if (event.repeat || pressedKey !== undefined) return;
        pressedKeysRef.current.set(code, event.key);
      } else {
        if (pressedKey === undefined) return;
        pressedKeysRef.current.delete(code);
      }
      enqueueInput({
        type: "key",
        action,
        code,
        key: (pressedKey ?? event.key).slice(0, 64),
        repeat: false,
      });
    },
    [canKeyboard, enqueueInput, platform],
  );

  useEffect(() => {
    if (!inputCaptured || !canKeyboard) return;
    const handleKeyDown = (event: KeyboardEvent) => sendKey(event, "down");
    const handleKeyUp = (event: KeyboardEvent) => sendKey(event, "up");
    window.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("keyup", handleKeyUp, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("keyup", handleKeyUp, true);
    };
  }, [canKeyboard, inputCaptured, sendKey]);

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => !nextOpen && void close()}>
      <DialogPopup
        // Full-bleed on phones — the remote desktop needs every pixel — and a
        // large centered panel on anything bigger.
        //
        // `max-sm:fixed max-sm:inset-0` is load-bearing, not decoration. The
        // dialog viewport is a `p-4` grid, and opting out of the mobile sheet
        // (`bottomStickOnMobile={false}`) is also what opts out of the
        // `max-sm:p-0` that would have removed it. A `100vw` popup inside 16px
        // of padding starts 16px in and runs 16px past the right edge, which
        // clipped the Close button off-screen. Going fixed positions against
        // the viewport instead, the same escape ProviderModelPicker uses.
        // Full-bleed at every size. Controlling a machine is the whole task
        // while it is on screen, not something to do through a window: the
        // floating panel spent its edges on nothing and shrank the remote
        // desktop to fit inside them.
        //
        // It also removes a class of bug rather than patching one. As an inset
        // rounded panel, this clipped any `fixed inset-0` descendant to its own
        // rounded box — a fixed element is still clipped by an ancestor that
        // establishes a containing block — so full screen on a phone in
        // landscape, which is wider than the `sm` breakpoint, rendered as a
        // masked rectangle floating mid-screen (reported 2026-09-01).
        className={`fixed inset-0 max-h-none w-screen max-w-none rounded-none ${
          pseudoFullScreen ? "h-[100dvh] p-0" : "h-[100svh]"
        }`}
        showCloseButton={false}
        bottomStickOnMobile={false}
      >
        <DialogHeader
          className={
            pseudoFullScreen
              ? "hidden"
              : cn(
                  "flex-row items-center justify-between gap-2 p-0 pb-3 max-sm:pb-3 sm:gap-4",
                  "pt-[max(0.75rem,env(safe-area-inset-top))] sm:pt-[max(1.5rem,env(safe-area-inset-top))]",
                  "pl-[max(0.75rem,env(safe-area-inset-left))] sm:pl-[max(1.5rem,env(safe-area-inset-left))]",
                  "pr-[max(0.75rem,env(safe-area-inset-right))] sm:pr-[max(1.5rem,env(safe-area-inset-right))]",
                  isElectron &&
                    "drag-region wco:pl-[max(1.5rem,calc(env(titlebar-area-x,0px)+1rem))] wco:pr-[max(1.5rem,calc(100vw-env(titlebar-area-width,100vw)-env(titlebar-area-x,0px)+1rem))]",
                )
          }
          style={
            !pseudoFullScreen && needsMacosTrafficLightsInset
              ? { paddingLeft: MACOS_TRAFFIC_LIGHTS_LEFT_INSET, paddingTop: "0.875rem" }
              : undefined
          }
        >
          <div className="min-w-0 space-y-1">
            <DialogTitle className="flex items-center gap-2">
              <MonitorIcon className="size-5 shrink-0" />
              <span className="truncate">{environmentLabel}</span>
            </DialogTitle>
            <DialogDescription className="sr-only sm:not-sr-only">
              {isWaiting
                ? "Waiting for approval on the remote computer…"
                : isApproved
                  ? canControl
                    ? "Interactive control over your trusted Solla Code connection"
                    : "Live view over your trusted Solla Code connection"
                  : "Remote viewing session"}
            </DialogDescription>
          </div>
          <div className="flex shrink-0 items-center gap-2 [-webkit-app-region:no-drag]">
            {isApproved && displays.length > 1 ? (
              <label className="flex items-center gap-1.5 text-xs text-muted-foreground [-webkit-app-region:no-drag]">
                <span className="sr-only">Monitor</span>
                <select
                  className="h-8 max-w-28 rounded-md border border-input bg-background px-2 text-xs text-foreground [-webkit-app-region:no-drag] sm:max-w-none"
                  value={activeDisplayId ?? ""}
                  aria-label="Monitor to view"
                  onChange={(event) => {
                    const displayId = event.target.value;
                    if (!displayId || displayId === activeDisplayId) return;
                    // Optimistic so the picker feels immediate; the next frame's
                    // displayId reconciles it against what the host really sent.
                    setActiveDisplayId(displayId);
                    enqueueInput({ type: "select-display", displayId });
                  }}
                >
                  {displays.map((display) => (
                    <option key={display.id} value={display.id}>
                      {display.label}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            <Button
              size="sm"
              variant="outline"
              className="[-webkit-app-region:no-drag]"
              onClick={() => void close()}
            >
              {isApproved ? (
                <span>
                  Stop<span className="max-sm:hidden"> and close</span>
                </span>
              ) : (
                "Close"
              )}
            </Button>
          </div>
        </DialogHeader>
        {/* Deliberately not `DialogPanel`: that wraps a ScrollArea sized to
            the full popup height, which is why this needed a hardcoded
            `calc(100% - 7rem)` header allowance in the first place. A plain
            flex child measures itself against whatever the header and footer
            actually take, at any width. */}
        <div
          data-slot="dialog-panel"
          className={
            pseudoFullScreen
              ? "flex min-h-0 flex-1 items-center justify-center overflow-hidden p-0"
              : "flex min-h-0 flex-1 items-center justify-center overflow-y-auto p-2 sm:p-3"
          }
        >
          {error ? (
            <div className="max-w-lg space-y-3 rounded-xl border border-destructive/30 bg-destructive/5 p-5 text-center">
              <p className="font-medium text-destructive">{error}</p>
              <p className="text-sm text-muted-foreground">
                The remote computer must be online with the latest Solla Code open. On macOS, the
                host may also need to enable System Settings → Privacy &amp; Security → Screen
                Recording.
              </p>
            </div>
          ) : isWaiting ? (
            <div className="max-w-md space-y-4 text-center">
              <Spinner className="mx-auto size-8" />
              <div>
                <p className="font-medium">Approve on {environmentLabel}</p>
                <p className="mt-1 text-sm text-muted-foreground">
                  Solla Code will show a clear consent prompt on that computer. Nothing is shared
                  until someone approves it there.
                </p>
              </div>
            </div>
          ) : surface.showSurface ? (
            <div
              ref={surfaceElementRef}
              role="application"
              aria-label={`Remote desktop control for ${environmentLabel}`}
              data-remote-input-capture={inputCaptured ? "active" : "inactive"}
              data-remote-pointer-lock={pointerLocked ? "locked" : "unlocked"}
              data-remote-video-fallback={videoUnavailable ?? undefined}
              style={{
                WebkitTouchCallout: "none",
                cursor: remoteSurfaceCursorStyle({
                  shape: remoteCursorShape,
                  inputCaptured,
                  pointerGranted: canPointer,
                }),
              }}
              // A column: the picture, then the control row in its own strip.
              // The row used to float over the picture, which put it straight
              // across the remote taskbar - exactly what a phone on its side
              // is reaching for. Now the picture is never under a button.
              className={`relative flex size-full flex-col touch-none select-none overflow-hidden rounded-none bg-black outline-hidden overscroll-none ${
                inputCaptured
                  ? "ring-2 ring-primary ring-offset-2 ring-offset-background"
                  : "focus-visible:ring-2 focus-visible:ring-ring"
              }`}
              tabIndex={canControl ? 0 : -1}
              onFocus={() => {
                if (canControl) captureInput();
              }}
              onBlur={(event) => {
                // Focus moving to a child (the virtual-keyboard input) is not
                // leaving the surface; releasing capture would close the
                // keyboard the moment it opens.
                if (event.currentTarget.contains(event.relatedTarget)) return;
                releaseInputCapture();
              }}
              onContextMenu={(event) => {
                event.preventDefault();
                event.stopPropagation();
              }}
              onDragStart={(event) => event.preventDefault()}
              onDrop={(event) => event.preventDefault()}
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
              }}
              onAuxClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
              }}
              onPointerDown={(event) => {
                if (!canControl) return;
                if (zoomView.onPointerDown(event)) {
                  clickFeedback.cancelPress();
                  // Cancel the pending first-finger press before starting the pinch.
                  zoomViewAdjustingRef.current = true;
                  releasePressedInputs();
                  event.currentTarget.setPointerCapture(event.pointerId);
                  return;
                }
                captureInput();
                event.currentTarget.focus({ preventScroll: true });
                if (!canPointer) return;
                // Inside a genuine gesture — the one place pointer lock is
                // always grantable. This is what actually engages the local
                // lock when the host reported "locked" while no click was
                // recent enough for the effect-driven request to succeed.
                if (remoteLockedRef.current && !pointerLockedRef.current) {
                  engagePointerLock();
                }
                event.currentTarget.setPointerCapture(event.pointerId);
                const button = remotePointerButton(event.button);
                event.preventDefault();
                const sample = pointerSample(event);
                const rect = remoteSurfaceRect();
                if (rect && event.pointerType === "touch") {
                  clickFeedback.press(
                    normalizedRemotePoint({ clientX: event.clientX, clientY: event.clientY, rect }),
                    { x: event.clientX, y: event.clientY },
                    { delayMs: TOUCH_PRESS_MARKER_DELAY_MS },
                  );
                }
                const press = () => {
                  pressedPointerButtonRef.current = button;
                  sendPointer(sample, "down", button);
                };
                if (event.pointerType === "touch") {
                  touchActions.start(
                    { x: event.clientX, y: event.clientY },
                    {
                      x: Math.max(102, Math.min(window.innerWidth - 102, event.clientX)),
                      y: Math.max(102, Math.min(window.innerHeight - 145, event.clientY)),
                    },
                  );
                } else press();
              }}
              onPointerMove={(event) => {
                clickFeedback.movePress({ x: event.clientX, y: event.clientY }, 10);
                if (zoomView.onPointerMove(event)) return;
                if (
                  event.pointerType === "touch" &&
                  touchActions.move({ x: event.clientX, y: event.clientY })
                ) {
                  event.preventDefault();
                  return;
                }
                sendPointer(event, "move", pressedPointerButtonRef.current ?? "left");
              }}
              onPointerUp={(event) => {
                clickFeedback.cancelPress();
                if (zoomView.onPointerUp(event)) {
                  zoomViewAdjustingRef.current = zoomView.pinchingRef.current;
                  if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                    event.currentTarget.releasePointerCapture(event.pointerId);
                  }
                  return;
                }
                if (event.pointerType === "touch" && touchActions.end()) {
                  event.preventDefault();
                  if (event.currentTarget.hasPointerCapture(event.pointerId))
                    event.currentTarget.releasePointerCapture(event.pointerId);
                  return;
                }
                sendPointer(
                  event,
                  "up",
                  pressedPointerButtonRef.current ?? remotePointerButton(event.button),
                );
                pressedPointerButtonRef.current = null;
                if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                  event.currentTarget.releasePointerCapture(event.pointerId);
                }
              }}
              onLostPointerCapture={() => {
                clickFeedback.cancelPress();
                touchActions.cancel();
              }}
              onPointerCancel={(event) => {
                clickFeedback.cancelPress();
                touchActions.cancel();
                if (zoomView.onPointerUp(event)) {
                  zoomViewAdjustingRef.current = zoomView.pinchingRef.current;
                  return;
                }
                if (pressedPointerButtonRef.current !== null)
                  sendPointer(event, "up", pressedPointerButtonRef.current);
                pressedPointerButtonRef.current = null;
              }}
              onWheel={sendWheel}
            >
              <TouchActionRadialMenu state={touchMenu} />
              <div
                ref={zoomView.paneRef}
                className="relative flex min-h-0 w-full flex-1 items-center justify-center overflow-hidden"
              >
                {mediaEnabled ? (
                  <canvas
                    ref={frameCanvasRef}
                    aria-label={`Live desktop view from ${environmentLabel}`}
                    style={zoomView.style}
                    className="pointer-events-none absolute inset-0 size-full touch-none select-none object-contain"
                  />
                ) : surface.media === "video" ? (
                  <video
                    ref={frameVideoRef}
                    aria-label={`Live desktop view from ${environmentLabel}`}
                    autoPlay
                    muted
                    playsInline
                    // `loadeddata` is the first moment a frame is actually
                    // decoded, which is also what the 5s watchdog is waiting to
                    // hear about — marking it here spares the fallback.
                    onLoadedData={(event) => {
                      updateClickFrameSize(
                        event.currentTarget.videoWidth,
                        event.currentTarget.videoHeight,
                      );
                      setHasRenderedFrame(true);
                    }}
                    onResize={(event) =>
                      updateClickFrameSize(
                        event.currentTarget.videoWidth,
                        event.currentTarget.videoHeight,
                      )
                    }
                    onPlaying={() => setHasRenderedFrame(true)}
                    // Transform rather than layout: pointer math reads the
                    // element's bounding rect, which already reflects it, so
                    // clicks keep landing where the user aimed while zoomed.
                    style={zoomView.style}
                    className="pointer-events-none absolute inset-0 size-full touch-none select-none object-contain"
                  />
                ) : surface.media === "image" ? (
                  <img
                    ref={frameImageRef}
                    src={frameData ?? undefined}
                    alt={`Live desktop view from ${environmentLabel}`}
                    draggable={false}
                    // Receiving bytes is not the same as painting them. Keep the
                    // loading overlay up until the browser has decoded the first
                    // JPEG, otherwise a slow image decode still exposes black.
                    onLoad={(event) => {
                      updateClickFrameSize(
                        event.currentTarget.naturalWidth,
                        event.currentTarget.naturalHeight,
                      );
                      setHasRenderedFrame(true);
                    }}
                    // Transform rather than layout: pointer math reads the
                    // element's bounding rect, which already reflects it, so
                    // clicks keep landing where the user aimed while zoomed.
                    style={zoomView.style}
                    className="pointer-events-none absolute inset-0 size-full touch-none select-none object-contain"
                  />
                ) : null}
                {mediaEnabled ? (
                  <RemoteViewRegionLayer
                    canvasRef={regionCanvasRef}
                    frame={clickFrameSize}
                    style={zoomView.style}
                  />
                ) : null}
                {clickFrameSize ? (
                  <RemoteClickMarkers
                    markers={clickMarkers}
                    frame={clickFrameSize}
                    style={zoomView.style}
                  />
                ) : null}
                {surface.showLoadingOverlay ? (
                  <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-3 bg-black/80 text-center">
                    <Spinner className="size-8 text-white" />
                    <p className="text-sm text-white/80">Starting the live desktop stream…</p>
                    {firstFrameSlow ? (
                      <p className="max-w-sm text-xs text-white/60">
                        This is taking longer than usual. If {environmentLabel} is a Mac, it may
                        need System Settings → Privacy &amp; Security → Screen Recording enabled for
                        Solla Code.
                      </p>
                    ) : null}
                  </div>
                ) : null}
                {touchClient && canKeyboard ? (
                  <input
                    ref={virtualKeyboardInputRef}
                    // Always mounted, never visible: it exists to summon the
                    // on-screen keyboard and receive its text. It must already
                    // be in the DOM when the Keyboard button is tapped — mobile
                    // browsers only raise the keyboard for a focus() issued
                    // synchronously inside the tap gesture, so mounting it on
                    // demand (focus deferred a frame) read as a dead click.
                    // Characters are forwarded as native text injection
                    // (layout-independent); Enter and Backspace arrive as key
                    // edits of the field and are mapped back to key taps. Keys
                    // that carry a real `code` are handled by the window-level
                    // capture listener before they reach here.
                    // 16px is not cosmetic on a 1px invisible input: iOS Safari
                    // zooms the whole page whenever it focuses a field whose
                    // computed font-size is under 16px, so raising the keyboard
                    // magnified the UI and left the user pinching back out every
                    // single time.
                    className="absolute bottom-0 left-0 size-px text-[16px] opacity-0"
                    aria-label="Remote keyboard input"
                    tabIndex={-1}
                    autoCapitalize="none"
                    autoCorrect="off"
                    autoComplete="off"
                    spellCheck={false}
                    onFocus={() => setVirtualKeyboardOpen(true)}
                    onBlur={() => setVirtualKeyboardOpen(false)}
                    onBeforeInput={(event) => {
                      // The gate lives on the surface's own handlers, and this
                      // input is not one of them - without this, typing while the
                      // view is being adjusted still reaches the host and makes a
                      // liar of the "nothing is sent" notice on screen.
                      if (zoomViewAdjustingRef.current) {
                        event.preventDefault();
                        return;
                      }
                      const native = event.nativeEvent as InputEvent;
                      if (
                        native.inputType === "insertText" ||
                        native.inputType === "insertFromPaste" ||
                        native.inputType === "insertCompositionText"
                      ) {
                        event.preventDefault();
                        const text = native.data;
                        if (text) enqueueInput({ type: "text", text: text.slice(0, 256) });
                        return;
                      }
                      if (native.inputType === "insertLineBreak") {
                        event.preventDefault();
                        enqueueInput({
                          type: "key",
                          action: "down",
                          code: "Enter",
                          key: "Enter",
                          repeat: false,
                        });
                        enqueueInput({
                          type: "key",
                          action: "up",
                          code: "Enter",
                          key: "Enter",
                          repeat: false,
                        });
                        return;
                      }
                      if (native.inputType === "deleteContentBackward") {
                        event.preventDefault();
                        enqueueInput({
                          type: "key",
                          action: "down",
                          code: "Backspace",
                          key: "Backspace",
                          repeat: false,
                        });
                        enqueueInput({
                          type: "key",
                          action: "up",
                          code: "Backspace",
                          key: "Backspace",
                          repeat: false,
                        });
                      }
                    }}
                  />
                ) : null}
                {/* One row, not two absolutely-positioned corners: the pill and
                  the buttons used to be independent and could run into each
                  other, and the clearance needed differed per breakpoint
                  because the buttons reveal their labels at `sm`. Here the
                  pill simply truncates against whatever the buttons take. */}
              </div>
              <div
                // Hidden under the FPS controller, which takes the whole
                // surface and carries its own Exit; the picture grows into
                // the strip.
                className={`flex shrink-0 items-center justify-between gap-2 px-3 pt-2 ${
                  fpsActive ? "hidden" : ""
                }`}
                // The surface reaches the bottom edge, so the strip has to
                // clear the home indicator and browser chrome itself.
                style={{ paddingBottom: "calc(0.5rem + env(safe-area-inset-bottom, 0px))" }}
              >
                <div className="flex min-w-0 items-center gap-1.5 rounded-full bg-black/70 px-2.5 py-1 text-xs text-white">
                  <span
                    className={`size-1.5 shrink-0 rounded-full ${
                      inputCaptured ? "bg-primary" : "bg-emerald-400"
                    }`}
                  />
                  <span className="truncate">
                    {canControl
                      ? fpsActive
                        ? "FPS controller · left thumb moves, right thumb looks"
                        : fpsArmed
                          ? // Armed but idle. Without this the FPS button lights up
                            // and nothing else happens, which reads as a dead
                            // control rather than as waiting for the remote app.
                            "FPS ready · starts when the remote game captures the mouse"
                          : pointerLocked
                            ? "Live · mouse captured — Esc releases"
                            : remoteLocked && canPointer && inputCaptured
                              ? touchClient
                                ? "Live · touch game controls active"
                                : "Live · click to capture your mouse"
                              : inputCaptured
                                ? "Live · input focused"
                                : "Live · click to focus"
                      : "Live · view only"}
                  </span>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  {touchClient && canControl && canPointer && canKeyboard ? (
                    <button
                      type="button"
                      aria-label={fpsArmed ? "Disable FPS controller" : "Enable FPS controller"}
                      aria-pressed={fpsArmed}
                      className={`flex cursor-pointer items-center gap-1.5 rounded-full px-2.5 py-1 text-xs text-white ${
                        fpsArmed
                          ? "bg-primary/85 hover:bg-primary"
                          : "bg-black/70 hover:bg-black/85"
                      }`}
                      onClick={(event) => {
                        event.stopPropagation();
                        setFpsArmed((armed) => !armed);
                        captureInput();
                      }}
                      onPointerDown={(event) => event.stopPropagation()}
                    >
                      <Gamepad2Icon className="size-3.5" />
                      <span className="sr-only sm:not-sr-only">FPS</span>
                    </button>
                  ) : null}
                  {touchClient && canKeyboard ? (
                    <button
                      type="button"
                      aria-label={virtualKeyboardOpen ? "Hide keyboard" : "Show keyboard"}
                      aria-pressed={virtualKeyboardOpen}
                      className="flex cursor-pointer items-center gap-1.5 rounded-full bg-black/70 px-2.5 py-1 text-xs text-white hover:bg-black/85"
                      onClick={(event) => {
                        event.stopPropagation();
                        if (virtualKeyboardOpen) {
                          virtualKeyboardInputRef.current?.blur();
                          return;
                        }
                        captureInput();
                        // Synchronously, inside the tap gesture — mobile
                        // browsers refuse to raise the keyboard for a deferred
                        // focus. Open/closed state follows the input's own
                        // focus events.
                        virtualKeyboardInputRef.current?.focus();
                      }}
                      onPointerDown={(event) => event.stopPropagation()}
                    >
                      <KeyboardIcon className="size-3.5" />
                      <span className="sr-only sm:not-sr-only">Keyboard</span>
                    </button>
                  ) : null}
                  {canKeyboard ? (
                    <button
                      type="button"
                      aria-label="Copy what is selected on the remote computer to this device"
                      title="Copy"
                      className="flex cursor-pointer items-center gap-1.5 rounded-full bg-black/70 px-2.5 py-1 text-xs text-white hover:bg-black/85"
                      onClick={(event) => {
                        event.stopPropagation();
                        copyFromRemote();
                      }}
                      onPointerDown={(event) => {
                        event.stopPropagation();
                        // Keeps an open on-screen keyboard open.
                        event.preventDefault();
                      }}
                    >
                      <CopyIcon className="size-3.5" />
                      <span className="sr-only sm:not-sr-only">Copy</span>
                    </button>
                  ) : null}
                  {canKeyboard ? (
                    <button
                      type="button"
                      aria-label="Paste this device's clipboard on the remote computer"
                      title="Paste"
                      className="flex cursor-pointer items-center gap-1.5 rounded-full bg-black/70 px-2.5 py-1 text-xs text-white hover:bg-black/85"
                      onClick={(event) => {
                        event.stopPropagation();
                        void pasteIntoRemote();
                      }}
                      onPointerDown={(event) => {
                        event.stopPropagation();
                        // Keeps an open on-screen keyboard open.
                        event.preventDefault();
                      }}
                    >
                      <ClipboardPasteIcon className="size-3.5" />
                      <span className="sr-only sm:not-sr-only">Paste</span>
                    </button>
                  ) : null}
                  {canControl ? (
                    <button
                      type="button"
                      aria-label="Show windows"
                      title="Show windows"
                      className="flex cursor-pointer items-center gap-1.5 rounded-full bg-black/70 px-2.5 py-1 text-xs text-white hover:bg-black/85"
                      onClick={(event) => {
                        event.stopPropagation();
                        // The host picks the gesture for its own OS.
                        enqueueInput({ type: "show-window-switcher" });
                      }}
                      onPointerDown={(event) => event.stopPropagation()}
                    >
                      <SquareStackIcon className="size-3.5" />
                      <span className="sr-only sm:not-sr-only">Windows</span>
                    </button>
                  ) : null}
                  <RemoteViewZoomReadout view={zoomView.view} onReset={zoomView.reset} />
                  <button
                    type="button"
                    aria-label={
                      isFullScreen || pseudoFullScreen ? "Exit full screen" : "Enter full screen"
                    }
                    // Bottom right, opposite the status pill: the top edge belongs
                    // to the host/input notices, which span the full width.
                    className="flex cursor-pointer items-center gap-1.5 rounded-full bg-black/70 px-2.5 py-1 text-xs text-white hover:bg-black/85"
                    onClick={(event) => {
                      // The surface below forwards clicks to the remote desktop;
                      // pressing this must not also click over there.
                      event.stopPropagation();
                      toggleFullScreen();
                    }}
                    onPointerDown={(event) => event.stopPropagation()}
                  >
                    {isFullScreen || pseudoFullScreen ? (
                      <MinimizeIcon className="size-3.5" />
                    ) : (
                      <MaximizeIcon className="size-3.5" />
                    )}
                    <span className="sr-only sm:not-sr-only">
                      {isFullScreen || pseudoFullScreen ? "Exit full screen" : "Full screen"}
                    </span>
                  </button>
                </div>
              </div>
              {fpsActive ? (
                <RemoteControlFpsOverlay
                  onMovementKey={sendFpsMovementKey}
                  onActionKey={sendFpsKey}
                  onLook={sendFpsLook}
                  onPointerButton={sendFpsPointerButton}
                  onExit={() => setFpsArmed(false)}
                />
              ) : null}
              {/* Above the FPS pad: a host notice means input is going nowhere
                  (a UAC prompt, a stalled encoder), which is exactly when a
                  player needs to be told rather than left mashing keys. */}
              {hostNotice ? (
                <div className="absolute inset-x-3 top-3 z-30 flex items-start gap-3 rounded-lg border border-amber-500/35 bg-background/95 px-3 py-2 text-sm text-amber-700 shadow-lg dark:text-amber-400">
                  <Spinner className="mt-0.5 size-4 shrink-0" />
                  <span className="min-w-0 flex-1 break-words">{hostNotice}</span>
                </div>
              ) : inputError ? (
                <div className="absolute inset-x-3 top-3 z-30 rounded-lg border border-destructive/35 bg-background/95 px-3 py-2 text-sm text-destructive shadow-lg">
                  {inputError}
                </div>
              ) : null}
            </div>
          ) : isTerminal ? (
            <div className="space-y-3 text-center">
              <ShieldCheckIcon className="mx-auto size-8 text-muted-foreground" />
              <p className="font-medium">Screen sharing ended</p>
            </div>
          ) : null}
        </div>
        <DialogFooter
          className={
            pseudoFullScreen ? "hidden" : "py-2 text-xs text-muted-foreground max-sm:hidden"
          }
          variant="bare"
        >
          {canControl
            ? inputCaptured
              ? "Input is focused on the remote computer. Click outside the screen or close the window to release it. Command and Control map automatically."
              : "Click the remote screen to focus mouse and keyboard control."
            : "The host granted view-only access for this session."}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
