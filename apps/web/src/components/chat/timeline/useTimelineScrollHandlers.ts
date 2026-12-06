import { type LegendListRef } from "@legendapp/list/react";
import { useCallback, useEffect, type Dispatch, type RefObject, type SetStateAction } from "react";

import { resolveTimelineIsExactlyAtEnd, type TimelineMinimapItem } from "../MessagesTimeline.logic";
import {
  resolveTimelineManualScrollDirection,
  shouldClearOlderNavigationIntent,
  shouldCommitTimelineOlderNavigation,
  shouldRejoinTimelineEnd,
  TIMELINE_END_REJOIN_PX,
  TIMELINE_PHYSICAL_END_EPSILON_PX,
  type TimelineManualScrollDirection,
} from "../timelineScrollAnchoring";
import {
  captureTimelineDisclosure,
  captureTimelineReadingAnchor,
  isTimelineReadingAnchorLayoutStable,
  timelineDistanceFromEnd,
} from "../timelineViewport";
import { resolveTimelineRowHeight, resolveTimelineRowTop } from "./timelineContexts";

export interface UseTimelineScrollHandlersOptions {
  readonly timelineViewportElement: HTMLDivElement | null;
  readonly mountedListRef: RefObject<LegendListRef | null>;
  readonly followEndRef: RefObject<boolean>;
  readonly manualFollowSuppressedRef: RefObject<boolean>;
  readonly olderNavigationIntentRef: RefObject<boolean>;
  readonly readingAnchorRef: RefObject<ReturnType<typeof captureTimelineReadingAnchor>>;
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
  readonly pointerOverScrollbarRef: RefObject<boolean>;
  readonly programmaticScrollTopRef: RefObject<number | null>;
  readonly nativeScrollStateRef: RefObject<"inactive" | "scrolling" | "settled">;
  readonly momentumTimerRef: RefObject<ReturnType<typeof globalThis.setTimeout> | null>;
  readonly reconcilePositionRef: RefObject<
    (restoreSavedOffset?: boolean, allowDisclosureEndRejoin?: boolean) => void
  >;
  readonly minimapItems: ReadonlyArray<TimelineMinimapItem>;
  readonly minimapStripMap: Map<string, HTMLSpanElement>;
  readonly setUserScrolling: Dispatch<SetStateAction<boolean>>;
  readonly onIsAtEndChange: (isAtEnd: boolean) => void;
  readonly onScrollStateChange: (state: {
    readonly scrollOffset: number;
    readonly isAtEnd: boolean | undefined;
  }) => void;
  readonly claimManualNavigation: (
    towardEnd: boolean,
    disclosure?: ReturnType<typeof captureTimelineDisclosure>,
  ) => void;
  readonly userGestureActive: () => boolean;
  readonly settleUserGesture: () => void;
  readonly clearNativeScrollFallbackTimer: () => void;
  readonly scheduleNativeScrollEndFallback: () => void;
  readonly endGestureWhenMomentumSettles: () => void;
  readonly schedulePositionReconcile: (restoreSavedOffset: boolean) => void;
}

/**
 * Handles timeline scroll events, scrollbar drag adoption, native scrollend
 * tracking, and minimap in-view strip synchronization.
 */
export function useTimelineScrollHandlers(options: UseTimelineScrollHandlersOptions) {
  const {
    timelineViewportElement,
    mountedListRef,
    followEndRef,
    manualFollowSuppressedRef,
    olderNavigationIntentRef,
    readingAnchorRef,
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
    pointerOverScrollbarRef,
    programmaticScrollTopRef,
    nativeScrollStateRef,
    momentumTimerRef,
    reconcilePositionRef,
    minimapItems,
    minimapStripMap,
    setUserScrolling,
    onIsAtEndChange,
    onScrollStateChange,
    claimManualNavigation,
    userGestureActive,
    settleUserGesture,
    clearNativeScrollFallbackTimer,
    scheduleNativeScrollEndFallback,
    endGestureWhenMomentumSettles,
    schedulePositionReconcile,
  } = options;

  const handleScroll = useCallback(
    (fromScrollEvent = false, forceFollowEnd = false) => {
      // Still gliding: push the settle deadline out so the gesture stays open
      // for as long as the list is actually moving.
      if (fromScrollEvent && momentumTimerRef.current !== null) {
        endGestureWhenMomentumSettles();
      }
      const state = mountedListRef.current?.getState?.();
      if (!state) {
        return;
      }
      if (fromScrollEvent && touchActiveRef.current) {
        const scrollerTop = mountedListRef.current?.getScrollableNode()?.scrollTop;
        const lastTop = touchLastScrollTopRef.current;
        if (typeof scrollerTop === "number" && Number.isFinite(scrollerTop)) {
          if (touchOlderPendingRef.current && lastTop !== null && scrollerTop < lastTop - 0.5) {
            touchOlderPendingRef.current = false;
            claimManualNavigation(false);
          }
          touchLastScrollTopRef.current = scrollerTop;
        }
      }

      const listIsAtEnd = resolveTimelineIsExactlyAtEnd(state);
      const scrollTop = state.scroll ?? 0;
      const scrollDirection = resolveTimelineManualScrollDirection(
        previousScrollOffsetRef.current,
        scrollTop,
      );
      if (Number.isFinite(scrollTop)) {
        previousScrollOffsetRef.current = scrollTop;
      }

      // Offset direction is only trusted for scrollbar and middle-button
      // gestures, which expose no direction before the list moves. Wheel,
      // touch and keys claim from the input itself. Layout moves this offset
      // too, for example content shrinking under the bottom during a downward
      // scroll, and that must never read as the person scrolling up.
      const hasUserGesture = fromScrollEvent && userGestureActive();
      if (hasUserGesture && offsetDrivenGestureRef.current) {
        if (scrollDirection === "older" && listIsAtEnd !== true) {
          claimManualNavigation(false);
        } else if (
          scrollDirection === "newer" &&
          (manualFollowSuppressedRef.current || !followEndRef.current)
        ) {
          claimManualNavigation(true);
        }
      }

      const scroller = mountedListRef.current?.getScrollableNode();
      const distanceFromEnd = scroller ? timelineDistanceFromEnd(scroller) : null;
      const atPhysicalEnd =
        scroller !== undefined &&
        scroller !== null &&
        scroller.clientHeight > 0 &&
        Number.isFinite(scroller.clientHeight) &&
        Number.isFinite(scroller.scrollHeight) &&
        Number.isFinite(scroller.scrollTop) &&
        distanceFromEnd !== null &&
        Number.isFinite(distanceFromEnd) &&
        distanceFromEnd <= TIMELINE_PHYSICAL_END_EPSILON_PX;
      if (hasUserGesture && userScrollDirectionRef.current !== null) {
        if (
          scrollDirection === "newer" ||
          (userScrollDirectionRef.current === "newer" &&
            (listIsAtEnd === true ||
              (distanceFromEnd !== null && distanceFromEnd <= TIMELINE_END_REJOIN_PX)))
        ) {
          gestureScrolledTowardEndRef.current = true;
          if (atPhysicalEnd) {
            gestureReachedPhysicalEndRef.current = true;
            touchUpwardTravelSinceEndRef.current = 0;
          }
        } else if (
          scrollDirection === "older" &&
          (distanceFromEnd === null || distanceFromEnd > TIMELINE_PHYSICAL_END_EPSILON_PX)
        ) {
          gestureScrolledTowardEndRef.current = false;
          gestureReachedPhysicalEndRef.current = false;
          touchUpwardTravelSinceEndRef.current = 0;
        }
      }
      if (
        hasUserGesture &&
        (manualFollowSuppressedRef.current || !followEndRef.current) &&
        shouldRejoinTimelineEnd({
          direction: userScrollDirectionRef.current,
          isAtEnd: listIsAtEnd,
          distanceFromEnd,
        })
      ) {
        endRejoinRequestedRef.current = true;
      }

      // Returning true changes the parent's followEnd prop and clears gesture
      // ownership. While detached, only deliberate navigation can resume
      // following. Layout shrink or a native offset jump can also report end.
      const isAtEnd = forceFollowEnd
        ? listIsAtEnd
        : manualFollowSuppressedRef.current || !followEndRef.current
          ? false
          : listIsAtEnd;
      if (isAtEnd !== undefined) {
        if (
          shouldCommitTimelineOlderNavigation({
            olderNavigationIntent: olderNavigationIntentRef.current,
            isAtEnd,
          }) &&
          !manualFollowSuppressedRef.current
        ) {
          claimManualNavigation(false);
        } else if (
          shouldClearOlderNavigationIntent({
            isAtEnd,
            userGestureActive: userGestureActive(),
            manualFollowSuppressed: manualFollowSuppressedRef.current,
          })
        ) {
          olderNavigationIntentRef.current = false;
        }
        onIsAtEndChange(isAtEnd);
      }

      if (Number.isFinite(scrollTop)) {
        onScrollStateChange({
          scrollOffset: Math.max(
            0,
            isAtEnd === false && !hasUserGesture ? (scroller?.scrollTop ?? scrollTop) : scrollTop,
          ),
          isAtEnd,
        });
      }
      if (minimapItems.length === 0) {
        return;
      }

      const scrollBottom = scrollTop + (state.scrollLength ?? 0);

      for (const item of minimapItems) {
        const strip = minimapStripMap.get(item.id);
        if (!strip) {
          continue;
        }

        const rowTop = resolveTimelineRowTop(state, item.rowIndex);
        const rowHeight = resolveTimelineRowHeight(state, item.rowIndex);
        const inView =
          rowTop !== null &&
          rowTop < scrollBottom &&
          rowTop + Math.max(1, rowHeight ?? 1) > scrollTop;

        const nextInView = inView ? "true" : "false";
        if (strip.dataset.inView !== nextInView) strip.dataset.inView = nextInView;
      }
    },
    [
      claimManualNavigation,
      endGestureWhenMomentumSettles,
      endRejoinRequestedRef,
      followEndRef,
      gestureReachedPhysicalEndRef,
      gestureScrolledTowardEndRef,
      manualFollowSuppressedRef,
      minimapItems,
      minimapStripMap,
      momentumTimerRef,
      mountedListRef,
      offsetDrivenGestureRef,
      olderNavigationIntentRef,
      onIsAtEndChange,
      onScrollStateChange,
      previousScrollOffsetRef,
      touchActiveRef,
      touchLastScrollTopRef,
      touchOlderPendingRef,
      touchUpwardTravelSinceEndRef,
      userGestureActive,
      userScrollDirectionRef,
    ],
  );

  const claimScrollbarDragIfEligible = useCallback(() => {
    if (!pointerOverScrollbarRef.current) return false;
    const list = mountedListRef.current;
    const scroller = list?.getScrollableNode();
    if (!list || !scroller) return false;
    const listState = list.getState?.();
    if (listState?.isProgrammaticScrollActive) return false;
    const currentTop = scroller.scrollTop;
    const previousOffset = previousScrollOffsetRef.current;
    if (
      previousOffset === null ||
      !Number.isFinite(currentTop) ||
      Math.abs(currentTop - previousOffset) <= 0.5
    ) {
      return false;
    }
    if (
      programmaticScrollTopRef.current !== null &&
      Math.abs(currentTop - programmaticScrollTopRef.current) <= 1
    ) {
      return false;
    }
    const distanceFromEnd = timelineDistanceFromEnd(scroller);
    const atPhysicalEnd =
      scroller.clientHeight > 0 &&
      Number.isFinite(distanceFromEnd) &&
      distanceFromEnd <= TIMELINE_PHYSICAL_END_EPSILON_PX;
    // Content shrinking at the bottom clamps scrollTop toward 0 while keeping
    // distanceFromEnd at 0; never mistake that clamp for an upward drag.
    if (currentTop < previousOffset && atPhysicalEnd) {
      return false;
    }
    // While actively following the live end, only an upward drag away from the
    // end can initiate manual scrollbar scrolling.
    if (followEndRef.current && !manualFollowSuppressedRef.current && atPhysicalEnd) {
      return false;
    }
    const anchor = readingAnchorRef.current;
    if (
      anchor &&
      !isTimelineReadingAnchorLayoutStable(scroller, anchor, listState?.positionByKey)
    ) {
      return false;
    }
    programmaticScrollTopRef.current = null;
    offsetDrivenGestureRef.current = true;
    setUserScrolling(true);
    endGestureWhenMomentumSettles();
    return true;
  }, [
    endGestureWhenMomentumSettles,
    followEndRef,
    manualFollowSuppressedRef,
    mountedListRef,
    offsetDrivenGestureRef,
    pointerOverScrollbarRef,
    previousScrollOffsetRef,
    programmaticScrollTopRef,
    readingAnchorRef,
    setUserScrolling,
  ]);

  const handleNativeScroll = useCallback(() => {
    if (userGestureActive() || claimScrollbarDragIfEligible()) {
      handleScroll(true);
    } else {
      const list = mountedListRef.current;
      const scroller = list?.getScrollableNode();
      const listState = list?.getState?.();
      const matchedProgrammaticWrite =
        scroller !== undefined &&
        scroller !== null &&
        programmaticScrollTopRef.current !== null &&
        Math.abs(scroller.scrollTop - programmaticScrollTopRef.current) <= 1;
      if (matchedProgrammaticWrite) {
        programmaticScrollTopRef.current = null;
      }
      const anchor = readingAnchorRef.current;
      if (anchor) {
        const distanceFromEnd = scroller ? timelineDistanceFromEnd(scroller) : null;
        const clampedAtBottom =
          scroller !== undefined &&
          scroller !== null &&
          scroller.scrollTop < anchor.scrollTopAtCapture &&
          scroller.clientHeight > 0 &&
          distanceFromEnd !== null &&
          Number.isFinite(distanceFromEnd) &&
          distanceFromEnd <= TIMELINE_PHYSICAL_END_EPSILON_PX;
        // If the anchored row's document position did not shift, scrollTop
        // moved natively (e.g. catching a decelerating iOS momentum scroll
        // where WebKit swallows touchstart, or scrolling after a fallback
        // timer). Never snap back to the stale anchor; adopt the scroll as
        // user input instead.
        const movedWithoutLayoutShift =
          scroller !== undefined &&
          scroller !== null &&
          !matchedProgrammaticWrite &&
          !listState?.isProgrammaticScrollActive &&
          !clampedAtBottom &&
          Math.abs(scroller.scrollTop - anchor.scrollTopAtCapture) > 1 &&
          isTimelineReadingAnchorLayoutStable(scroller, anchor, listState?.positionByKey);
        if (movedWithoutLayoutShift) {
          programmaticScrollTopRef.current = null;
          readingAnchorRef.current = null;
          offsetDrivenGestureRef.current = true;
          setUserScrolling(true);
          endGestureWhenMomentumSettles();
          handleScroll(true);
        } else {
          reconcilePositionRef.current();
        }
      } else {
        schedulePositionReconcile(false);
      }
    }
  }, [
    claimScrollbarDragIfEligible,
    endGestureWhenMomentumSettles,
    handleScroll,
    mountedListRef,
    offsetDrivenGestureRef,
    programmaticScrollTopRef,
    readingAnchorRef,
    reconcilePositionRef,
    schedulePositionReconcile,
    setUserScrolling,
    userGestureActive,
  ]);

  useEffect(() => {
    const scroller = mountedListRef.current?.getScrollableNode();
    if (!scroller || !("onscrollend" in scroller)) return;
    // Observe native events before relying on LegendList's coalesced callback:
    // its final callback can run after the browser has already sent scrollend.
    const onScroll = () => {
      if (userGestureActive() || claimScrollbarDragIfEligible()) {
        nativeScrollStateRef.current = "scrolling";
        scheduleNativeScrollEndFallback();
      }
    };
    const onScrollEnd = () => {
      if (nativeScrollStateRef.current !== "scrolling") {
        schedulePositionReconcile(false);
        return;
      }
      clearNativeScrollFallbackTimer();
      nativeScrollStateRef.current = "settled";
      // Chromium also sends scrollend when an offset write finishes, such as
      // the list correcting a row measured above the viewport mid-wheel. A
      // wheel gesture ends when its input goes quiet instead: the quiet timer
      // settles it, and further movement marks the scroll as live again.
      if (wheelGestureTravelRef.current !== null && momentumTimerRef.current !== null) return;
      settleUserGesture();
    };
    scroller.addEventListener("scroll", onScroll, { passive: true });
    scroller.addEventListener("scrollend", onScrollEnd, { passive: true });
    return () => {
      scroller.removeEventListener("scroll", onScroll);
      scroller.removeEventListener("scrollend", onScrollEnd);
    };
  }, [
    claimScrollbarDragIfEligible,
    clearNativeScrollFallbackTimer,
    momentumTimerRef,
    mountedListRef,
    nativeScrollStateRef,
    scheduleNativeScrollEndFallback,
    schedulePositionReconcile,
    settleUserGesture,
    timelineViewportElement,
    userGestureActive,
    wheelGestureTravelRef,
  ]);

  return {
    handleScroll,
    handleNativeScroll,
  };
}
