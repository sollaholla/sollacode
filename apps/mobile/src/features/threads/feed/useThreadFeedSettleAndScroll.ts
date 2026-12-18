import { type LegendListRef } from "@legendapp/list/react-native";
import type { ThreadId } from "@t3tools/contracts";
import {
  CHAT_LOAD_SETTLE_QUIET_MS,
  CHAT_LOAD_SETTLE_SOFT_CAP_MS,
} from "@t3tools/shared/chatLoadOverlay";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import {
  useWindowDimensions,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from "react-native";
import {
  ReduceMotion,
  useSharedValue,
  withTiming,
  type LayoutAnimationsValues,
  type SharedValue,
} from "react-native-reanimated";

import { useLatestRef } from "../../../hooks/useLatestRef";
import type { LayoutVariant } from "../../../lib/layout";
import type { ThreadFeedEntry } from "../../../lib/threadActivity";

// Rows shift when content above them grows (streaming text, work-log folds);
// animating the container position turns those jumps into slides. Applied
// conditionally — see the gated transition in ThreadFeed: while browsing
// history the animation must NOT run, or every estimate→actual size
// correction plays as a visible slide against the instant scroll-offset
// compensation from maintainVisibleContentPosition.
const FEED_ITEM_LAYOUT_DURATION_MS = 180;

export function useThreadFeedSettleAndScroll(input: {
  readonly threadId: ThreadId;
  readonly feedThreadKey: string;
  readonly listMountKey: string;
  readonly layoutVariant?: LayoutVariant;
  readonly feedAvailable: boolean;
  readonly canSettleInitialLoad: boolean;
  readonly isWorking: boolean;
  readonly presentedFeedLength: number;
  readonly presentedFeedRef: RefObject<ReadonlyArray<ThreadFeedEntry>>;
  readonly anchorTopInset: number;
  readonly listRef: RefObject<LegendListRef | null>;
  readonly contentInsetEndAdjustment: SharedValue<number>;
  readonly hasOlderHistory?: boolean;
  readonly olderHistoryLoading?: boolean;
  readonly onLoadOlderHistory?: () => void;
  readonly onHeaderMaterialVisibilityChange?: (visible: boolean) => void;
  readonly onInitialSettle?: ((settledThreadKey: string) => void) | undefined;
}) {
  const {
    anchorTopInset,
    canSettleInitialLoad,
    contentInsetEndAdjustment,
    feedAvailable,
    feedThreadKey,
    hasOlderHistory,
    isWorking,
    layoutVariant,
    listMountKey,
    listRef,
    olderHistoryLoading,
    onHeaderMaterialVisibilityChange,
    onInitialSettle,
    onLoadOlderHistory,
    presentedFeedLength,
    presentedFeedRef,
    threadId,
  } = input;

  const headerMaterialVisibleRef = useRef(false);
  const { width: windowWidth } = useWindowDimensions();
  const [viewportWidth, setViewportWidth] = useState(() =>
    layoutVariant === "split" ? 0 : windowWidth,
  );
  const [viewportHeight, setViewportHeight] = useState(0);

  const reportHeaderMaterialVisibility = useCallback(
    (visible: boolean) => {
      if (headerMaterialVisibleRef.current === visible) {
        return;
      }
      headerMaterialVisibleRef.current = visible;
      onHeaderMaterialVisibilityChange?.(visible);
    },
    [onHeaderMaterialVisibilityChange],
  );

  const followingListEnd = useSharedValue(true);

  const handleScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      // anchorTopInset, not topContentInset: under automatic insets the list
      // rests at contentOffset.y = -headerHeight (the inset lives only in
      // UIKit's adjustedContentInset, so topContentInset is 0 here). Add the
      // header height back or the material toggles a full header too late.
      reportHeaderMaterialVisibility(event.nativeEvent.contentOffset.y + anchorTopInset > 6);
      const { contentOffset } = event.nativeEvent;
      if (
        hasOlderHistory === true &&
        olderHistoryLoading !== true &&
        contentOffset.y + anchorTopInset <= 600
      ) {
        onLoadOlderHistory?.();
      }
    },
    [
      reportHeaderMaterialVisibility,
      anchorTopInset,
      hasOlderHistory,
      olderHistoryLoading,
      onLoadOlderHistory,
    ],
  );

  // Animate live output at the end. When reading history, the row position
  // and its compensating scroll offset must change in the same frame.
  const feedItemLayoutTransition = useMemo(() => {
    return (values: LayoutAnimationsValues) => {
      "worklet";
      const timingConfig = {
        duration: followingListEnd.value ? FEED_ITEM_LAYOUT_DURATION_MS : 0,
        reduceMotion: ReduceMotion.System,
      };
      return {
        initialValues: {
          originX: values.currentOriginX,
          originY: values.currentOriginY,
          width: values.currentWidth,
          height: values.currentHeight,
        },
        animations: {
          originX: withTiming(values.targetOriginX, timingConfig),
          originY: withTiming(values.targetOriginY, timingConfig),
          width: withTiming(values.targetWidth, timingConfig),
          height: withTiming(values.targetHeight, timingConfig),
        },
      };
    };
  }, [followingListEnd]);

  const handleViewportLayout = useCallback((event: LayoutChangeEvent) => {
    const nextWidth = Math.round(event.nativeEvent.layout.width);
    const nextHeight = Math.round(event.nativeEvent.layout.height);
    setViewportWidth((current) => (Math.abs(current - nextWidth) > 1 ? nextWidth : current));
    setViewportHeight((current) => (Math.abs(current - nextHeight) > 1 ? nextHeight : current));
  }, []);

  useEffect(() => {
    reportHeaderMaterialVisibility(false);
  }, [threadId, reportHeaderMaterialVisibility]);

  const feedThreadKeyRef = useRef(feedThreadKey);
  const lastResetFeedThreadKeyRef = useRef(feedThreadKey);
  useLayoutEffect(() => {
    feedThreadKeyRef.current = feedThreadKey;
  });
  const onInitialSettleRef = useLatestRef(onInitialSettle);
  const contentReadyRef = useLatestRef(canSettleInitialLoad);
  const isWorkingRef = useLatestRef(isWorking);
  const initialSettledRef = useRef(false);
  const initialListLoadedRef = useRef(false);
  const initialSettleTimersRef = useRef<{
    quiet: ReturnType<typeof setTimeout> | null;
    softCap: ReturnType<typeof setTimeout> | null;
    emptyFrame: number | null;
  }>({ quiet: null, softCap: null, emptyFrame: null });

  const clearInitialSettleTimers = useCallback(() => {
    const timers = initialSettleTimersRef.current;
    if (timers.quiet !== null) {
      clearTimeout(timers.quiet);
      timers.quiet = null;
    }
    if (timers.softCap !== null) {
      clearTimeout(timers.softCap);
      timers.softCap = null;
    }
    if (timers.emptyFrame !== null) {
      cancelAnimationFrame(timers.emptyFrame);
      timers.emptyFrame = null;
    }
  }, []);

  const finishInitialSettle = useCallback(() => {
    if (initialSettledRef.current || !contentReadyRef.current) return;
    initialSettledRef.current = true;
    clearInitialSettleTimers();
    onInitialSettleRef.current?.(feedThreadKeyRef.current);
  }, [clearInitialSettleTimers]);

  const recordInitialSettleActivity = useCallback(() => {
    if (initialSettledRef.current || !contentReadyRef.current) return;
    const timers = initialSettleTimersRef.current;
    if (timers.emptyFrame !== null) {
      cancelAnimationFrame(timers.emptyFrame);
      timers.emptyFrame = null;
    }
    if (timers.quiet !== null) {
      clearTimeout(timers.quiet);
    }
    timers.quiet = setTimeout(finishInitialSettle, CHAT_LOAD_SETTLE_QUIET_MS);
    if (isWorkingRef.current && timers.softCap === null) {
      timers.softCap = setTimeout(finishInitialSettle, CHAT_LOAD_SETTLE_SOFT_CAP_MS);
    }
  }, [finishInitialSettle]);

  const handleInitialListLoad = useCallback(() => {
    initialListLoadedRef.current = true;
    recordInitialSettleActivity();
  }, [recordInitialSettleActivity]);

  const handleInitialListItemSizeChanged = useCallback(() => {
    initialListLoadedRef.current = true;
    recordInitialSettleActivity();
  }, [recordInitialSettleActivity]);

  useEffect(() => {
    if (lastResetFeedThreadKeyRef.current !== feedThreadKey) {
      lastResetFeedThreadKeyRef.current = feedThreadKey;
      initialSettledRef.current = false;
      initialListLoadedRef.current = false;
      clearInitialSettleTimers();
    }
    return () => {
      clearInitialSettleTimers();
    };
  }, [clearInitialSettleTimers, feedThreadKey]);

  useEffect(() => {
    const list = feedAvailable ? listRef.current : null;
    if (!list) return;
    const state = list.getState();
    followingListEnd.value = state.isAtEnd;
    return state.listen("isAtEnd", (atEnd) => {
      followingListEnd.value = atEnd;
    });
  }, [feedAvailable, followingListEnd, listMountKey, listRef]);

  useEffect(() => {
    if (!canSettleInitialLoad) {
      clearInitialSettleTimers();
      return;
    }
    if (initialSettledRef.current) {
      return;
    }
    if (presentedFeedLength === 0) {
      const timers = initialSettleTimersRef.current;
      if (timers.emptyFrame !== null) {
        cancelAnimationFrame(timers.emptyFrame);
      }
      timers.emptyFrame = requestAnimationFrame(() => {
        timers.emptyFrame = null;
        if (contentReadyRef.current && presentedFeedRef.current.length === 0) {
          finishInitialSettle();
        }
      });
      return;
    }
    if (initialListLoadedRef.current || viewportHeight > 0) {
      recordInitialSettleActivity();
    }
  }, [
    canSettleInitialLoad,
    clearInitialSettleTimers,
    feedThreadKey,
    finishInitialSettle,
    presentedFeedLength,
    presentedFeedRef,
    recordInitialSettleActivity,
    viewportHeight,
  ]);

  // The empty↔filled key remounts the list, which resets its imperative
  // content-inset override — and useKeyboardChatComposerInset (mounted above
  // the remount boundary) deduplicates by height, so it never re-reports the
  // composer inset to the fresh instance. Without this, the remounted list's
  // initial scroll-to-end computes with a zero end inset and rests one
  // composer-height short of the end. Layout effect: it must land before the
  // list's first positioning tick or the one-shot initial scroll misses it.
  useLayoutEffect(() => {
    const bottom = contentInsetEndAdjustment.value;
    if (bottom > 0) {
      listRef.current?.reportContentInset({ bottom });
    }
  }, [listMountKey, contentInsetEndAdjustment, listRef]);

  return {
    viewportWidth,
    viewportHeight,
    handleViewportLayout,
    handleScroll,
    feedItemLayoutTransition,
    handleInitialListLoad,
    handleInitialListItemSizeChanged,
  };
}
