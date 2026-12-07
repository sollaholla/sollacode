"use client";

import { mediaChannelUrl } from "@t3tools/client-runtime/media/media-channel-socket";
import {
  createVideoStreamSubscriber,
  type VideoStreamSubscriber,
} from "@t3tools/client-runtime/media/video-stream-subscriber";
import { TOUCH_PRESS_MARKER_DELAY_MS } from "@t3tools/client-runtime/preview/click-feedback";
import { REMOTE_CONTROL_MEDIA_DISPLAYS_KEY, type EnvironmentId } from "@t3tools/contracts";
import { MonitorIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { isElectron } from "~/env";
import { useIsomorphicLayoutEffect, useLatestRef } from "~/hooks/useLatestRef";
import { useMacosDesktopTrafficLightsInset } from "~/hooks/useMacosDesktopTrafficLightsInset";
import { useOnScreenKeyboard } from "~/hooks/useOnScreenKeyboard";
import { cn } from "~/lib/utils";
import { useEnvironment } from "~/state/environments";
import { remoteControlEnvironment } from "~/state/remoteControl";
import { readPreparedConnection } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { MACOS_TRAFFIC_LIGHTS_LEFT_INSET } from "~/workspaceTitlebar";

import { usePreviewPageVisible } from "../preview/previewPageVisibility";
import { RemoteClickMarkers } from "../preview/RemoteClickMarkers";
import { RemoteViewRegionLayer } from "../remoteView/RemoteViewRegionLayer";
import { remoteViewVisibleRegion } from "../remoteView/remoteViewTransform";
import { RemoteViewZoomReadout, useRemoteViewZoom } from "../remoteView/RemoteViewZoom";
import { Button } from "../ui/button";
import { Dialog, DialogDescription, DialogHeader, DialogPopup, DialogTitle } from "../ui/dialog";
import { advanceFpsLookPointer, shouldShowFpsController } from "./remoteControlFpsController";
import { RemoteControlFpsOverlay } from "./RemoteControlFpsOverlay";
import {
  normalizedRemotePoint,
  remotePointerButton,
  remoteSurfaceCursorStyle,
  shouldForwardRemoteSurfaceInput,
} from "./remoteControlInput";
import { resolveRemoteControlSurface } from "./remoteControlSurfaceState";
import { TouchActionRadialMenu } from "./TouchActionRadialMenu";
import {
  createPointerSample,
  describeRemoteControlDialogDescription,
  failureMessage,
  forwardVirtualKeyboardBeforeInput,
  isMediaDisplays,
  measureRemoteSurfaceRect,
} from "./viewer/remoteControlViewerHelpers";
import {
  RemoteControlControlActions,
  RemoteControlDialogFooter,
  RemoteControlErrorState,
  RemoteControlFullScreenButton,
  RemoteControlLoadingOverlay,
  RemoteControlStatusPill,
  RemoteControlSurfaceNotices,
  RemoteControlTerminalState,
  RemoteControlWaitingState,
} from "./viewer/RemoteControlViewerOverlays";
import { useRemoteControlFullScreen } from "./viewer/useRemoteControlFullScreen";
import { useRemoteControlInput } from "./viewer/useRemoteControlInput";
import { useRemoteControlSession } from "./viewer/useRemoteControlSession";
import { useRemoteControlVideoPlayback } from "./viewer/useRemoteControlVideoPlayback";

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
  const frameCanvasRef = useRef<HTMLCanvasElement>(null);
  const regionCanvasRef = useRef<HTMLCanvasElement>(null);
  const frameImageRef = useRef<HTMLImageElement>(null);
  const mediaSubscriberRef = useRef<VideoStreamSubscriber | null>(null);
  const surfaceElementRef = useRef<HTMLDivElement | null>(null);
  const virtualKeyboardInputRef = useRef<HTMLInputElement>(null);

  const mediaTicket = useAtomCommand(remoteControlEnvironment.mediaTicket, {
    reportFailure: false,
  });

  // Two fingers own the picture (pinch to zoom, drag both to move) and one
  // finger owns the remote machine; nothing reaches the host while two are
  // down. See `RemoteViewZoom`.
  const zoomView = useRemoteViewZoom();
  // Read inside event handlers that are not re-created per render. Flipped
  // synchronously by the pointer handlers as well: the gate must close on
  // the very sample that starts the pinch, not one render later.
  const zoomViewAdjustingRef = useLatestRef(zoomView.pinching);
  const zoomAdjusting = zoomView.pinching;

  // Armed by the user; the controller only appears once something actually
  // locks the pointer, which is when relative motion starts meaning anything.
  const [fpsArmed, setFpsArmed] = useState(false);
  // Touch devices have no hardware keyboard to capture; this summons the
  // on-screen one via a hidden input and forwards its text natively.
  const [virtualKeyboardOpen, setVirtualKeyboardOpen] = useState(false);
  // The FPS thumbsticks and the on-screen keyboard summoner are touch
  // affordances. A desktop client captures the real mouse and keyboard
  // directly, so there the buttons are dead weight.
  const touchClient = useOnScreenKeyboard();

  const {
    mediaCodecs,
    mediaEnabled,
    setMediaDisabled,
    frameVideoRef,
    videoMimeType,
    videoUnavailable,
    hasRenderedFrame,
    setHasRenderedFrame,
    clickFrameSize,
    setClickFrameSize,
    updateClickFrameSize,
    appendVideoChunk,
    disposeVideoSink,
    resetPlayback,
  } = useRemoteControlVideoPlayback({
    mediaChannelSupported:
      environment?.serverConfig?.environment.capabilities.remoteControlMediaChannel === true,
  });

  const {
    session,
    sessionRef,
    frameData,
    displays,
    setDisplays,
    activeDisplayId,
    setActiveDisplayId,
    error,
    inputError,
    clearInputError,
    hostNotice,
    remoteLocked,
    remoteLockedRef,
    remoteCursorShape,
    firstFrameSlow,
    clickFeedback,
    clickMarkers,
    inputScheduler,
    enqueueInput,
    isWaiting,
    isApproved,
    isTerminal,
    canPointer,
    canKeyboard,
    canControl,
    pasteIntoRemote,
    copyFromRemote,
    closeSession,
  } = useRemoteControlSession({
    environmentId,
    environmentLabel,
    open,
    mediaEnabled,
    hasRenderedFrame,
    appendVideoChunk,
    zoomViewAdjustingRef,
    onSessionStart: resetPlayback,
    onOpenChange,
  });

  const remoteSurfaceRect = useCallback(
    () =>
      measureRemoteSurfaceRect({
        canvas: frameCanvasRef.current,
        video: frameVideoRef.current,
        image: frameImageRef.current,
      }),
    [frameVideoRef],
  );

  // Tell the host to stop encoding video once this client has given up on it,
  // otherwise it keeps sending chunks nobody can render and the view stays black.
  useEffect(() => {
    if (!videoUnavailable) return;
    disposeVideoSink();
    enqueueInput({ type: "request-image-fallback" });
  }, [disposeVideoSink, enqueueInput, videoUnavailable]);

  const {
    inputCaptured,
    inputCapturedRef,
    pointerLocked,
    pointerLockedRef,
    pressedPointerButtonRef,
    lastPointerPointRef,
    touchMenu,
    touchActions,
    releasePressedInputs,
    releaseInputCapture,
    captureInput,
    resetInputForClose,
    engagePointerLock,
    sendPointer,
    sendWheel,
    sendFpsKey,
    sendFpsMovementKey,
  } = useRemoteControlInput({
    surfaceElementRef,
    sessionRef,
    remoteLocked,
    remoteLockedRef,
    canPointer,
    canKeyboard,
    canControl,
    zoomViewAdjustingRef,
    clickFeedback,
    inputScheduler,
    enqueueInput,
    remoteSurfaceRect,
    clearInputError,
  });

  // The host only hears where the fingers settled: every step of a pinch would
  // cost it a new crop and a key frame nobody gets to read.
  const settledViewRef = useRef(zoomView.view);
  useIsomorphicLayoutEffect(() => {
    if (!zoomView.pinching) settledViewRef.current = zoomView.view;
  });
  const clickFrameSizeRef = useLatestRef(clickFrameSize);
  const sessionId = session?.sessionId;
  useEffect(() => {
    const canvas = frameCanvasRef.current;
    if (!open || !pageVisible || !isApproved || !sessionId || !mediaEnabled || !canvas) return;
    const subscriber = createVideoStreamSubscriber({
      canvas,
      regionCanvas: regionCanvasRef.current,
      codecs: mediaCodecs,
      resolveUrl: async () => {
        const result = await mediaTicket({
          environmentId,
          input: { sessionId },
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
    clickFrameSizeRef,
    environmentId,
    isApproved,
    mediaCodecs,
    mediaEnabled,
    mediaTicket,
    open,
    pageVisible,
    sessionId,
    setActiveDisplayId,
    setClickFrameSize,
    setDisplays,
    setHasRenderedFrame,
    setMediaDisabled,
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

  const { isFullScreen, pseudoFullScreen, setPseudoFullScreen, toggleFullScreen } =
    useRemoteControlFullScreen({
      open,
      showSurface: surface.showSurface,
      surfaceElementRef,
    });

  const close = () =>
    closeSession(() => {
      resetInputForClose();
      setPseudoFullScreen(false);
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
    [
      canPointer,
      enqueueInput,
      inputCapturedRef,
      lastPointerPointRef,
      remoteSurfaceRect,
      zoomViewAdjustingRef,
    ],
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
    [canPointer, enqueueInput, inputCapturedRef, lastPointerPointRef, zoomViewAdjustingRef],
  );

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
              {describeRemoteControlDialogDescription({ isWaiting, isApproved, canControl })}
            </DialogDescription>
          </div>
          <div className="flex shrink-0 items-center gap-2 [-webkit-app-region:no-drag]">
            {isApproved && displays.length > 1 ? (
              <label className="flex items-center gap-1.5 text-xs text-muted-foreground [-webkit-app-region:no-drag]">
                <span className="sr-only">Monitor</span>
                <select
                  className="h-11 max-w-28 rounded-md border border-input bg-background px-2 text-base text-foreground [-webkit-app-region:no-drag] sm:h-8 sm:max-w-none sm:text-xs"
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
            <RemoteControlErrorState error={error} />
          ) : isWaiting ? (
            <RemoteControlWaitingState environmentLabel={environmentLabel} />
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
                const sample = createPointerSample(event);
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
                  <RemoteControlLoadingOverlay
                    environmentLabel={environmentLabel}
                    firstFrameSlow={firstFrameSlow}
                  />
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
                      forwardVirtualKeyboardBeforeInput(event, enqueueInput);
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
                <RemoteControlStatusPill
                  canControl={canControl}
                  fpsActive={fpsActive}
                  fpsArmed={fpsArmed}
                  pointerLocked={pointerLocked}
                  remoteLocked={remoteLocked}
                  canPointer={canPointer}
                  inputCaptured={inputCaptured}
                  touchClient={touchClient}
                />
                <div className="flex shrink-0 items-center gap-2">
                  <RemoteControlControlActions
                    touchClient={touchClient}
                    canControl={canControl}
                    canPointer={canPointer}
                    canKeyboard={canKeyboard}
                    fpsArmed={fpsArmed}
                    virtualKeyboardOpen={virtualKeyboardOpen}
                    onToggleFps={() => {
                      setFpsArmed((armed) => !armed);
                      captureInput();
                    }}
                    onToggleVirtualKeyboard={() => {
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
                    onCopyFromRemote={copyFromRemote}
                    onPasteIntoRemote={() => void pasteIntoRemote()}
                    onShowWindows={() => enqueueInput({ type: "show-window-switcher" })}
                  />
                  <RemoteViewZoomReadout view={zoomView.view} onReset={zoomView.reset} />
                  <RemoteControlFullScreenButton
                    isFullScreen={isFullScreen || pseudoFullScreen}
                    onToggleFullScreen={toggleFullScreen}
                  />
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
              <RemoteControlSurfaceNotices hostNotice={hostNotice} inputError={inputError} />
            </div>
          ) : isTerminal ? (
            <RemoteControlTerminalState />
          ) : null}
        </div>
        <RemoteControlDialogFooter
          pseudoFullScreen={pseudoFullScreen}
          canControl={canControl}
          inputCaptured={inputCaptured}
        />
      </DialogPopup>
    </Dialog>
  );
}
