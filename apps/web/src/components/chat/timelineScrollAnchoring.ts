export type TimelineScrollMode = "following-end" | "anchoring-new-turn" | "free-scrolling";

export const TIMELINE_USER_SCROLL_COOLDOWN_MS = 5_000;

export interface TimelineThreadScrollMemory {
  readonly scrollOffset: number;
  readonly followEnd: boolean;
}

export function resolveTimelineScrollSnapshotFollowEnd({
  isAtEnd,
  scrollMode,
}: {
  readonly isAtEnd: boolean | undefined;
  readonly scrollMode: TimelineScrollMode;
}): boolean {
  return isAtEnd === true || scrollMode === "following-end";
}

export function rememberTimelineThreadScroll(
  memories: Map<string, TimelineThreadScrollMemory>,
  threadKey: string,
  memory: TimelineThreadScrollMemory,
  maxEntries = 200,
): void {
  memories.delete(threadKey);
  memories.set(threadKey, memory);
  while (memories.size > Math.max(1, maxEntries)) {
    const oldestThreadKey = memories.keys().next().value;
    if (typeof oldestThreadKey !== "string") break;
    memories.delete(oldestThreadKey);
  }
}

export interface TimelineSendScrollPlan<TMessageId> {
  readonly mode: Extract<TimelineScrollMode, "following-end">;
  readonly anchorMessageId: TMessageId | null;
}

export function resolveTimelineSendScrollPlan<TMessageId>({
  messageId: _messageId,
}: {
  readonly messageId: TMessageId;
}): TimelineSendScrollPlan<TMessageId> {
  return { mode: "following-end", anchorMessageId: null };
}

export function shouldResumeTimelineLiveFollow({
  isAtEnd,
  manualNavigationActive,
  manualNavigationTowardEnd,
}: {
  readonly isAtEnd: boolean;
  readonly manualNavigationActive: boolean;
  readonly manualNavigationTowardEnd: boolean;
}): boolean {
  // LegendList reports a generous near-end zone rather than an exact bottom.
  // An upward wheel/touch gesture can therefore still report `isAtEnd=true`
  // for its first few frames. Letting that value immediately re-enable follow
  // races the gesture and lets the next streamed chunk pull the user back down.
  // A deliberate gesture toward newer content may resume as soon as it reaches
  // the end; older navigation must keep ownership of the viewport.
  return isAtEnd && (!manualNavigationActive || manualNavigationTowardEnd);
}

/**
 * Whether agent-driven timeline growth should skip its snap to the live edge.
 *
 * A scroll already in flight outranks new agent content for a short window: the
 * "am I still at the end?" signal lags the gesture, so without this, reading
 * back through a running turn gets yanked to the bottom every time a chunk
 * lands. Callers clear `lastUserScrollAt` on the gestures that mean "put me back
 * on the live edge" — sending, or explicitly jumping to the end — so those never
 * serve out the remainder of the window.
 */
export function shouldSuppressTimelineAutoScroll({
  lastUserScrollAt,
  nowMs,
  cooldownMs,
}: {
  readonly lastUserScrollAt: number | null;
  readonly nowMs: number;
  readonly cooldownMs: number;
}): boolean {
  if (lastUserScrollAt === null) return false;
  const elapsed = nowMs - lastUserScrollAt;
  // A clock that moved backwards (NTP correction, sleep/wake) must not strand
  // live-follow off for an unbounded stretch.
  if (elapsed < 0) return false;
  return elapsed < cooldownMs;
}

/**
 * Sending deliberately enables live-follow. Do not release that lock for
 * downward wheel motion (which is already asking to see newer content); only
 * an explicit gesture toward older content opts the user out.
 */
export function shouldReleaseTimelineLiveFollowForWheel(deltaY: number): boolean {
  return Number.isFinite(deltaY) && deltaY < 0;
}

/**
 * How far a finger must travel toward older content before a touch counts as
 * leaving the live edge. A tap or a resting thumb drifts a pixel or two, and
 * iOS doesn't start scrolling until the finger passes its own, larger slop, so
 * a smaller wobble moved nothing and must not stop following.
 */
export const TIMELINE_TOUCH_SLOP_PX = 4;

/**
 * On a touch surface, dragging a finger down moves the timeline toward older
 * content. Touch-start alone is not navigation and must not disable follow.
 */
export function shouldReleaseTimelineLiveFollowForTouch(
  previousTouchY: number | null,
  currentTouchY: number | null,
): boolean {
  return (
    previousTouchY !== null &&
    currentTouchY !== null &&
    Number.isFinite(previousTouchY) &&
    Number.isFinite(currentTouchY) &&
    currentTouchY > previousTouchY
  );
}

export type TimelineManualScrollDirection = "older" | "newer" | "stationary";

/**
 * Scroll events are the common denominator for wheel, touch, keyboard,
 * scrollbar dragging, and middle-button autoscroll. Input-specific handlers
 * claim ownership earlier when possible, while this direction check closes the
 * paths that do not expose their intent before the offset changes.
 */
export function resolveTimelineManualScrollDirection(
  previousOffset: number | null,
  currentOffset: number,
): TimelineManualScrollDirection {
  if (
    previousOffset === null ||
    !Number.isFinite(previousOffset) ||
    !Number.isFinite(currentOffset)
  ) {
    return "stationary";
  }
  const delta = currentOffset - previousOffset;
  if (delta < -0.5) return "older";
  if (delta > 0.5) return "newer";
  return "stationary";
}

/**
 * How close to the bottom a scroll toward newer content has to stop to count
 * as a return to the live edge. Stopping a few pixels short reads as "at the
 * bottom" to a person, and while a turn streams the true end keeps moving, so
 * requiring an exact match made people chase it.
 */
export const TIMELINE_END_REJOIN_PX = 48;

/**
 * Physical-bottom tolerance in CSS pixels. `scrollHeight` and `clientHeight`
 * are rounded integers while `scrollTop` can be fractional on 2x/3x Retina
 * screens (up to ~1.33px short at the clamped bottom when opposing integer
 * roundings combine with subpixel clamping), while a deliberate 2px upward
 * move stays strictly outside this band.
 */
export const TIMELINE_PHYSICAL_END_EPSILON_PX = 1.5;

/**
 * Whether the person's own scrolling has brought them back to the live edge.
 * Only motion toward newer content can rejoin from inside the zone: someone
 * scrolling up a few pixels is leaving on purpose and must not be pulled back.
 */
export function shouldRejoinTimelineEnd(input: {
  readonly direction: TimelineManualScrollDirection | null;
  readonly isAtEnd: boolean | undefined;
  readonly distanceFromEnd: number | null;
}): boolean {
  if (input.direction !== "newer") return false;
  return (
    input.isAtEnd === true ||
    (input.distanceFromEnd !== null && input.distanceFromEnd <= TIMELINE_END_REJOIN_PX)
  );
}

export function resolveTimelineKeyboardScrollDirection(input: {
  readonly key: string;
  readonly shiftKey: boolean;
}): Exclude<TimelineManualScrollDirection, "stationary"> | null {
  if (input.key === "ArrowUp" || input.key === "PageUp" || input.key === "Home") {
    return "older";
  }
  if (input.key === " " && input.shiftKey) {
    return "older";
  }
  if (
    input.key === "ArrowDown" ||
    input.key === "PageDown" ||
    input.key === "End" ||
    input.key === " "
  ) {
    return "newer";
  }
  return null;
}

export function shouldCommitTimelineOlderNavigation({
  olderNavigationIntent,
  isAtEnd,
}: {
  readonly olderNavigationIntent: boolean;
  readonly isAtEnd: boolean | undefined;
}): boolean {
  return olderNavigationIntent && isAtEnd === false;
}

/**
 * LegendList's visible-content anchoring and end-following are competing
 * position owners. While following the live edge, preserving the previously
 * visible row can restore a removed/folded row near the start of a long
 * thread. Only preserve visible content after the user explicitly leaves the
 * live edge.
 */
export function shouldMaintainTimelineVisibleContentPosition({
  followEnd,
}: {
  readonly followEnd: boolean;
}): boolean {
  return !followEnd;
}

export interface TimelineListMeasurementState {
  readonly data: readonly unknown[];
  readonly scroll: number;
  readonly scrollLength: number;
  readonly positionAtIndex: (index: number) => number | undefined;
  readonly sizeAtIndex: (index: number) => number | undefined;
}

export interface AnchoredTurnMetrics {
  readonly anchorTop: number;
  readonly lastBottom: number;
  readonly turnHeight: number;
  readonly usableViewportHeight: number;
  readonly visibleUsableBottom: number;
  readonly overflowsUsableViewport: boolean;
  readonly targetScrollToRevealEnd: number;
  readonly scrollDeltaToRevealEnd: number;
}

export function getRowBottom(state: TimelineListMeasurementState, index: number): number | null {
  const top = state.positionAtIndex(index);
  const height = state.sizeAtIndex(index);
  if (
    typeof top !== "number" ||
    typeof height !== "number" ||
    !Number.isFinite(top) ||
    !Number.isFinite(height)
  ) {
    return null;
  }

  return top + Math.max(1, height);
}

export function getAnchoredTurnMetrics({
  state,
  anchorIndex,
  composerOverlayHeight,
  anchorOffset,
}: {
  readonly state: TimelineListMeasurementState;
  readonly anchorIndex: number;
  readonly composerOverlayHeight: number;
  readonly anchorOffset: number;
}): AnchoredTurnMetrics | null {
  if (state.data.length === 0) {
    return null;
  }

  const boundedAnchorIndex = Math.max(0, Math.min(anchorIndex, state.data.length - 1));
  const anchorTop = state.positionAtIndex(boundedAnchorIndex);
  const lastBottom = getRowBottom(state, state.data.length - 1);
  if (typeof anchorTop !== "number" || !Number.isFinite(anchorTop) || lastBottom === null) {
    return null;
  }

  const usableViewportHeight = Math.max(
    0,
    state.scrollLength - composerOverlayHeight - anchorOffset,
  );
  const turnHeight = Math.max(0, lastBottom - anchorTop);
  const visibleUsableBottom = state.scroll + usableViewportHeight;
  const targetScrollToRevealEnd = Math.max(0, lastBottom - usableViewportHeight);
  const scrollDeltaToRevealEnd = Math.max(0, targetScrollToRevealEnd - state.scroll);

  return {
    anchorTop,
    lastBottom,
    turnHeight,
    usableViewportHeight,
    visibleUsableBottom,
    overflowsUsableViewport: turnHeight > usableViewportHeight,
    targetScrollToRevealEnd,
    scrollDeltaToRevealEnd,
  };
}

/**
 * Whether a content resize may snap the timeline back to the live edge.
 *
 * Following the live edge is re-asserted whenever a row changes size, which
 * during a streaming turn is continuously. That correction competes with the
 * person scrolling: a drag toward older content raises the intent flag, but
 * the very next resize scrolls to the end again, and the position lands back
 * at the bottom before the scroll handler ever observes the list having left
 * it. On a touch surface that happens on nearly every frame of a momentum
 * scroll, so the timeline repeatedly hauls itself back down.
 *
 * A gesture in progress, or an intent already raised, means the position is
 * the user's to decide until they return to the end themselves.
 */
export function shouldSnapTimelineToEndOnResize(input: {
  readonly followEnd: boolean;
  readonly userGestureActive: boolean;
  readonly olderNavigationIntent: boolean;
  readonly manualFollowSuppressed?: boolean;
}): boolean {
  if (!input.followEnd) return false;
  return !input.userGestureActive && !input.olderNavigationIntent && !input.manualFollowSuppressed;
}

/**
 * Whether sitting at the end should discard a pending older-navigation intent.
 *
 * The intent is cleared when the list is at the end so a drag that never
 * actually left the bottom does not disable following. But a *programmatic*
 * snap back to the end also reports `isAtEnd`, and clearing on that throws
 * away the gesture that was still underway — which is the other half of the
 * timeline fighting the scroll. While a finger is down, the position is not
 * settled and says nothing about what the user wants.
 */
export function shouldClearOlderNavigationIntent(input: {
  readonly isAtEnd: boolean | undefined;
  readonly userGestureActive: boolean;
  readonly manualFollowSuppressed?: boolean;
}): boolean {
  return input.isAtEnd === true && !input.userGestureActive && !input.manualFollowSuppressed;
}

/**
 * How long after the last scroll event a touch gesture is still treated as
 * in progress.
 *
 * `touchend` does not mean the scroll ended. iOS keeps the list moving under
 * momentum for seconds afterwards, and every row measured during that glide
 * fires an item-size change. The guards that protect the user's position —
 * see {@link shouldSnapTimelineToEndOnResize}, whose own comment warns that
 * a resize snap "happens on nearly every frame of a momentum scroll, so the
 * timeline repeatedly hauls itself back down" — all key off
 * `userGestureActive`, which went false the instant the finger lifted. So the
 * protection covered the drag and then switched itself off for exactly the
 * part of the scroll the user still perceives as theirs, which is why the
 * view shifted while scrolling up on iOS but sat still on a trackpad.
 *
 * 150ms is comfortably longer than the ~16ms scroll-event cadence of a glide
 * and short enough that a settled list stops being treated as gesturing.
 */
export const TIMELINE_MOMENTUM_SETTLE_MS = 150;

/**
 * Failsafe deadline when a browser exposes `scrollend` but omits the event
 * (for example iOS Safari stopping on a clamped edge or cancelling overscroll
 * bounce). Long enough to preserve real compositor momentum gaps — including
 * 400ms+ main-thread render pauses when mounting rows on a phone — while still
 * ensuring scrolling to the bottom never deadlocks gesture ownership.
 */
export const TIMELINE_NATIVE_SCROLL_END_FALLBACK_MS = 1_200;
