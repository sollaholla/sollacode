import { type LegendListRef } from "@legendapp/list/react";
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

import {
  resolveTimelineMinimapHasPersistentGutter,
  resolveTimelineMinimapHitStripWidth,
  type MessagesTimelineRow,
} from "../MessagesTimeline.logic";
import {
  shouldSnapTimelineToEndOnResize,
  type TimelineManualScrollDirection,
} from "../timelineScrollAnchoring";
import {
  installTimelineScrollDiagnostics,
  isTimelineScrollDiagnosticsEnabled,
} from "../timelineScrollDiagnostics";
import {
  captureTimelineDisclosure,
  captureTimelineReadingAnchor,
  followTimelineEnd,
} from "../timelineViewport";

export interface UseTimelineViewportObserversOptions {
  readonly timelineViewportElement: HTMLDivElement | null;
  readonly rows: ReadonlyArray<MessagesTimelineRow>;
  readonly disclosureAnchored: boolean;
  readonly followEnd: boolean;
  readonly rendersTimelineList: boolean;
  readonly userScrolling: boolean;
  readonly olderHistoryLoading: boolean;
  readonly mountedListRef: RefObject<LegendListRef | null>;
  readonly followEndRef: RefObject<boolean>;
  readonly manualFollowSuppressedRef: RefObject<boolean>;
  readonly olderNavigationIntentRef: RefObject<boolean>;
  readonly disclosureAnchorRef: RefObject<ReturnType<typeof captureTimelineDisclosure>>;
  readonly disclosureLayoutPendingRef: RefObject<boolean>;
  readonly readingAnchorRef: RefObject<ReturnType<typeof captureTimelineReadingAnchor>>;
  readonly programmaticScrollTopRef: RefObject<number | null>;
  readonly reconcilePositionRef: RefObject<
    (restoreSavedOffset?: boolean, allowDisclosureEndRejoin?: boolean) => void
  >;
  readonly touchActiveRef: RefObject<boolean>;
  readonly pointerActiveRef: RefObject<boolean>;
  readonly nativeScrollStateRef: RefObject<"inactive" | "scrolling" | "settled">;
  readonly momentumTimerRef: RefObject<ReturnType<typeof globalThis.setTimeout> | null>;
  readonly nativeScrollFallbackTimerRef: RefObject<ReturnType<typeof globalThis.setTimeout> | null>;
  readonly userScrollDirectionRef: RefObject<Exclude<
    TimelineManualScrollDirection,
    "stationary"
  > | null>;
  readonly touchOlderPendingRef: RefObject<boolean>;
  readonly initialSettledRef: RefObject<boolean>;
  readonly restoreVerdictRef: RefObject<"none" | "waiting" | "ready">;
  readonly rowsLengthRef: RefObject<number>;
  readonly isWorkingRef: RefObject<boolean>;
  readonly userGestureActive: () => boolean;
  readonly schedulePositionReconcile: (restoreSavedOffset: boolean) => void;
}

/**
 * Observes timeline viewport resize, DOM mutations, document visibility,
 * scroll diagnostics, and minimap gutter geometry.
 */
export function useTimelineViewportObservers(options: UseTimelineViewportObserversOptions) {
  const {
    timelineViewportElement,
    rows,
    disclosureAnchored,
    followEnd,
    rendersTimelineList,
    userScrolling,
    olderHistoryLoading,
    mountedListRef,
    followEndRef,
    manualFollowSuppressedRef,
    olderNavigationIntentRef,
    disclosureAnchorRef,
    disclosureLayoutPendingRef,
    readingAnchorRef,
    programmaticScrollTopRef,
    reconcilePositionRef,
    touchActiveRef,
    pointerActiveRef,
    nativeScrollStateRef,
    momentumTimerRef,
    nativeScrollFallbackTimerRef,
    userScrollDirectionRef,
    touchOlderPendingRef,
    initialSettledRef,
    restoreVerdictRef,
    rowsLengthRef,
    isWorkingRef,
    userGestureActive,
    schedulePositionReconcile,
  } = options;

  const [minimapHasPersistentGutter, setMinimapHasPersistentGutter] = useState(false);
  const [minimapHitStripWidth, setMinimapHitStripWidth] = useState(0);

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
  }, [
    disclosureAnchorRef,
    followEndRef,
    manualFollowSuppressedRef,
    mountedListRef,
    olderNavigationIntentRef,
    programmaticScrollTopRef,
    schedulePositionReconcile,
    timelineViewportElement,
    userGestureActive,
  ]);

  useLayoutEffect(() => {
    if (disclosureAnchorRef.current) reconcilePositionRef.current();
    else schedulePositionReconcile(false);
  }, [
    disclosureAnchorRef,
    disclosureAnchored,
    followEnd,
    reconcilePositionRef,
    rows,
    schedulePositionReconcile,
  ]);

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
  }, [
    disclosureAnchorRef,
    disclosureLayoutPendingRef,
    followEndRef,
    manualFollowSuppressedRef,
    mountedListRef,
    olderNavigationIntentRef,
    programmaticScrollTopRef,
    readingAnchorRef,
    reconcilePositionRef,
    schedulePositionReconcile,
    timelineViewportElement,
    userGestureActive,
  ]);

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
    disclosureAnchorRef,
    followEndRef,
    initialSettledRef,
    isWorkingRef,
    manualFollowSuppressedRef,
    momentumTimerRef,
    mountedListRef,
    nativeScrollFallbackTimerRef,
    nativeScrollStateRef,
    olderNavigationIntentRef,
    pointerActiveRef,
    readingAnchorRef,
    rendersTimelineList,
    restoreVerdictRef,
    rowsLengthRef,
    timelineViewportElement,
    touchActiveRef,
    touchOlderPendingRef,
    userScrollDirectionRef,
  ]);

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

  return {
    minimapHasPersistentGutter,
    minimapHitStripWidth,
  };
}
