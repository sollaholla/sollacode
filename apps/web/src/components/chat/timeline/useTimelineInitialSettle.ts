import { type LegendListRef } from "@legendapp/list/react";
import {
  CHAT_LOAD_SETTLE_QUIET_MS,
  CHAT_LOAD_SETTLE_SOFT_CAP_MS,
} from "@t3tools/shared/chatLoadOverlay";
import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from "react";

import { TIMELINE_PHYSICAL_END_EPSILON_PX } from "../timelineScrollAnchoring";
import {
  followTimelineEnd,
  timelineEndOffset,
  timelineMeasurementsMatch,
} from "../timelineViewport";

export interface UseTimelineInitialSettleOptions {
  readonly routeThreadKey: string;
  readonly rowsLength: number;
  readonly rendersTimelineList: boolean;
  readonly isWorking: boolean;
  readonly initialScrollOffset: number | null;
  readonly canSettleInitialLoad: boolean;
  readonly onInitialSettle: (() => void) | undefined;
  readonly mountedListRef: RefObject<LegendListRef | null>;
  readonly followEndRef: RefObject<boolean>;
  readonly manualFollowSuppressedRef: RefObject<boolean>;
  readonly initialOffsetHandledRef: RefObject<boolean>;
  readonly schedulePositionReconcile: (restoreSavedOffset: boolean) => void;
}

/**
 * Coordinates initial-load layout stillness and scroll-position settlement for
 * MessagesTimeline, including deferred end alignment, measurement retries, and
 * one-shot restored-position verdicts.
 */
export function useTimelineInitialSettle(options: UseTimelineInitialSettleOptions) {
  const {
    routeThreadKey,
    rowsLength,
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
  } = options;

  const canSettleInitialLoadRef = useRef(canSettleInitialLoad);
  const isWorkingRef = useRef(isWorking);
  const onInitialSettleRef = useRef(onInitialSettle);
  const rowsLengthRef = useRef(rowsLength);
  useLayoutEffect(() => {
    canSettleInitialLoadRef.current = canSettleInitialLoad;
    isWorkingRef.current = isWorking;
    onInitialSettleRef.current = onInitialSettle;
    rowsLengthRef.current = rowsLength;
  }, [canSettleInitialLoad, isWorking, onInitialSettle, rowsLength]);

  const initialSettledRef = useRef(false);
  // A chat reopened at a saved reading position the person hasn't touched in
  // this visit gets one verdict once its load settles. If the restore landed on
  // the end (the saved offset no longer fits, so it clamped to the bottom),
  // nothing is below to scroll to, and the chat follows the live edge again
  // rather than showing "Scroll to end" over the last message. "waiting" until
  // the load settles, then "ready" for the next quiet reconcile. Any gesture
  // first makes the position the person's ("none").
  const restoreVerdictRef = useRef<"none" | "waiting" | "ready">(
    initialScrollOffset === null ? "none" : "waiting",
  );
  const settleWindowOpenedRef = useRef(false);
  const listLoadedRef = useRef(false);
  const measurementRetryCountRef = useRef(0);
  const endDeferralCountRef = useRef(0);
  const lastInitialSettleRouteKeyRef = useRef(routeThreadKey);
  const lastInitialGeometryRef = useRef<{
    readonly scrollHeight: number;
    readonly clientHeight: number;
    readonly scrollTop: number;
  } | null>(null);
  const initialSettleTimersRef = useRef<{
    quiet: ReturnType<typeof globalThis.setTimeout> | null;
    softCap: ReturnType<typeof globalThis.setTimeout> | null;
    emptyFrame: number | null;
    emptySecondFrame: number | null;
  }>({ quiet: null, softCap: null, emptyFrame: null, emptySecondFrame: null });

  const clearInitialSettleTimers = useCallback(() => {
    const timers = initialSettleTimersRef.current;
    if (timers.quiet !== null) {
      globalThis.clearTimeout(timers.quiet);
      timers.quiet = null;
    }
    if (timers.softCap !== null) {
      globalThis.clearTimeout(timers.softCap);
      timers.softCap = null;
    }
    if (timers.emptyFrame !== null) {
      cancelAnimationFrame(timers.emptyFrame);
      timers.emptyFrame = null;
    }
    if (timers.emptySecondFrame !== null) {
      cancelAnimationFrame(timers.emptySecondFrame);
      timers.emptySecondFrame = null;
    }
  }, []);

  const recordInitialSettleActivityRef = useRef<() => void>(() => {});
  const finishInitialSettle = useCallback(
    (force = false) => {
      if (initialSettledRef.current || !canSettleInitialLoadRef.current) return;
      const scroller = mountedListRef.current?.getScrollableNode();
      const listState = mountedListRef.current?.getState?.();
      if (rowsLengthRef.current > 0 && scroller && scroller.clientHeight > 0) {
        if (
          followEndRef.current &&
          !manualFollowSuppressedRef.current &&
          Math.abs(timelineEndOffset(scroller) - scroller.scrollTop) >
            TIMELINE_PHYSICAL_END_EPSILON_PX
        ) {
          const prevScrollTop = scroller.scrollTop;
          followTimelineEnd(scroller);
          lastInitialGeometryRef.current = {
            scrollHeight: scroller.scrollHeight,
            clientHeight: scroller.clientHeight,
            scrollTop: scroller.scrollTop,
          };
          if (
            !force &&
            endDeferralCountRef.current < 4 &&
            Math.abs(scroller.scrollTop - prevScrollTop) > 1
          ) {
            endDeferralCountRef.current += 1;
            recordInitialSettleActivityRef.current();
            return;
          }
        }
        if (
          !force &&
          listState &&
          endDeferralCountRef.current < 4 &&
          !timelineMeasurementsMatch(listState)
        ) {
          endDeferralCountRef.current += 1;
          schedulePositionReconcile(false);
          recordInitialSettleActivityRef.current();
          return;
        }
      }
      initialSettledRef.current = true;
      clearInitialSettleTimers();
      onInitialSettleRef.current?.();
      if (restoreVerdictRef.current === "waiting") {
        restoreVerdictRef.current = "ready";
        schedulePositionReconcile(false);
      }
    },
    [
      clearInitialSettleTimers,
      followEndRef,
      manualFollowSuppressedRef,
      mountedListRef,
      schedulePositionReconcile,
    ],
  );

  const recordInitialSettleActivity = useCallback(() => {
    if (initialSettledRef.current || !canSettleInitialLoadRef.current) return;
    const timers = initialSettleTimersRef.current;
    if (timers.emptyFrame !== null) {
      cancelAnimationFrame(timers.emptyFrame);
      timers.emptyFrame = null;
    }
    if (timers.emptySecondFrame !== null) {
      cancelAnimationFrame(timers.emptySecondFrame);
      timers.emptySecondFrame = null;
    }
    if (timers.quiet !== null) {
      globalThis.clearTimeout(timers.quiet);
    }
    timers.quiet = globalThis.setTimeout(
      () => finishInitialSettle(false),
      CHAT_LOAD_SETTLE_QUIET_MS,
    );
    // Only apply the soft cap to actively streaming chats whose height keeps
    // growing. Static chats wait for real layout stillness (bounded by the 5s
    // hard expiration in ChatView).
    if (isWorkingRef.current && timers.softCap === null) {
      timers.softCap = globalThis.setTimeout(
        () => finishInitialSettle(true),
        CHAT_LOAD_SETTLE_SOFT_CAP_MS,
      );
    }
  }, [finishInitialSettle]);

  useLayoutEffect(() => {
    recordInitialSettleActivityRef.current = recordInitialSettleActivity;
  }, [recordInitialSettleActivity]);

  const observeInitialSettleProgress = useCallback(
    (scroller: HTMLElement, listState: Parameters<typeof timelineMeasurementsMatch>[0]) => {
      if (initialSettledRef.current || !canSettleInitialLoadRef.current) return;
      const hasMeasuredViewport =
        scroller.clientHeight > 0 && Number.isFinite(scroller.scrollHeight);
      if (rowsLengthRef.current === 0) {
        if (hasMeasuredViewport) {
          const nextGeometry = {
            scrollHeight: scroller.scrollHeight,
            clientHeight: scroller.clientHeight,
            scrollTop: scroller.scrollTop,
          };
          const prevGeometry = lastInitialGeometryRef.current;
          const geometryChanged =
            prevGeometry === null ||
            Math.abs(prevGeometry.scrollHeight - nextGeometry.scrollHeight) > 1 ||
            Math.abs(prevGeometry.clientHeight - nextGeometry.clientHeight) > 1 ||
            Math.abs(prevGeometry.scrollTop - nextGeometry.scrollTop) > 1;
          lastInitialGeometryRef.current = nextGeometry;
          if (geometryChanged || initialSettleTimersRef.current.quiet === null) {
            recordInitialSettleActivity();
          }
        }
      } else if (listLoadedRef.current && hasMeasuredViewport) {
        let alignedToTarget =
          !followEndRef.current ||
          manualFollowSuppressedRef.current ||
          Math.abs(timelineEndOffset(scroller) - scroller.scrollTop) <=
            TIMELINE_PHYSICAL_END_EPSILON_PX;
        if (!alignedToTarget && followEndRef.current && !manualFollowSuppressedRef.current) {
          followTimelineEnd(scroller);
          alignedToTarget =
            Math.abs(timelineEndOffset(scroller) - scroller.scrollTop) <=
            TIMELINE_PHYSICAL_END_EPSILON_PX;
        }
        const measurementsMatch = timelineMeasurementsMatch(listState);
        const nextGeometry = {
          scrollHeight: scroller.scrollHeight,
          clientHeight: scroller.clientHeight,
          scrollTop: scroller.scrollTop,
        };
        const prevGeometry = lastInitialGeometryRef.current;
        const geometryChanged =
          prevGeometry === null ||
          Math.abs(prevGeometry.scrollHeight - nextGeometry.scrollHeight) > 1 ||
          Math.abs(prevGeometry.clientHeight - nextGeometry.clientHeight) > 1 ||
          Math.abs(prevGeometry.scrollTop - nextGeometry.scrollTop) > 1;
        lastInitialGeometryRef.current = nextGeometry;

        if (measurementsMatch && alignedToTarget) {
          measurementRetryCountRef.current = 0;
          if (geometryChanged || initialSettleTimersRef.current.quiet === null) {
            recordInitialSettleActivity();
          }
        } else if (measurementRetryCountRef.current >= 24) {
          if (geometryChanged || initialSettleTimersRef.current.quiet === null) {
            recordInitialSettleActivity();
          }
        } else {
          if (initialSettleTimersRef.current.quiet !== null) {
            globalThis.clearTimeout(initialSettleTimersRef.current.quiet);
            initialSettleTimersRef.current.quiet = null;
          }
          if (isWorkingRef.current && initialSettleTimersRef.current.softCap === null) {
            initialSettleTimersRef.current.softCap = globalThis.setTimeout(
              () => finishInitialSettle(true),
              CHAT_LOAD_SETTLE_SOFT_CAP_MS,
            );
          }
          measurementRetryCountRef.current += 1;
          schedulePositionReconcile(false);
        }
      }
    },
    [
      finishInitialSettle,
      followEndRef,
      manualFollowSuppressedRef,
      recordInitialSettleActivity,
      schedulePositionReconcile,
    ],
  );

  const markListLoaded = useCallback(() => {
    listLoadedRef.current = true;
    measurementRetryCountRef.current = 0;
  }, []);

  useEffect(() => {
    if (!rendersTimelineList) {
      listLoadedRef.current = false;
    }
  }, [rendersTimelineList]);

  useEffect(() => {
    if (lastInitialSettleRouteKeyRef.current === routeThreadKey) {
      return;
    }
    lastInitialSettleRouteKeyRef.current = routeThreadKey;
    initialSettledRef.current = false;
    initialOffsetHandledRef.current = false;
    listLoadedRef.current = false;
    measurementRetryCountRef.current = 0;
    endDeferralCountRef.current = 0;
    lastInitialGeometryRef.current = null;
    restoreVerdictRef.current = initialScrollOffset === null ? "none" : "waiting";
    settleWindowOpenedRef.current = false;
    clearInitialSettleTimers();
  }, [clearInitialSettleTimers, initialOffsetHandledRef, initialScrollOffset, routeThreadKey]);

  useEffect(() => {
    if (!canSettleInitialLoad) {
      lastInitialGeometryRef.current = null;
      clearInitialSettleTimers();
      // The load window closed without settling (the chat's load expiry), so
      // judge a reopened position now rather than never.
      if (
        settleWindowOpenedRef.current &&
        !initialSettledRef.current &&
        restoreVerdictRef.current === "waiting"
      ) {
        restoreVerdictRef.current = "ready";
        schedulePositionReconcile(false);
      }
      return;
    }
    settleWindowOpenedRef.current = true;
    if (initialSettledRef.current) return;
    measurementRetryCountRef.current = 0;
    if (rowsLength === 0) {
      const scroller = mountedListRef.current?.getScrollableNode();
      if (scroller && scroller.clientHeight > 0) {
        schedulePositionReconcile(false);
        return;
      }
      const timers = initialSettleTimersRef.current;
      if (timers.emptyFrame !== null) {
        cancelAnimationFrame(timers.emptyFrame);
      }
      if (timers.emptySecondFrame !== null) {
        cancelAnimationFrame(timers.emptySecondFrame);
        timers.emptySecondFrame = null;
      }
      timers.emptyFrame = requestAnimationFrame(() => {
        timers.emptyFrame = null;
        timers.emptySecondFrame = requestAnimationFrame(() => {
          timers.emptySecondFrame = null;
          if (canSettleInitialLoadRef.current && rowsLengthRef.current === 0) {
            finishInitialSettle(false);
          }
        });
      });
      return;
    }
    schedulePositionReconcile(false);
  }, [
    canSettleInitialLoad,
    clearInitialSettleTimers,
    finishInitialSettle,
    mountedListRef,
    routeThreadKey,
    rowsLength,
    schedulePositionReconcile,
  ]);

  return {
    initialSettledRef,
    restoreVerdictRef,
    rowsLengthRef,
    isWorkingRef,
    clearInitialSettleTimers,
    markListLoaded,
    observeInitialSettleProgress,
  };
}
