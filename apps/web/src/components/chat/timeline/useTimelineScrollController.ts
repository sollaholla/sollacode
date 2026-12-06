import { type LegendListRef } from "@legendapp/list/react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { flushSync } from "react-dom";

import {
  resolveTimelineIsExactlyAtEnd,
  resolveTimelineMinimapHasPersistentGutter,
  resolveTimelineMinimapHitStripWidth,
  type MessagesTimelineRow,
  type TimelineMinimapItem,
} from "../MessagesTimeline.logic";
import {
  resolveTimelineManualScrollDirection,
  shouldClearOlderNavigationIntent,
  shouldCommitTimelineOlderNavigation,
  shouldRejoinTimelineEnd,
  shouldSnapTimelineToEndOnResize,
  TIMELINE_END_REJOIN_PX,
  TIMELINE_MOMENTUM_SETTLE_MS,
  TIMELINE_NATIVE_SCROLL_END_FALLBACK_MS,
  TIMELINE_PHYSICAL_END_EPSILON_PX,
  type TimelineManualScrollDirection,
} from "../timelineScrollAnchoring";
import {
  installTimelineScrollDiagnostics,
  isTimelineScrollDiagnosticsEnabled,
  withTimelineScrollWriter,
} from "../timelineScrollDiagnostics";
import {
  captureTimelineDisclosure,
  captureTimelineReadingAnchor,
  followTimelineEnd,
  isTimelineReadingAnchorLayoutStable,
  restoreTimelineDisclosure,
  restoreTimelineReadingAnchor,
  timelineDisclosureMeasurementsMatch,
  timelineDistanceFromEnd,
  timelineEndOffset,
} from "../timelineViewport";
import { resolveTimelineRowHeight, resolveTimelineRowTop } from "./timelineContexts";
import { useTimelineInitialSettle } from "./useTimelineInitialSettle";
import { useTimelineScrollGestures } from "./useTimelineScrollGestures";

export interface UseTimelineScrollControllerOptions {
  readonly listRef: RefObject<LegendListRef | null>;
  readonly rows: ReadonlyArray<MessagesTimelineRow>;
  readonly minimapItems: ReadonlyArray<TimelineMinimapItem>;
  readonly minimapStripMap: Map<string, HTMLSpanElement>;
  readonly routeThreadKey: string;
  readonly isWorking: boolean;
  readonly followEnd: boolean;
  readonly initialScrollOffset: number | null;
  readonly hasOlderHistory: boolean;
  readonly olderHistoryLoading: boolean;
  readonly onLoadOlderHistory: (() => void) | undefined;
  readonly onIsAtEndChange: (isAtEnd: boolean) => void;
  readonly onManualNavigation: (towardEnd?: boolean) => void;
  readonly onScrollStateChange: (state: {
    readonly scrollOffset: number;
    readonly isAtEnd: boolean | undefined;
  }) => void;
  readonly canSettleInitialLoad: boolean;
  readonly onInitialSettle: (() => void) | undefined;
}

/**
 * Owns MessagesTimeline's virtualized scroll anchoring, live-end following,
 * disclosure & reading-anchor reconciliation, ResizeObserver/MutationObserver
 * listeners, native scrollend handling, initial-load settlement, gesture
 * ownership, and minimap viewport sync.
 */
export function useTimelineScrollController(options: UseTimelineScrollControllerOptions) {
  const {
    listRef,
    rows,
    minimapItems,
    minimapStripMap,
    routeThreadKey,
    isWorking,
    followEnd,
    initialScrollOffset,
    hasOlderHistory,
    olderHistoryLoading,
    onLoadOlderHistory,
    onIsAtEndChange,
    onManualNavigation,
    onScrollStateChange,
    canSettleInitialLoad,
    onInitialSettle,
  } = options;

  const [timelineViewportElement, setTimelineViewportElement] = useState<HTMLDivElement | null>(
    null,
  );
  const [minimapHasPersistentGutter, setMinimapHasPersistentGutter] = useState(false);
  const [minimapHitStripWidth, setMinimapHitStripWidth] = useState(0);
  const mountedListRef = useRef<LegendListRef | null>(null);
  const attachListRef = useCallback(
    (nextList: LegendListRef | null) => {
      const previousList = mountedListRef.current;
      mountedListRef.current = nextList;
      if (nextList !== null || listRef.current === previousList) {
        listRef.current = nextList;
      }
    },
    [listRef],
  );
  const olderNavigationIntentRef = useRef(false);
  const [manualFollowSuppressed, setManualFollowSuppressed] = useState(false);
  const disclosureAnchorRef = useRef<ReturnType<typeof captureTimelineDisclosure>>(null);
  const readingAnchorRef = useRef<ReturnType<typeof captureTimelineReadingAnchor>>(null);
  const initialOffsetHandledRef = useRef(false);
  const disclosureMayResumeFollowRef = useRef(false);
  const disclosureLayoutPendingRef = useRef(false);
  const disclosureMeasurementRetryCountRef = useRef(0);
  const [disclosureAnchored, setDisclosureAnchored] = useState(false);
  // The ref fences already-scheduled work in the input event itself; state
  // updates the virtualizer's ownership before the next measurement.
  const manualFollowSuppressedRef = useRef(false);
  const followEndRef = useRef(followEnd);
  useLayoutEffect(() => {
    followEndRef.current = followEnd;
  }, [followEnd]);
  const previousScrollOffsetRef = useRef<number | null>(null);
  // The direction of the person's own scrolling in the current gesture, taken
  // from the wheel, touch or key that caused it. Offset changes only count for
  // scrollbar and middle-button gestures, which report no direction until the
  // list moves; layout also moves the offset, and that is never the person.
  const userScrollDirectionRef = useRef<Exclude<
    TimelineManualScrollDirection,
    "stationary"
  > | null>(null);
  const offsetDrivenGestureRef = useRef(false);
  // Remember reaching the live edge while output is still growing. Rejoining
  // waits for the gesture to settle, but the moving end must not outrun it.
  const endRejoinRequestedRef = useRef(false);
  // Track whether this gesture actually moved toward or pressed into the bottom
  // without subsequently scrolling away, so tiny thumb-lift recoil at the
  // physical bottom still rejoins even on browsers without native `scrollend`.
  const gestureScrolledTowardEndRef = useRef(false);
  // Remember hitting the physical bottom during a downward gesture so streamed
  // growth during the settle delay + a 1-2px lift recoil cannot strand the user.
  const gestureReachedPhysicalEndRef = useRef(false);
  const touchUpwardTravelSinceEndRef = useRef(0);
  // A finger that drifted toward older content by less than the touch slop.
  // It counts as leaving the end only if the list actually moves with it; a
  // tap or a resting thumb wobbles a pixel without scrolling anything.
  const touchOlderPendingRef = useRef(false);
  const touchLastScrollTopRef = useRef<number | null>(null);
  // Net wheel travel of the current gesture in pixels (positive toward newer
  // content), or null when no wheel moved it. Only a wheel gesture that went
  // toward the end on balance may rejoin near it: a trackpad lifts off with a
  // pixel or two of reverse travel, which must not undo a short scroll up.
  const wheelGestureTravelRef = useRef<number | null>(null);
  // Touch and pointer contact are kept separate from the momentum timer so a
  // stationary finger or held scrollbar thumb cannot settle early.
  const touchActiveRef = useRef(false);
  // Mirrors "a person is scrolling right now" for the list props. While they
  // are, LegendList owns size corrections (it shifts rows instead of writing
  // the scroll offset under a finger, which WebKit would fight); at rest the
  // saved reading anchor owns them. One owner at a time: with neither, every
  // row measured above the viewport during a drag jolted the page.
  const [userScrolling, setUserScrolling] = useState(false);
  const pointerActiveRef = useRef(false);
  const pointerOverScrollbarRef = useRef(false);
  const lastPointerTypeRef = useRef<string | null>(null);
  const programmaticScrollTopRef = useRef<number | null>(null);
  const nativeScrollStateRef = useRef<"inactive" | "scrolling" | "settled">("inactive");
  /** Pending timer that ends the gesture once momentum scrolling stops. */
  const momentumTimerRef = useRef<ReturnType<typeof globalThis.setTimeout> | null>(null);
  /** Failsafe timer so a dropped native `scrollend` never deadlocks bottom rejoin. */
  const nativeScrollFallbackTimerRef = useRef<ReturnType<typeof globalThis.setTimeout> | null>(
    null,
  );
  const clearNativeScrollFallbackTimer = useCallback(() => {
    if (nativeScrollFallbackTimerRef.current !== null) {
      globalThis.clearTimeout(nativeScrollFallbackTimerRef.current);
      nativeScrollFallbackTimerRef.current = null;
    }
  }, []);
  const positionReconcileFramesRef = useRef<{
    first: number | null;
    restoreSavedOffset: boolean | null;
  }>({ first: null, restoreSavedOffset: null });
  const pendingPositionReconcileRef = useRef<boolean | null>(null);
  const flushDeferredPositionReconcileRef = useRef<() => void>(() => {});
  const reconcilePositionRef = useRef<
    (restoreSavedOffset?: boolean, allowDisclosureEndRejoin?: boolean) => void
  >(() => {});
  const schedulePositionReconcile = useCallback((restoreSavedOffset: boolean) => {
    const frames = positionReconcileFramesRef.current;
    frames.restoreSavedOffset = restoreSavedOffset || frames.restoreSavedOffset === true;
    // Coalesce measurements without cancelling the pending frame. Repeated
    // streamed chunks must not postpone reconciliation indefinitely.
    if (frames.first !== null) return;
    frames.first = requestAnimationFrame(() => {
      frames.first = null;
      const restore = frames.restoreSavedOffset === true;
      frames.restoreSavedOffset = null;
      reconcilePositionRef.current(restore, true);
    });
  }, []);
  const deferPositionReconcile = useCallback((restoreSavedOffset: boolean) => {
    pendingPositionReconcileRef.current =
      pendingPositionReconcileRef.current === true || restoreSavedOffset;
  }, []);
  const cancelPositionReconcile = useCallback(
    (preserve = false) => {
      const frames = positionReconcileFramesRef.current;
      if (preserve && frames.restoreSavedOffset !== null) {
        deferPositionReconcile(frames.restoreSavedOffset);
      }
      if (frames.first !== null) cancelAnimationFrame(frames.first);
      frames.first = null;
      frames.restoreSavedOffset = null;
    },
    [deferPositionReconcile],
  );

  const rendersTimelineList = rows.length > 0 || isWorking;
  const {
    initialSettledRef,
    restoreVerdictRef,
    rowsLengthRef,
    isWorkingRef,
    clearInitialSettleTimers,
    markListLoaded,
    observeInitialSettleProgress,
  } = useTimelineInitialSettle({
    routeThreadKey,
    rowsLength: rows.length,
    rendersTimelineList,
    isWorking,
    initialScrollOffset,
    canSettleInitialLoad,
    onInitialSettle,
    mountedListRef,
    followEndRef,
    manualFollowSuppressedRef,
    initialOffsetHandledRef,
    schedulePositionReconcile,
  });

  const releaseDisclosureAnchor = useCallback(() => {
    disclosureAnchorRef.current = null;
    disclosureMayResumeFollowRef.current = false;
    disclosureLayoutPendingRef.current = false;
    disclosureMeasurementRetryCountRef.current = 0;
    setDisclosureAnchored(false);
  }, []);
  const clearManualFollowSuppression = useCallback(() => {
    releaseDisclosureAnchor();
    readingAnchorRef.current = null;
    manualFollowSuppressedRef.current = false;
    olderNavigationIntentRef.current = false;
    setManualFollowSuppressed(false);
  }, [releaseDisclosureAnchor]);
  const claimManualNavigation = useCallback(
    (towardEnd: boolean, disclosure: ReturnType<typeof captureTimelineDisclosure> = null) => {
      // A resize/item-measure reconcile may already be between animation
      // frames. Preserve it for after the gesture instead of letting it race
      // the input or silently losing it. A saved-offset restore is dropped:
      // once the person has scrolled, jumping back would undo their move.
      cancelPositionReconcile(true);
      restoreVerdictRef.current = "none";
      disclosureMayResumeFollowRef.current = false;
      initialOffsetHandledRef.current = true;
      if (pendingPositionReconcileRef.current === true) pendingPositionReconcileRef.current = false;
      readingAnchorRef.current = null;
      if (disclosure === null) {
        userScrollDirectionRef.current = towardEnd ? "newer" : "older";
      }
      if (!towardEnd) endRejoinRequestedRef.current = false;
      disclosureAnchorRef.current = disclosure;
      disclosureLayoutPendingRef.current = disclosure !== null;
      disclosureMeasurementRetryCountRef.current = 0;
      setDisclosureAnchored(disclosure !== null);
      if (!towardEnd && !manualFollowSuppressedRef.current) {
        olderNavigationIntentRef.current = true;
        manualFollowSuppressedRef.current = true;
        // Release the live edge in the input task, before streamed content or
        // the disclosure's own update can change the measured scroll extent.
        flushSync(() => setManualFollowSuppressed(true));
      }
      onManualNavigation(towardEnd);
    },
    [cancelPositionReconcile, onManualNavigation, restoreVerdictRef],
  );
  const userGestureActive = useCallback(
    () =>
      touchActiveRef.current ||
      pointerActiveRef.current ||
      nativeScrollStateRef.current === "scrolling" ||
      momentumTimerRef.current !== null,
    [],
  );
  const settleUserGesture = useCallback(() => {
    if (
      touchActiveRef.current ||
      pointerActiveRef.current ||
      nativeScrollStateRef.current === "scrolling"
    ) {
      return;
    }
    if (momentumTimerRef.current !== null) globalThis.clearTimeout(momentumTimerRef.current);
    momentumTimerRef.current = null;
    clearNativeScrollFallbackTimer();
    const direction = userScrollDirectionRef.current;
    const endRejoinRequested = endRejoinRequestedRef.current;
    const gestureScrolledTowardEnd = gestureScrolledTowardEndRef.current;
    const gestureReachedPhysicalEnd = gestureReachedPhysicalEndRef.current;
    const nativeScrollSettled = nativeScrollStateRef.current === "settled";
    const wheelTravel = wheelGestureTravelRef.current;
    wheelGestureTravelRef.current = null;
    // Coming near the end is a request to rejoin only when the gesture went
    // there. A wheel gesture that went up on balance stays where it stopped.
    const mayRejoinNearEnd = wheelTravel === null || wheelTravel > 0;
    nativeScrollStateRef.current = "inactive";
    endRejoinRequestedRef.current = false;
    gestureScrolledTowardEndRef.current = false;
    gestureReachedPhysicalEndRef.current = false;
    touchUpwardTravelSinceEndRef.current = 0;
    userScrollDirectionRef.current = null;
    offsetDrivenGestureRef.current = false;
    const listIsAtEnd = resolveTimelineIsExactlyAtEnd(mountedListRef.current?.getState?.());
    const scroller = mountedListRef.current?.getScrollableNode();
    const distanceFromEnd = scroller ? timelineDistanceFromEnd(scroller) : null;
    // A final finger sample can recoil while the scroller still lands at the
    // physical bottom (within the subpixel Retina tolerance). Require either a
    // completed native scroll or actual downward scroll movement during this
    // gesture so quiet upward input never rejoins.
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
    const reachedPhysicalEnd =
      (atPhysicalEnd &&
        ((nativeScrollSettled && direction === "newer") || gestureScrolledTowardEnd)) ||
      gestureReachedPhysicalEnd;
    if (
      disclosureAnchorRef.current === null &&
      (manualFollowSuppressedRef.current || !followEndRef.current) &&
      (reachedPhysicalEnd ||
        (mayRejoinNearEnd &&
          ((endRejoinRequested && direction === "newer") ||
            shouldRejoinTimelineEnd({
              direction,
              isAtEnd: listIsAtEnd,
              distanceFromEnd,
            }))))
    ) {
      clearManualFollowSuppression();
      onManualNavigation(true);
      onIsAtEndChange(true);
      // Close the last few pixels to the true end immediately and after any
      // deferred layout commit.
      if (scroller) followTimelineEnd(scroller);
    }
    deferPositionReconcile(false);
    flushDeferredPositionReconcileRef.current();
    setUserScrolling(false);
    // Prepending while Safari owns touch momentum queues every page's height
    // into one deferred anchor adjustment. Load one page after the gesture.
    if (
      direction === "older" &&
      scroller &&
      scroller.scrollTop <= 600 &&
      hasOlderHistory &&
      !olderHistoryLoading
    ) {
      onLoadOlderHistory?.();
    }
  }, [
    clearManualFollowSuppression,
    clearNativeScrollFallbackTimer,
    deferPositionReconcile,
    hasOlderHistory,
    olderHistoryLoading,
    onIsAtEndChange,
    onLoadOlderHistory,
    onManualNavigation,
  ]);
  const scheduleNativeScrollEndFallback = useCallback(() => {
    clearNativeScrollFallbackTimer();
    if (
      nativeScrollStateRef.current !== "scrolling" ||
      touchActiveRef.current ||
      pointerActiveRef.current
    ) {
      return;
    }
    nativeScrollFallbackTimerRef.current = globalThis.setTimeout(() => {
      nativeScrollFallbackTimerRef.current = null;
      if (
        nativeScrollStateRef.current !== "scrolling" ||
        touchActiveRef.current ||
        pointerActiveRef.current
      ) {
        return;
      }
      nativeScrollStateRef.current = "settled";
      settleUserGesture();
    }, TIMELINE_NATIVE_SCROLL_END_FALLBACK_MS);
  }, [clearNativeScrollFallbackTimer, settleUserGesture]);
  // Browsers with scrollend retain ownership through compositor momentum,
  // including gaps in main-thread callbacks. Quiet time still settles inputs
  // that never moved the scroller and browsers without that native event, and
  // the fallback deadline recovers if a browser drops `scrollend`.
  const endGestureWhenMomentumSettles = useCallback(() => {
    if (momentumTimerRef.current !== null) globalThis.clearTimeout(momentumTimerRef.current);
    momentumTimerRef.current = globalThis.setTimeout(() => {
      momentumTimerRef.current = null;
      settleUserGesture();
    }, TIMELINE_MOMENTUM_SETTLE_MS);
    scheduleNativeScrollEndFallback();
  }, [scheduleNativeScrollEndFallback, settleUserGesture]);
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
      minimapItems,
      minimapStripMap,
      onIsAtEndChange,
      onScrollStateChange,
      userGestureActive,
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
  }, [endGestureWhenMomentumSettles]);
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
    schedulePositionReconcile,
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
    scheduleNativeScrollEndFallback,
    schedulePositionReconcile,
    settleUserGesture,
    timelineViewportElement,
    userGestureActive,
  ]);

  const reconcilePosition = useCallback(
    (restoreSavedOffset = false, allowDisclosureEndRejoin = false) => {
      const list = mountedListRef.current;
      const scroller = list?.getScrollableNode();
      if (!list || !scroller) return;
      if (userGestureActive()) {
        deferPositionReconcile(restoreSavedOffset);
        return;
      }
      const listState = list.getState();
      // Explicit jumps use the list's own animation and layout corrections.
      if (listState.isProgrammaticScrollActive) return;
      const scrollTopBefore = scroller.scrollTop;
      let rejoinedEnd = false;
      const disclosure = disclosureAnchorRef.current;
      if (disclosure) {
        restoreTimelineDisclosure(scroller, disclosure);
        // Capture-phase flushes precede the control's own toggle. Only the
        // queued frame can arm the return using the committed layout.
        const wasDisclosureLayoutPending = disclosureLayoutPendingRef.current;
        const measurementsMatch = timelineDisclosureMeasurementsMatch(
          scroller,
          disclosure,
          listState,
        );
        const committedLayout =
          allowDisclosureEndRejoin &&
          (wasDisclosureLayoutPending || disclosureMayResumeFollowRef.current) &&
          measurementsMatch;
        if (committedLayout) {
          disclosureLayoutPendingRef.current = false;
          disclosureMeasurementRetryCountRef.current = 0;
        } else if (
          allowDisclosureEndRejoin &&
          wasDisclosureLayoutPending &&
          !measurementsMatch &&
          disclosureMeasurementRetryCountRef.current < 8
        ) {
          // LegendList defers web shrink measurements by one animation frame;
          // keep reconciling until the toggled row's measurement commits.
          disclosureMeasurementRetryCountRef.current += 1;
          schedulePositionReconcile(false);
        }
        const distanceFromEnd = Math.max(0, timelineEndOffset(scroller) - scroller.scrollTop);
        const collapsedToPhysicalEnd =
          wasDisclosureLayoutPending &&
          disclosure.wasExpanded &&
          scroller.clientHeight > 0 &&
          distanceFromEnd <= TIMELINE_PHYSICAL_END_EPSILON_PX;
        if (
          committedLayout &&
          (collapsedToPhysicalEnd ||
            (disclosureMayResumeFollowRef.current &&
              shouldRejoinTimelineEnd({
                direction: "newer",
                isAtEnd: undefined,
                distanceFromEnd,
              })))
        ) {
          rejoinedEnd = true;
          clearManualFollowSuppression();
          onManualNavigation(true);
          onIsAtEndChange(true);
          followTimelineEnd(scroller);
        }
      } else if (
        shouldSnapTimelineToEndOnResize({
          followEnd: followEndRef.current,
          userGestureActive: false,
          olderNavigationIntent: olderNavigationIntentRef.current,
          manualFollowSuppressed: manualFollowSuppressedRef.current,
        })
      ) {
        followTimelineEnd(scroller);
      } else if (
        restoreSavedOffset &&
        !initialOffsetHandledRef.current &&
        initialScrollOffset !== null &&
        !manualFollowSuppressedRef.current
      ) {
        initialOffsetHandledRef.current = true;
        withTimelineScrollWriter("savedOffset", () => {
          scroller.scrollTop = Math.max(
            0,
            Math.min(initialScrollOffset, timelineEndOffset(scroller)),
          );
        });
        readingAnchorRef.current = captureTimelineReadingAnchor(scroller, listState.positionByKey);
      } else if (scroller.clientHeight > 0) {
        const anchor = readingAnchorRef.current;
        if (anchor) {
          restoreTimelineReadingAnchor(scroller, anchor, listState.positionByKey);
        } else if (initialScrollOffset === null || initialOffsetHandledRef.current) {
          readingAnchorRef.current = captureTimelineReadingAnchor(
            scroller,
            listState.positionByKey,
          );
        }
      }
      handleScroll(false, rejoinedEnd);
      if (restoreVerdictRef.current === "ready" && initialOffsetHandledRef.current) {
        restoreVerdictRef.current = "none";
        if (
          !followEndRef.current &&
          !manualFollowSuppressedRef.current &&
          disclosureAnchorRef.current === null &&
          scroller.clientHeight > 0 &&
          timelineEndOffset(scroller) - scroller.scrollTop <= TIMELINE_PHYSICAL_END_EPSILON_PX
        ) {
          // The same pair a scroll back down to the bottom sends: the parent
          // resumes follow only for an at-end report after navigation toward it.
          clearManualFollowSuppression();
          onManualNavigation(true);
          onIsAtEndChange(true);
          followTimelineEnd(scroller);
        }
      }
      if (Math.abs(scroller.scrollTop - scrollTopBefore) > 0.5) {
        programmaticScrollTopRef.current = scroller.scrollTop;
      }
      observeInitialSettleProgress(scroller, listState);
    },
    [
      clearManualFollowSuppression,
      deferPositionReconcile,
      handleScroll,
      initialScrollOffset,
      observeInitialSettleProgress,
      onIsAtEndChange,
      onManualNavigation,
      restoreVerdictRef,
      schedulePositionReconcile,
      userGestureActive,
    ],
  );
  useLayoutEffect(() => {
    reconcilePositionRef.current = reconcilePosition;
    flushDeferredPositionReconcileRef.current = () => {
      const restoreSavedOffset = pendingPositionReconcileRef.current;
      if (restoreSavedOffset === null) return;
      pendingPositionReconcileRef.current = null;
      schedulePositionReconcile(restoreSavedOffset);
    };
  }, [reconcilePosition, schedulePositionReconcile]);

  const handleTimelineLoad = useCallback(() => {
    markListLoaded();
    schedulePositionReconcile(true);
  }, [markListLoaded, schedulePositionReconcile]);
  const handleTimelineItemSizeChanged = useCallback(() => {
    // LegendList reports the size before committing its new row positions.
    // The content observer below also catches image loads and footer changes.
    markListLoaded();
    schedulePositionReconcile(false);
  }, [markListLoaded, schedulePositionReconcile]);

  useLayoutEffect(() => {
    const scroller = mountedListRef.current?.getScrollableNode();
    if (!scroller) return;
    let lastClientHeight = scroller.clientHeight;
    // Align end immediately when the viewport box itself resizes (e.g. mobile
    // composer growing a line or keyboard toggling) so the bottom stays pinned
    // before paint, while still queueing one frame for full reconciliation.
    const observer = new ResizeObserver(() => {
      const nextClientHeight = scroller.clientHeight;
      const viewportHeightChanged =
        nextClientHeight > 0 && Math.abs(nextClientHeight - lastClientHeight) > 0.5;
      lastClientHeight = nextClientHeight;
      if (
        viewportHeightChanged &&
        disclosureAnchorRef.current === null &&
        !mountedListRef.current?.getState?.().isProgrammaticScrollActive &&
        shouldSnapTimelineToEndOnResize({
          followEnd: followEndRef.current,
          userGestureActive: userGestureActive(),
          olderNavigationIntent: olderNavigationIntentRef.current,
          manualFollowSuppressed: manualFollowSuppressedRef.current,
        })
      ) {
        const before = scroller.scrollTop;
        followTimelineEnd(scroller);
        if (Math.abs(scroller.scrollTop - before) > 0.5) {
          programmaticScrollTopRef.current = scroller.scrollTop;
        }
      }
      schedulePositionReconcile(false);
    });
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [schedulePositionReconcile, timelineViewportElement, userGestureActive]);

  useLayoutEffect(() => {
    if (disclosureAnchorRef.current) reconcilePositionRef.current();
    else schedulePositionReconcile(false);
  }, [rows, disclosureAnchored, followEnd, schedulePositionReconcile]);

  useLayoutEffect(() => {
    const scroller = mountedListRef.current?.getScrollableNode();
    if (!scroller) return;
    // Row positions can commit after the list owner's layout effect without
    // changing the content height again. Restore the anchor or live end in the
    // mutation microtask so committed row positions settle before paint.
    const observer = new MutationObserver(() => {
      if (disclosureAnchorRef.current || readingAnchorRef.current) {
        reconcilePositionRef.current();
      } else if (
        scroller.clientHeight > 0 &&
        !mountedListRef.current?.getState?.().isProgrammaticScrollActive &&
        shouldSnapTimelineToEndOnResize({
          followEnd: followEndRef.current,
          userGestureActive: userGestureActive(),
          olderNavigationIntent: olderNavigationIntentRef.current,
          manualFollowSuppressed: manualFollowSuppressedRef.current,
        })
      ) {
        const before = scroller.scrollTop;
        followTimelineEnd(scroller);
        if (Math.abs(scroller.scrollTop - before) > 0.5) {
          programmaticScrollTopRef.current = scroller.scrollTop;
        }
      }
      if (disclosureLayoutPendingRef.current || followEndRef.current) {
        schedulePositionReconcile(false);
      }
    });
    observer.observe(scroller, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["style"],
    });
    return () => observer.disconnect();
  }, [schedulePositionReconcile, timelineViewportElement, userGestureActive]);

  const gestures = useTimelineScrollGestures({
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
  });

  useEffect(
    () => () => {
      pendingPositionReconcileRef.current = null;
      cancelPositionReconcile();
      clearInitialSettleTimers();
    },
    [cancelPositionReconcile, clearInitialSettleTimers],
  );

  const userScrollingRef = useRef(userScrolling);
  const olderHistoryLoadingRef = useRef(olderHistoryLoading);
  useLayoutEffect(() => {
    userScrollingRef.current = userScrolling;
    olderHistoryLoadingRef.current = olderHistoryLoading;
  }, [olderHistoryLoading, userScrolling]);

  useEffect(() => {
    const scroller = mountedListRef.current?.getScrollableNode();
    if (!scroller || !isTimelineScrollDiagnosticsEnabled()) return;
    return installTimelineScrollDiagnostics(scroller, () => ({
      touch: touchActiveRef.current,
      pointer: pointerActiveRef.current,
      native: nativeScrollStateRef.current,
      momentum: momentumTimerRef.current !== null,
      fallback: nativeScrollFallbackTimerRef.current !== null,
      dir: userScrollDirectionRef.current,
      olderPending: touchOlderPendingRef.current,
      follow: followEndRef.current,
      suppressed: manualFollowSuppressedRef.current,
      olderIntent: olderNavigationIntentRef.current,
      anchor: readingAnchorRef.current !== null,
      disclosure: disclosureAnchorRef.current !== null,
      userScrolling: userScrollingRef.current,
      settled: initialSettledRef.current,
      verdict: restoreVerdictRef.current,
      rows: rowsLengthRef.current,
      working: isWorkingRef.current,
      olderLoading: olderHistoryLoadingRef.current,
      programmatic: mountedListRef.current?.getState?.().isProgrammaticScrollActive ?? null,
    }));
  }, [
    initialSettledRef,
    isWorkingRef,
    rendersTimelineList,
    restoreVerdictRef,
    rowsLengthRef,
    timelineViewportElement,
  ]);

  const previousRouteThreadKeyRef = useRef(routeThreadKey);
  const previousFollowEndRef = useRef(followEnd);
  useEffect(() => {
    const routeChanged = previousRouteThreadKeyRef.current !== routeThreadKey;
    const explicitlyReturnedToEnd = !previousFollowEndRef.current && followEnd;
    previousRouteThreadKeyRef.current = routeThreadKey;
    previousFollowEndRef.current = followEnd;
    if (routeChanged || explicitlyReturnedToEnd) {
      pendingPositionReconcileRef.current = null;
      cancelPositionReconcile();
      if (momentumTimerRef.current !== null) {
        globalThis.clearTimeout(momentumTimerRef.current);
        momentumTimerRef.current = null;
      }
      clearNativeScrollFallbackTimer();
      touchActiveRef.current = false;
      pointerActiveRef.current = false;
      pointerOverScrollbarRef.current = false;
      programmaticScrollTopRef.current = null;
      nativeScrollStateRef.current = "inactive";
      offsetDrivenGestureRef.current = false;
      userScrollDirectionRef.current = null;
      endRejoinRequestedRef.current = false;
      gestureScrolledTowardEndRef.current = false;
      gestureReachedPhysicalEndRef.current = false;
      touchUpwardTravelSinceEndRef.current = 0;
      wheelGestureTravelRef.current = null;
      touchOlderPendingRef.current = false;
      touchLastScrollTopRef.current = null;
      setUserScrolling(false);
      clearManualFollowSuppression();
      previousScrollOffsetRef.current = null;
      schedulePositionReconcile(routeChanged);
    }
  }, [
    cancelPositionReconcile,
    clearManualFollowSuppression,
    clearNativeScrollFallbackTimer,
    followEnd,
    routeThreadKey,
    schedulePositionReconcile,
  ]);

  useEffect(
    () => () => {
      if (momentumTimerRef.current !== null) globalThis.clearTimeout(momentumTimerRef.current);
      clearNativeScrollFallbackTimer();
      touchActiveRef.current = false;
      pointerActiveRef.current = false;
    },
    [clearNativeScrollFallbackTimer],
  );

  useEffect(() => {
    const doc = timelineViewportElement?.ownerDocument ?? document;
    const onVisibilityChange = () => {
      if (doc.visibilityState === "visible") schedulePositionReconcile(false);
    };
    doc.addEventListener("visibilitychange", onVisibilityChange);
    return () => doc.removeEventListener("visibilitychange", onVisibilityChange);
  }, [schedulePositionReconcile, timelineViewportElement]);

  useEffect(() => {
    if (!timelineViewportElement) {
      return;
    }

    const measure = () => {
      const viewportWidth = timelineViewportElement.getBoundingClientRect().width;
      const nextHasPersistentGutter = resolveTimelineMinimapHasPersistentGutter(viewportWidth);
      setMinimapHasPersistentGutter((current) =>
        current === nextHasPersistentGutter ? current : nextHasPersistentGutter,
      );
      setMinimapHitStripWidth(resolveTimelineMinimapHitStripWidth(viewportWidth));
    };

    const frame = requestAnimationFrame(measure);

    const observer = new ResizeObserver(measure);
    observer.observe(timelineViewportElement);

    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [timelineViewportElement, rows.length]);

  const timelineShouldFollowEnd = followEnd && !manualFollowSuppressed;

  return {
    setTimelineViewportElement,
    attachListRef,
    minimapHasPersistentGutter,
    minimapHitStripWidth,
    disclosureAnchored,
    userScrolling,
    timelineShouldFollowEnd,
    claimManualNavigation,
    handleNativeScroll,
    handleTimelineLoad,
    handleTimelineItemSizeChanged,
    ...gestures,
  };
}
