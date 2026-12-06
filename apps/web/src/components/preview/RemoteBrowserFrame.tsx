import { TOUCH_PRESS_MARKER_DELAY_MS } from "@t3tools/client-runtime/preview/click-feedback";
import type { PreviewRemoteInputAction } from "@t3tools/contracts";
import { normalizePreviewPressKey } from "@t3tools/shared/preview";
import {
  FRAME_TAP_SLOP_PX,
  containedFrameRect,
  frameFraction,
  resolveFrameGesture,
  type FramePoint,
  type FrameSize,
} from "@t3tools/shared/remoteFrameGestures";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";

import { useIsomorphicLayoutEffect, useLatestRef } from "~/hooks/useLatestRef";
import { useOnScreenKeyboard } from "~/hooks/useOnScreenKeyboard";
import { cn } from "~/lib/utils";
import { TouchActionRadialMenu } from "../remoteControl/TouchActionRadialMenu";
import {
  createTouchActionMenu,
  TOUCH_TAP_GRACE_MS,
  type TouchMenuState,
  type TouchPoint,
} from "../remoteControl/touchActionMenu";
import { remoteViewVisibleRegion } from "../remoteView/remoteViewTransform";
import { RemoteViewZoomReadout, useRemoteViewZoom } from "../remoteView/RemoteViewZoom";
import { RemoteBrowserContextMenu } from "./RemoteBrowserContextMenu";
import { useRemoteClickFeedback } from "./RemoteClickMarkers";
import { useRemoteTabAudio } from "./RemoteTabAudio";
import { usePreviewPageVisible } from "./previewPageVisibility";
import {
  attachRemoteKeyboardInput,
  createRemoteBrowserTouchGestures,
  createRemoteKeyboardQueue,
  resolveRemotePressKey,
  type RemoteBrowserTouchGesture,
} from "./remoteBrowserInput";
import { RemoteBrowserControlStrip } from "./remoteBrowserFrame/RemoteBrowserControlStrip";
import { RemoteBrowserStageOverlays } from "./remoteBrowserFrame/RemoteBrowserStageOverlays";
import {
  FORWARDED_PRESS_KEYS,
  PASTE_MAX_CHARS,
  WHEEL_FLUSH_MS,
  canvasBox,
  type ActiveGesture,
  type RemoteBrowserFrameProps,
  type RemoteFrameView,
} from "./remoteBrowserFrame/remoteBrowserTypes";
import { useRemoteBrowserClipboardAndMenu } from "./remoteBrowserFrame/useRemoteBrowserClipboardAndMenu";
import { useRemoteBrowserFeeds } from "./remoteBrowserFrame/useRemoteBrowserFeeds";

/**
 * The web stand-in for the desktop's embedded browser surface: a live view of
 * the desktop host's real tab, with touches, wheel, and keys forwarded
 * through the same automation operations agents use. Rendering never changes
 * hands — the desktop keeps its own guest; this view only exists where no
 * local guest can (phone Safari, plain browsers).
 *
 * Compatible hosts send video sized for this viewer. JPEG keyframes and
 * patches cover startup and video failures; older hosts fall back to snapshots.
 */
export function RemoteBrowserFrame(props: RemoteBrowserFrameProps) {
  const { threadRef, tabId, visible, agentControl, inputBlocked = false, onOpenInNewTab } = props;
  const { feedback: clickFeedback, markers: clickMarkers } = useRemoteClickFeedback(
    JSON.stringify([threadRef.environmentId, threadRef.threadId, tabId]),
  );
  const pageVisible = usePreviewPageVisible();
  const [touchMenu, setTouchMenu] = useState<TouchMenuState | null>(null);
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const tabAudio = useRemoteTabAudio({ threadRef, tabId, visible });
  const tabAudioRef = useLatestRef(tabAudio);
  const touchClient = useOnScreenKeyboard();
  const keyboardInputRef = useRef<HTMLInputElement | null>(null);
  // An agent taking the tab closes the person's keyboard, so text they were
  // typing cannot keep flowing into a page the agent now drives.
  useEffect(() => {
    if (inputBlocked) keyboardInputRef.current?.blur();
  }, [inputBlocked]);
  // Read by the native wheel listener, which outlives renders.
  const inputBlockedRef = useLatestRef(inputBlocked);
  const containerRef = useRef<HTMLDivElement | null>(null);
  // A phone renders the whole desktop page a few inches wide, where a link is
  // smaller than a fingertip. Magnifying it is what makes the mirror clickable
  // at all, so the frame carries the same zoom control as the remote desktop.
  const imageRef = useRef<HTMLElement | null>(null);
  const zoomView = useRemoteViewZoom();
  const setImageElement = useCallback((element: HTMLElement | null) => {
    imageRef.current = element;
  }, []);
  // Two fingers own the picture (pinch to zoom, drag both to move); one finger
  // owns the page. Flipped synchronously in the pointer handlers so the gate
  // closes on the sample that starts the pinch, not one render later.
  const zoomAdjustingRef = useLatestRef(zoomView.pinching);

  const mediaCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const mediaRegionCanvasRef = useRef<HTMLCanvasElement | null>(null);
  // The host only hears where the fingers settled: every step of a pinch would
  // cost it a new crop and a key frame nobody gets to read.
  const settledViewRef = useRef(zoomView.view);
  useIsomorphicLayoutEffect(() => {
    if (!zoomView.pinching) settledViewRef.current = zoomView.view;
  });

  const {
    frame,
    frameError,
    mediaSupported,
    streamSupported,
    mediaPicture,
    streamPicture,
    paneSize,
    view,
    painterAttach,
    capture,
    dispatchInput,
    dispatchInputRef,
  } = useRemoteBrowserFeeds({
    threadRef,
    tabId,
    visible,
    pageVisible,
    agentControl,
    inputBlockedRef,
    containerRef,
    clickFeedback,
    zoomPinching: zoomView.pinching,
    zoomView: zoomView.view,
    readMediaCanvases: () => ({
      canvas: mediaCanvasRef.current,
      regionCanvas: mediaRegionCanvasRef.current,
    }),
    readMediaViewport: (picture) => {
      const rect = containerRef.current?.getBoundingClientRect();
      const width = Math.max(1, rect?.width ?? 640);
      const height = Math.max(1, rect?.height ?? 480);
      const currentView = settledViewRef.current;
      const region = picture
        ? remoteViewVisibleRegion({ view: currentView, pane: { width, height }, picture })
        : null;
      return {
        width,
        height,
        devicePixelRatio: window.devicePixelRatio || 1,
        zoom: currentView.zoom,
        ...(region ? { region } : {}),
      };
    },
  });
  const viewRef = useLatestRef<RemoteFrameView | null>(view);

  const gestureRef = useRef<ActiveGesture | null>(null);
  const touchPointerRef = useRef<number | null>(null);
  // Android fires `contextmenu` on a long press; only a mouse's right button
  // may open the page menu that way, the finger has the radial menu.
  const lastPointerTypeRef = useRef("mouse");
  // Scroll pixels waiting to go out, and the viewport point the wheel turns at.
  const wheelAccumulatorRef = useRef<{ x: number; y: number; at: TouchPoint | null }>({
    x: 0,
    y: 0,
    at: null,
  });
  const wheelFlushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const touchGestureRef = useRef<(gesture: RemoteBrowserTouchGesture) => void>(() => {});
  const touchScrollRef = useRef<(delta: TouchPoint, at: TouchPoint) => void>(() => {});

  // One finger gets the remote desktop's gestures: tap clicks, a pan scrolls,
  // and holding still opens the radial menu (Drag, Right-click, Hold). The
  // mirror is request-per-action, so the menu's press stream is folded into
  // whole gestures that go out when the finger lifts.
  const [touch] = useState(() => {
    const gestures = createRemoteBrowserTouchGestures({
      gesture: (gesture) => touchGestureRef.current(gesture),
    });
    const actions = createTouchActionMenu({
      menu: (state) => {
        if (state) clickFeedback.cancelPress();
        gestures.menu(state);
        setTouchMenu(state);
      },
      pointer: gestures.pointer,
      scroll: (anchor, delta) => touchScrollRef.current(delta, anchor),
      panScrolls: true,
      tapGraceMs: TOUCH_TAP_GRACE_MS,
    });
    return { gestures, actions };
  });

  const [keyboardQueue] = useState(() =>
    createRemoteKeyboardQueue((entry) =>
      dispatchInputRef.current(
        entry.kind === "text"
          ? { kind: "type", text: entry.text }
          : { kind: "press", key: normalizePreviewPressKey(entry.key) },
      ),
    ),
  );

  const pushText = useCallback(
    (text: string) => keyboardQueue.push({ kind: "text", text }),
    [keyboardQueue],
  );
  const handlePressKey = useCallback(
    (key: "Enter" | "Backspace") => keyboardQueue.push({ kind: "key", key }),
    [keyboardQueue],
  );

  useEffect(() => {
    const input = keyboardInputRef.current;
    if (!touchClient || input === null) return;
    return attachRemoteKeyboardInput(input, {
      forwardedKeys: FORWARDED_PRESS_KEYS,
      onText: (text) => keyboardQueue.push({ kind: "text", text: text.slice(0, PASTE_MAX_CHARS) }),
      onKey: (key) => keyboardQueue.push({ kind: "key", key }),
      isBlocked: () => zoomAdjustingRef.current,
    });
  }, [keyboardQueue, touchClient]);

  const contentGeometry = useCallback((): {
    readonly origin: FramePoint;
    readonly size: FrameSize;
  } | null => {
    // The IMAGE's box, not the container's: it is the one that carries the
    // zoom transform, so reading it keeps a tap landing on whatever the viewer
    // is actually looking at. The two are identical at 1x.
    const element = imageRef.current ?? containerRef.current;
    const current = viewRef.current;
    if (element === null || current === null) return null;
    const bounds = element.getBoundingClientRect();
    const rect = containedFrameRect(
      { width: bounds.width, height: bounds.height },
      { width: current.width, height: current.height },
    );
    if (rect === null) return null;
    return {
      origin: { x: bounds.left + rect.left, y: bounds.top + rect.top },
      size: { width: rect.width, height: rect.height },
    };
  }, []);

  /** The page fraction under a viewport point, or null when it sits in the letterbox bars. */
  const pagePoint = useCallback(
    (client: TouchPoint, { clamp }: { readonly clamp: boolean }) => {
      const geometry = contentGeometry();
      if (geometry === null) return null;
      const local = { x: client.x - geometry.origin.x, y: client.y - geometry.origin.y };
      if (
        !clamp &&
        (local.x < 0 ||
          local.y < 0 ||
          local.x > geometry.size.width ||
          local.y > geometry.size.height)
      ) {
        return null;
      }
      return frameFraction(geometry.size, local);
    },
    [contentGeometry],
  );

  const {
    contextMenu,
    openContextMenu,
    closeContextMenu,
    clearContextMenu,
    pasteText,
    pasteFromThisDevice,
    copySelection,
    handleContextMenuChoice,
  } = useRemoteBrowserClipboardAndMenu({
    dispatchInputRef,
    pagePoint,
    pushText,
    onOpenInNewTab,
  });

  useEffect(() => {
    clearContextMenu();
    keyboardQueue.clear();
    touch.gestures.abandon();
    touch.actions.cancel();
    touchPointerRef.current = null;
    gestureRef.current = null;
    wheelAccumulatorRef.current = { x: 0, y: 0, at: null };
  }, [clearContextMenu, keyboardQueue, touch, tabId, threadRef.environmentId, threadRef.threadId]);

  useEffect(
    () => () => {
      touch.gestures.abandon();
      touch.actions.cancel();
    },
    [touch],
  );

  const flushScroll = useCallback(() => {
    wheelFlushTimerRef.current = null;
    const accumulated = wheelAccumulatorRef.current;
    wheelAccumulatorRef.current = { x: 0, y: 0, at: null };
    const geometry = contentGeometry();
    if (geometry === null) return;
    const deltaX = accumulated.x / geometry.size.width;
    const deltaY = accumulated.y / geometry.size.height;
    if (deltaX === 0 && deltaY === 0) return;
    // The wheel turns under the finger, so the panel there scrolls: most web
    // apps scroll an inner container, never the window itself.
    const position = accumulated.at === null ? null : pagePoint(accumulated.at, { clamp: true });
    void dispatchInputRef.current({
      kind: "scroll",
      deltaX,
      deltaY,
      ...(position === null ? {} : { position }),
    });
  }, [contentGeometry, dispatchInputRef, pagePoint]);

  /**
   * Adds a scroll in viewport pixels, turned at viewport point `at`; a burst
   * goes out as one request.
   */
  const queueScroll = useCallback(
    (delta: TouchPoint, at: TouchPoint) => {
      wheelAccumulatorRef.current = {
        x: wheelAccumulatorRef.current.x + delta.x,
        y: wheelAccumulatorRef.current.y + delta.y,
        at,
      };
      wheelFlushTimerRef.current ??= setTimeout(flushScroll, WHEEL_FLUSH_MS);
    },
    [flushScroll],
  );

  useIsomorphicLayoutEffect(() => {
    touchScrollRef.current = queueScroll;
    touchGestureRef.current = (gesture) => {
      switch (gesture.kind) {
        case "click": {
          const position = pagePoint(gesture.at, { clamp: true });
          if (position !== null) void dispatchInputRef.current({ kind: "click", position });
          return;
        }
        case "contextMenu":
          void openContextMenu(gesture.at);
          return;
        case "drag": {
          const from = pagePoint(gesture.from, { clamp: true });
          const to = pagePoint(gesture.to, { clamp: true });
          if (from === null || to === null) return;
          void dispatchInputRef.current({
            kind: "drag",
            from,
            to,
            ...(gesture.button === undefined ? {} : { button: gesture.button }),
            ...(gesture.holdMs === undefined ? {} : { holdMs: gesture.holdMs }),
          });
          return;
        }
      }
    };
  });

  const abandonTouch = () => {
    clickFeedback.cancelPress();
    touchPointerRef.current = null;
    touch.gestures.abandon();
    touch.actions.cancel();
  };

  const releaseCapture = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    lastPointerTypeRef.current = event.pointerType;
    if (zoomView.onPointerDown(event)) {
      // A second finger: the picture is being pinched. Nothing has reached
      // the page yet - gestures are resolved on release - so the one in
      // flight is simply abandoned rather than delivered as a tap.
      zoomAdjustingRef.current = true;
      gestureRef.current = null;
      abandonTouch();
      event.currentTarget.setPointerCapture(event.pointerId);
      return;
    }
    // Panning and dragging on the page are the same gesture; while the view is
    // being pinched, nothing is sent to the desktop tab.
    if (zoomAdjustingRef.current) return;
    const client = { x: event.clientX, y: event.clientY };
    // Input landing in the letterbox bars belongs to the panel, not the page.
    const point = pagePoint(client, { clamp: false });
    if (point === null) return;
    if (event.button === 0) {
      clickFeedback.press(
        point,
        client,
        event.pointerType === "touch" ? { delayMs: TOUCH_PRESS_MARKER_DELAY_MS } : undefined,
      );
    }
    if (event.pointerType === "touch") {
      if (touchPointerRef.current !== null) return;
      // Keeps focus where it is, so an open keyboard stays up while the
      // viewer taps from field to field on the page.
      event.preventDefault();
      touchPointerRef.current = event.pointerId;
      event.currentTarget.setPointerCapture(event.pointerId);
      touch.actions.start(client, {
        x: Math.max(102, Math.min(window.innerWidth - 102, client.x)),
        y: Math.max(102, Math.min(window.innerHeight - 145, client.y)),
      });
      return;
    }
    if (event.button !== 0 || gestureRef.current !== null) return;
    const geometry = contentGeometry();
    if (geometry === null) return;
    const start = { x: client.x - geometry.origin.x, y: client.y - geometry.origin.y };
    event.currentTarget.setPointerCapture(event.pointerId);
    gestureRef.current = {
      pointerId: event.pointerId,
      pointerType: event.pointerType,
      origin: geometry.origin,
      contentSize: geometry.size,
      startedAt: Date.now(),
      start,
      end: start,
      maxDistancePx: 0,
      firstMovedAt: null,
    };
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    clickFeedback.movePress({ x: event.clientX, y: event.clientY }, FRAME_TAP_SLOP_PX);
    if (zoomView.onPointerMove(event)) return;
    // A drag already in flight when the pinch began must not keep reporting;
    // the gesture was abandoned when the second finger landed.
    if (zoomAdjustingRef.current) return;
    if (touchPointerRef.current === event.pointerId) {
      touch.actions.move({ x: event.clientX, y: event.clientY });
      return;
    }
    const gesture = gestureRef.current;
    if (gesture === null || gesture.pointerId !== event.pointerId) return;
    const point = {
      x: event.clientX - gesture.origin.x,
      y: event.clientY - gesture.origin.y,
    };
    gesture.end = point;
    const distance = Math.hypot(point.x - gesture.start.x, point.y - gesture.start.y);
    if (distance > gesture.maxDistancePx) gesture.maxDistancePx = distance;
    // The drag-hold clock starts when the pointer truly leaves the tap slop;
    // press-time jitter must not count as movement.
    if (gesture.firstMovedAt === null && distance > FRAME_TAP_SLOP_PX) {
      gesture.firstMovedAt = Date.now();
    }
  };

  const handlePointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    clickFeedback.cancelPress();
    // Browsers only let sound start from a tap, and a finger's tap only
    // counts once it lifts. Pressing play in the page is that tap.
    tabAudioRef.current.unlockFromGesture();
    if (zoomView.onPointerUp(event)) {
      zoomAdjustingRef.current = zoomView.pinchingRef.current;
      if (touchPointerRef.current === event.pointerId) touchPointerRef.current = null;
      releaseCapture(event);
      return;
    }
    if (zoomAdjustingRef.current) {
      // Abandon a gesture that was in flight when the pinch began rather
      // than returning early and leaving it latched: gestureRef would stay set
      // and the next real press would be rejected as "already dragging".
      if (gestureRef.current?.pointerId === event.pointerId) gestureRef.current = null;
      if (touchPointerRef.current === event.pointerId) abandonTouch();
      releaseCapture(event);
      return;
    }
    if (touchPointerRef.current === event.pointerId) {
      touchPointerRef.current = null;
      touch.actions.end();
      releaseCapture(event);
      return;
    }
    const gesture = gestureRef.current;
    if (gesture === null || gesture.pointerId !== event.pointerId) return;
    gestureRef.current = null;
    releaseCapture(event);
    const sample = {
      startedAt: gesture.startedAt,
      start: gesture.start,
      end: gesture.end,
      maxDistancePx: gesture.maxDistancePx,
      firstMovedAt: gesture.firstMovedAt,
    };
    // A mouse drags deliberately (there is a wheel for scrolling); a pen
    // pans to scroll and holds to drag.
    let action: PreviewRemoteInputAction | null;
    if (gesture.pointerType === "mouse" && gesture.maxDistancePx > FRAME_TAP_SLOP_PX) {
      const from = frameFraction(gesture.contentSize, gesture.start);
      const to = frameFraction(gesture.contentSize, gesture.end);
      action = from !== null && to !== null ? { kind: "drag", from, to } : null;
    } else {
      action = resolveFrameGesture(gesture.contentSize, sample);
    }
    if (action !== null) void dispatchInputRef.current(action);
  };

  const handlePointerCancel = (event: ReactPointerEvent<HTMLDivElement>) => {
    clickFeedback.cancelPress();
    // The browser took the touch (a system gesture): drop it, never deliver it.
    if (touchPointerRef.current === event.pointerId) abandonTouch();
    if (zoomView.onPointerUp(event)) {
      zoomAdjustingRef.current = zoomView.pinchingRef.current;
      releaseCapture(event);
      return;
    }
    if (gestureRef.current?.pointerId === event.pointerId) gestureRef.current = null;
    releaseCapture(event);
  };

  // The container is both the wheel listener's element and the pane the
  // picture fills at 1x, so it carries both refs.
  const paneRef = zoomView.paneRef;
  const containerRefCallback = useCallback(
    (element: HTMLDivElement | null) => {
      containerRef.current = element;
      paneRef(element);
    },
    [paneRef],
  );

  useEffect(() => {
    const element = containerRef.current;
    if (element === null || !visible) return;
    // React's synthetic wheel handlers are passive; preventing the panel from
    // scrolling underneath the frame needs a non-passive native listener.
    const onWheel = (event: WheelEvent) => {
      if (viewRef.current === null) return;
      // Still swallow the event so the panel behind does not scroll, but send
      // nothing: a trackpad scroll while the view is being adjusted belongs to
      // the viewer, not to the page they are looking at.
      event.preventDefault();
      if (zoomAdjustingRef.current) return;
      // An agent drives the tab: the cover over the page swallows the wheel
      // in React, but this native listener on the frame still hears it, and a
      // person's scroll sent to the host used to take the tab from the agent.
      if (inputBlockedRef.current) return;
      // Line and page deltas (Firefox's mouse wheel) become pixels.
      const scale =
        event.deltaMode === WheelEvent.DOM_DELTA_LINE
          ? 16
          : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
            ? element.clientHeight
            : 1;
      queueScroll(
        { x: event.deltaX * scale, y: event.deltaY * scale },
        { x: event.clientX, y: event.clientY },
      );
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      element.removeEventListener("wheel", onWheel);
      if (wheelFlushTimerRef.current !== null) {
        clearTimeout(wheelFlushTimerRef.current);
        wheelFlushTimerRef.current = null;
      }
    };
  }, [queueScroll, visible]);

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (inputBlocked) return;
    if (zoomAdjustingRef.current) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.target !== event.currentTarget) return;
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    const key = resolveRemotePressKey(event.key, FORWARDED_PRESS_KEYS);
    if (key !== null) {
      event.preventDefault();
      keyboardQueue.push({ kind: "key", key });
    }
  };

  return (
    <div className={cn("flex min-h-0 flex-col bg-background", props.className)}>
      <div
        ref={containerRefCallback}
        aria-label={
          view
            ? `Rendered browser tab ${view.title || view.url}. Touches are sent to the desktop tab.`
            : "Waiting for the browser page"
        }
        className="relative min-h-0 flex-1 select-none overflow-hidden bg-black outline-none"
        data-preview-viewport
        data-remote-preview-feed={mediaPicture ? "video" : streamPicture ? "frames" : "snapshot"}
        role="application"
        // No callout either: iOS would otherwise offer to save the picture
        // under a long press the radial menu is meant to own.
        style={{ touchAction: "none", WebkitTouchCallout: "none" }}
        tabIndex={0}
        onContextMenu={(event) => {
          event.preventDefault();
          if (lastPointerTypeRef.current === "touch" || zoomAdjustingRef.current) return;
          const client = { x: event.clientX, y: event.clientY };
          if (pagePoint(client, { clamp: false }) === null) return;
          void openContextMenu(client);
        }}
        onKeyDown={handleKeyDown}
        onLostPointerCapture={(event) => {
          if (touchPointerRef.current === event.pointerId) abandonTouch();
        }}
        onPaste={(event) => {
          const text = event.clipboardData.getData("text/plain");
          if (text.length === 0) return;
          event.preventDefault();
          pasteText(text);
        }}
        onPointerCancel={handlePointerCancel}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
      >
        <TouchActionRadialMenu state={touchMenu} />
        {mediaSupported || mediaPicture !== null ? (
          <div
            className="absolute inset-0"
            ref={mediaPicture !== null ? setImageElement : undefined}
            style={{ ...zoomView.style, visibility: mediaPicture === null ? "hidden" : "visible" }}
          >
            <canvas
              className="absolute"
              ref={mediaCanvasRef}
              style={canvasBox(paneSize, mediaPicture)}
            />
            {/* A sharp crop while magnified, placed in percentages of this box. */}
            <div className="absolute" style={canvasBox(paneSize, mediaPicture)}>
              <canvas aria-hidden className="absolute hidden" ref={mediaRegionCanvasRef} />
            </div>
          </div>
        ) : null}
        {streamSupported || streamPicture !== null ? (
          // Pushed pictures are painted here. The wrapper fills the pane like
          // the polled image does, so zoom and touch geometry are the same.
          <div
            className="absolute inset-0"
            ref={mediaPicture === null && streamPicture !== null ? setImageElement : undefined}
            style={{
              ...zoomView.style,
              visibility: mediaPicture === null && streamPicture !== null ? "visible" : "hidden",
            }}
          >
            <canvas
              className="absolute"
              ref={painterAttach}
              style={canvasBox(paneSize, streamPicture)}
            />
          </div>
        ) : null}
        {mediaPicture === null && streamPicture === null && frame ? (
          <img
            alt=""
            className="absolute inset-0 h-full w-full object-contain"
            draggable={false}
            ref={setImageElement}
            src={`data:${frame.screenshot.mimeType};base64,${frame.screenshot.data}`}
            style={zoomView.style}
          />
        ) : null}
        <RemoteBrowserStageOverlays
          view={view}
          agentControl={agentControl}
          inputBlocked={inputBlocked}
          zoomStyle={zoomView.style}
          clickMarkers={clickMarkers}
          pageOverlay={props.pageOverlay}
          dispatchInput={dispatchInput}
        />
      </div>
      {view === null ? props.unavailableControls : null}
      {contextMenu ? (
        <RemoteBrowserContextMenu
          target={contextMenu.target}
          at={contextMenu.at}
          canOpenInNewTab={onOpenInNewTab !== undefined}
          onChoose={handleContextMenuChoice}
          onClose={closeContextMenu}
        />
      ) : null}
      {/* The controls live in this strip, in flow, so nothing floats over the
          page: the picture is pinched, not buttoned. Their pointer-down keeps
          focus put, so tapping one leaves an open keyboard open. */}
      <RemoteBrowserControlStrip
        touchClient={touchClient}
        keyboardInputRef={keyboardInputRef}
        keyboardOpen={keyboardOpen}
        onKeyboardOpenChange={setKeyboardOpen}
        zoomReadout={<RemoteViewZoomReadout view={zoomView.view} onReset={zoomView.reset} />}
        frameError={frameError}
        onRetryCapture={capture}
        tabAudioState={tabAudio.state}
        onToggleTabAudio={tabAudio.toggle}
        inputBlocked={inputBlocked}
        onCopySelection={copySelection}
        onPasteFromThisDevice={pasteFromThisDevice}
        onPressKey={handlePressKey}
      />
    </div>
  );
}
