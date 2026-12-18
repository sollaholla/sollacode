import { type LegendListRef } from "@legendapp/list/react";
import {
  useCallback,
  useEffect,
  useRef,
  type Dispatch,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  type SetStateAction,
  type TouchEvent as ReactTouchEvent,
  type WheelEvent as ReactWheelEvent,
} from "react";

import {
  resolveTimelineKeyboardScrollDirection,
  shouldReleaseTimelineLiveFollowForTouch,
  shouldReleaseTimelineLiveFollowForWheel,
  TIMELINE_TOUCH_SLOP_PX,
  type TimelineManualScrollDirection,
} from "../timelineScrollAnchoring";
import { captureTimelineDisclosure } from "../timelineViewport";

export interface UseTimelineScrollGesturesOptions {
  readonly timelineViewportElement: HTMLDivElement | null;
  readonly mountedListRef: RefObject<LegendListRef | null>;
  readonly followEndRef: RefObject<boolean>;
  readonly manualFollowSuppressedRef: RefObject<boolean>;
  readonly disclosureMayResumeFollowRef: RefObject<boolean>;
  readonly previousScrollOffsetRef: RefObject<number | null>;
  readonly userScrollDirectionRef: RefObject<Exclude<
    TimelineManualScrollDirection,
    "stationary"
  > | null>;
  readonly offsetDrivenGestureRef: RefObject<boolean>;
  readonly endRejoinRequestedRef: RefObject<boolean>;
  readonly gestureScrolledTowardEndRef: RefObject<boolean>;
  readonly gestureReachedPhysicalEndRef: RefObject<boolean>;
  readonly touchUpwardTravelSinceEndRef: RefObject<number>;
  readonly touchOlderPendingRef: RefObject<boolean>;
  readonly touchLastScrollTopRef: RefObject<number | null>;
  readonly wheelGestureTravelRef: RefObject<number | null>;
  readonly touchActiveRef: RefObject<boolean>;
  readonly pointerActiveRef: RefObject<boolean>;
  readonly pointerOverScrollbarRef: RefObject<boolean>;
  readonly lastPointerTypeRef: RefObject<string | null>;
  readonly programmaticScrollTopRef: RefObject<number | null>;
  readonly nativeScrollStateRef: RefObject<"inactive" | "scrolling" | "settled">;
  readonly momentumTimerRef: RefObject<ReturnType<typeof globalThis.setTimeout> | null>;
  readonly setUserScrolling: Dispatch<SetStateAction<boolean>>;
  readonly clearNativeScrollFallbackTimer: () => void;
  readonly claimManualNavigation: (
    towardEnd: boolean,
    disclosure?: ReturnType<typeof captureTimelineDisclosure>,
  ) => void;
  readonly endGestureWhenMomentumSettles: () => void;
  readonly schedulePositionReconcile: (restoreSavedOffset: boolean) => void;
}

/**
 * Handles user input gestures that initiate or modify timeline scrolling:
 * wheel, touch, mouse scrollbar/middle-click, keyboard navigation, hover
 * tracking, and disclosure clicks/keypresses.
 */
export function useTimelineScrollGestures(options: UseTimelineScrollGesturesOptions) {
  const {
    timelineViewportElement,
    mountedListRef,
    followEndRef,
    manualFollowSuppressedRef,
    disclosureMayResumeFollowRef,
    previousScrollOffsetRef,
    userScrollDirectionRef,
    offsetDrivenGestureRef,
    endRejoinRequestedRef,
    gestureScrolledTowardEndRef,
    gestureReachedPhysicalEndRef,
    touchUpwardTravelSinceEndRef,
    touchOlderPendingRef,
    touchLastScrollTopRef,
    wheelGestureTravelRef,
    touchActiveRef,
    pointerActiveRef,
    pointerOverScrollbarRef,
    lastPointerTypeRef,
    programmaticScrollTopRef,
    nativeScrollStateRef,
    momentumTimerRef,
    setUserScrolling,
    clearNativeScrollFallbackTimer,
    claimManualNavigation,
    endGestureWhenMomentumSettles,
    schedulePositionReconcile,
  } = options;

  const previousTouchYRef = useRef<number | null>(null);
  // Highest finger position since the last move toward newer content. Travel
  // toward older content is measured from here, so a wobble cannot add up.
  const touchOlderOriginYRef = useRef<number | null>(null);
  const pointerInsideTimelineRef = useRef(false);

  const handleDisclosure = useCallback(
    (event: MouseEvent<HTMLDivElement> | KeyboardEvent<HTMLDivElement>) => {
      if ("key" in event && event.key !== "Enter" && event.key !== " ") return;
      const scroller = mountedListRef.current?.getScrollableNode();
      if (!scroller) return;
      const anchor = captureTimelineDisclosure(scroller, event.target);
      if (!anchor) return;
      const mayResumeFollow =
        disclosureMayResumeFollowRef.current ||
        (followEndRef.current && !manualFollowSuppressedRef.current);
      if (momentumTimerRef.current !== null) {
        globalThis.clearTimeout(momentumTimerRef.current);
        momentumTimerRef.current = null;
      }
      clearNativeScrollFallbackTimer();
      programmaticScrollTopRef.current = null;
      offsetDrivenGestureRef.current = false;
      nativeScrollStateRef.current = "inactive";
      userScrollDirectionRef.current = null;
      gestureScrolledTowardEndRef.current = false;
      gestureReachedPhysicalEndRef.current = false;
      touchUpwardTravelSinceEndRef.current = 0;
      wheelGestureTravelRef.current = null;
      setUserScrolling(false);
      claimManualNavigation(false, anchor);
      disclosureMayResumeFollowRef.current = mayResumeFollow;
      schedulePositionReconcile(false);
    },
    [
      claimManualNavigation,
      clearNativeScrollFallbackTimer,
      disclosureMayResumeFollowRef,
      followEndRef,
      gestureReachedPhysicalEndRef,
      gestureScrolledTowardEndRef,
      manualFollowSuppressedRef,
      momentumTimerRef,
      mountedListRef,
      nativeScrollStateRef,
      offsetDrivenGestureRef,
      programmaticScrollTopRef,
      schedulePositionReconcile,
      setUserScrolling,
      touchUpwardTravelSinceEndRef,
      userScrollDirectionRef,
      wheelGestureTravelRef,
    ],
  );

  const handleWheelNavigation = useCallback(
    (event: ReactWheelEvent<HTMLDivElement>) => {
      if (Number.isFinite(event.deltaY) && event.deltaY !== 0) {
        programmaticScrollTopRef.current = null;
        setUserScrolling(true);
        endGestureWhenMomentumSettles();
        // Lines and pages are only scaled so that a gesture mixing modes
        // still sums in one unit; the sign is what the rejoin reads.
        const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 800 : 1;
        wheelGestureTravelRef.current = (wheelGestureTravelRef.current ?? 0) + event.deltaY * unit;
      }
      if (shouldReleaseTimelineLiveFollowForWheel(event.deltaY)) {
        // Claim the viewport before the first scroll event so a queued
        // streamed-row measurement cannot pull it back to the bottom.
        gestureReachedPhysicalEndRef.current = false;
        touchUpwardTravelSinceEndRef.current = 0;
        claimManualNavigation(false);
        return;
      }
      if (
        (manualFollowSuppressedRef.current || !followEndRef.current) &&
        Number.isFinite(event.deltaY) &&
        event.deltaY > 0
      ) {
        claimManualNavigation(true);
      }
    },
    [
      claimManualNavigation,
      endGestureWhenMomentumSettles,
      followEndRef,
      gestureReachedPhysicalEndRef,
      manualFollowSuppressedRef,
      programmaticScrollTopRef,
      setUserScrolling,
      touchUpwardTravelSinceEndRef,
      wheelGestureTravelRef,
    ],
  );

  const handleTouchStart = useCallback(
    (event: ReactTouchEvent<HTMLDivElement>) => {
      if (momentumTimerRef.current !== null) {
        globalThis.clearTimeout(momentumTimerRef.current);
        momentumTimerRef.current = null;
      }
      clearNativeScrollFallbackTimer();
      programmaticScrollTopRef.current = null;
      lastPointerTypeRef.current = "touch";
      offsetDrivenGestureRef.current = false;
      nativeScrollStateRef.current = "inactive";
      userScrollDirectionRef.current = null;
      endRejoinRequestedRef.current = false;
      gestureScrolledTowardEndRef.current = false;
      gestureReachedPhysicalEndRef.current = false;
      touchUpwardTravelSinceEndRef.current = 0;
      wheelGestureTravelRef.current = null;
      touchActiveRef.current = true;
      setUserScrolling(true);
      previousTouchYRef.current = event.touches[0]?.clientY ?? null;
      touchOlderOriginYRef.current = previousTouchYRef.current;
      touchOlderPendingRef.current = false;
      const scrollTop = mountedListRef.current?.getScrollableNode()?.scrollTop;
      touchLastScrollTopRef.current =
        typeof scrollTop === "number" && Number.isFinite(scrollTop) ? scrollTop : null;
    },
    [
      clearNativeScrollFallbackTimer,
      endRejoinRequestedRef,
      gestureReachedPhysicalEndRef,
      gestureScrolledTowardEndRef,
      lastPointerTypeRef,
      momentumTimerRef,
      mountedListRef,
      nativeScrollStateRef,
      offsetDrivenGestureRef,
      programmaticScrollTopRef,
      setUserScrolling,
      touchActiveRef,
      touchLastScrollTopRef,
      touchOlderPendingRef,
      touchUpwardTravelSinceEndRef,
      userScrollDirectionRef,
      wheelGestureTravelRef,
    ],
  );

  const handleTouchMove = useCallback(
    (event: ReactTouchEvent<HTMLDivElement>) => {
      const currentTouchY = event.touches[0]?.clientY ?? null;
      const previousTouchY = previousTouchYRef.current;
      previousTouchYRef.current = currentTouchY;
      if (shouldReleaseTimelineLiveFollowForTouch(previousTouchY, currentTouchY)) {
        if (
          gestureReachedPhysicalEndRef.current &&
          previousTouchY !== null &&
          currentTouchY !== null
        ) {
          touchUpwardTravelSinceEndRef.current += currentTouchY - previousTouchY;
          if (touchUpwardTravelSinceEndRef.current > TIMELINE_TOUCH_SLOP_PX) {
            gestureReachedPhysicalEndRef.current = false;
          }
        }
        const originY = touchOlderOriginYRef.current ?? previousTouchY;
        if (
          currentTouchY !== null &&
          originY !== null &&
          currentTouchY - originY > TIMELINE_TOUCH_SLOP_PX
        ) {
          touchOlderPendingRef.current = false;
          claimManualNavigation(false);
        } else {
          touchOlderPendingRef.current = true;
        }
        return;
      }
      if (
        previousTouchY !== null &&
        currentTouchY !== null &&
        Number.isFinite(previousTouchY) &&
        Number.isFinite(currentTouchY) &&
        currentTouchY < previousTouchY
      ) {
        touchOlderOriginYRef.current = currentTouchY;
        touchOlderPendingRef.current = false;
        touchUpwardTravelSinceEndRef.current = 0;
        if (manualFollowSuppressedRef.current || !followEndRef.current) {
          claimManualNavigation(true);
        }
      }
    },
    [
      claimManualNavigation,
      followEndRef,
      gestureReachedPhysicalEndRef,
      manualFollowSuppressedRef,
      touchOlderPendingRef,
      touchUpwardTravelSinceEndRef,
    ],
  );

  const handleTouchEnd = useCallback(
    (event?: {
      readonly touches?: { readonly length: number };
      readonly changedTouches?: ArrayLike<{ readonly clientY: number }>;
    }) => {
      if (!touchActiveRef.current || (event?.touches?.length ?? 0) > 0) return;
      touchActiveRef.current = false;
      const startY = previousTouchYRef.current;
      previousTouchYRef.current = null;
      touchOlderOriginYRef.current = null;
      touchOlderPendingRef.current = false;
      touchLastScrollTopRef.current = null;
      const endY = event?.changedTouches?.[0]?.clientY;
      // Native scrolling can take over after touchstart without a touchmove.
      // Use the release coordinate to confirm movement rather than trusting
      // a layout-driven scroll event while the finger is resting.
      if (userScrollDirectionRef.current === null && startY !== null && endY !== undefined) {
        const delta = endY - startY;
        if (
          delta > TIMELINE_TOUCH_SLOP_PX ||
          (delta < -TIMELINE_TOUCH_SLOP_PX &&
            (manualFollowSuppressedRef.current || !followEndRef.current))
        ) {
          claimManualNavigation(delta < 0);
        }
      }
      endGestureWhenMomentumSettles();
    },
    [
      claimManualNavigation,
      endGestureWhenMomentumSettles,
      followEndRef,
      manualFollowSuppressedRef,
      touchActiveRef,
      touchLastScrollTopRef,
      touchOlderPendingRef,
      userScrollDirectionRef,
    ],
  );

  useEffect(() => {
    // A virtualized row can disappear before release, so its touchend may be
    // retargeted outside this scroller. Only finish contact this timeline owns.
    const target = timelineViewportElement?.ownerDocument.defaultView ?? window;
    target.addEventListener("touchend", handleTouchEnd, { capture: true, passive: true });
    target.addEventListener("touchcancel", handleTouchEnd, { capture: true, passive: true });
    return () => {
      target.removeEventListener("touchend", handleTouchEnd, true);
      target.removeEventListener("touchcancel", handleTouchEnd, true);
    };
  }, [handleTouchEnd, timelineViewportElement]);

  const beginMouseScrollGesture = useCallback(() => {
    if (momentumTimerRef.current !== null) {
      globalThis.clearTimeout(momentumTimerRef.current);
      momentumTimerRef.current = null;
    }
    clearNativeScrollFallbackTimer();
    programmaticScrollTopRef.current = null;
    userScrollDirectionRef.current = null;
    endRejoinRequestedRef.current = false;
    gestureScrolledTowardEndRef.current = false;
    gestureReachedPhysicalEndRef.current = false;
    touchUpwardTravelSinceEndRef.current = 0;
    wheelGestureTravelRef.current = null;
    nativeScrollStateRef.current = "inactive";
    // Scrollbar and middle-button paths do not expose a direction until the
    // native scroll event. Snapshot the pre-gesture position here so that
    // first event can be classified even immediately after a route reset.
    const scrollTop = mountedListRef.current?.getState?.().scroll;
    previousScrollOffsetRef.current =
      typeof scrollTop === "number" && Number.isFinite(scrollTop) ? scrollTop : null;
    pointerActiveRef.current = true;
    offsetDrivenGestureRef.current = true;
    setUserScrolling(true);
  }, [
    clearNativeScrollFallbackTimer,
    endRejoinRequestedRef,
    gestureReachedPhysicalEndRef,
    gestureScrolledTowardEndRef,
    momentumTimerRef,
    mountedListRef,
    nativeScrollStateRef,
    offsetDrivenGestureRef,
    pointerActiveRef,
    previousScrollOffsetRef,
    programmaticScrollTopRef,
    setUserScrolling,
    touchUpwardTravelSinceEndRef,
    userScrollDirectionRef,
    wheelGestureTravelRef,
  ]);

  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      lastPointerTypeRef.current = event.pointerType;
      // Touch has its own higher-fidelity direction tracking. For a mouse, only
      // the native scrollbar surface or middle-button autoscroll should mint a
      // scroll-intent token; an ordinary click inside a message is not a scroll.
      if (
        event.pointerType === "mouse" &&
        (event.button === 1 || event.target === event.currentTarget)
      ) {
        beginMouseScrollGesture();
      }
    },
    [beginMouseScrollGesture, lastPointerTypeRef],
  );

  const handleMouseDown = useCallback(
    (event: MouseEvent<HTMLDivElement>) => {
      // Chromium suppresses pointerdown on native scrollbars while still
      // delivering mousedown on non-overlay scrollbars. Guard against double
      // handling when pointerdown or touch already claimed the press.
      if (
        !touchActiveRef.current &&
        !pointerActiveRef.current &&
        lastPointerTypeRef.current !== "touch" &&
        (event.button === 1 || event.target === event.currentTarget)
      ) {
        beginMouseScrollGesture();
      }
    },
    [beginMouseScrollGesture, lastPointerTypeRef, pointerActiveRef, touchActiveRef],
  );

  const handlePointerEnd = useCallback(() => {
    if (!pointerInsideTimelineRef.current) {
      pointerOverScrollbarRef.current = false;
    }
    if (!pointerActiveRef.current) return;
    pointerActiveRef.current = false;
    endGestureWhenMomentumSettles();
  }, [endGestureWhenMomentumSettles, pointerActiveRef, pointerOverScrollbarRef]);

  useEffect(() => {
    window.addEventListener("pointerup", handlePointerEnd, true);
    window.addEventListener("pointercancel", handlePointerEnd, true);
    window.addEventListener("mouseup", handlePointerEnd, true);
    return () => {
      window.removeEventListener("pointerup", handlePointerEnd, true);
      window.removeEventListener("pointercancel", handlePointerEnd, true);
      window.removeEventListener("mouseup", handlePointerEnd, true);
    };
  }, [handlePointerEnd]);

  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target;
      if (
        target instanceof Element &&
        target.closest(
          "input, textarea, select, button, [role='button'], a[href], [contenteditable='true'], [role='dialog']",
        )
      ) {
        return;
      }
      const targetBelongsToTimeline =
        target instanceof Node && timelineViewportElement?.contains(target);
      // A body/document/window target has no more specific keyboard owner, so
      // hover may select the timeline. An explicit external target always wins
      // over hover (for example, another focusable scroll surface).
      const targetAllowsHoverFallback =
        target === window ||
        target === document ||
        target === document.body ||
        target === document.documentElement;
      const keyboardBelongsToTimeline =
        targetBelongsToTimeline || (targetAllowsHoverFallback && pointerInsideTimelineRef.current);
      if (!keyboardBelongsToTimeline) return;
      const direction = resolveTimelineKeyboardScrollDirection({
        key: event.key,
        shiftKey: event.shiftKey,
      });
      if (direction === null) return;
      programmaticScrollTopRef.current = null;
      setUserScrolling(true);
      endGestureWhenMomentumSettles();
      if (direction === "older") {
        gestureReachedPhysicalEndRef.current = false;
        touchUpwardTravelSinceEndRef.current = 0;
        claimManualNavigation(false);
      } else if (manualFollowSuppressedRef.current || !followEndRef.current) {
        claimManualNavigation(true);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [
    claimManualNavigation,
    endGestureWhenMomentumSettles,
    followEndRef,
    gestureReachedPhysicalEndRef,
    manualFollowSuppressedRef,
    programmaticScrollTopRef,
    setUserScrolling,
    timelineViewportElement,
    touchUpwardTravelSinceEndRef,
  ]);

  const handleViewportPointerEnter = useCallback(() => {
    pointerInsideTimelineRef.current = true;
  }, []);

  const handleViewportPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      lastPointerTypeRef.current = event.pointerType;
      if (event.pointerType !== "mouse") {
        pointerOverScrollbarRef.current = false;
        return;
      }
      const scroller = mountedListRef.current?.getScrollableNode();
      if (!scroller) return;
      const rect = scroller.getBoundingClientRect();
      const stripWidth = Math.max(18, scroller.offsetWidth - scroller.clientWidth);
      const overScrollbar =
        event.clientX >= rect.right - stripWidth && event.clientX <= rect.right + 2;
      if (overScrollbar || (event.buttons & 1) === 0 || !offsetDrivenGestureRef.current) {
        pointerOverScrollbarRef.current = overScrollbar;
      }
    },
    [lastPointerTypeRef, mountedListRef, offsetDrivenGestureRef, pointerOverScrollbarRef],
  );

  const handleViewportPointerLeave = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      pointerInsideTimelineRef.current = false;
      if ((event.buttons & 1) === 0 || !offsetDrivenGestureRef.current) {
        pointerOverScrollbarRef.current = false;
      }
    },
    [offsetDrivenGestureRef, pointerOverScrollbarRef],
  );

  return {
    handleDisclosure,
    handleWheelNavigation,
    handleTouchStart,
    handleTouchMove,
    handleTouchEnd,
    handlePointerDown,
    handleMouseDown,
    handlePointerEnd,
    handleViewportPointerEnter,
    handleViewportPointerMove,
    handleViewportPointerLeave,
  };
}
