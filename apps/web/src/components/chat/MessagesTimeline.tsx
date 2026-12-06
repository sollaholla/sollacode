import { isOrchestratorThreadId } from "@t3tools/shared/orchestratorIds";
import {
  repliesByMessageId,
  repliesSignature,
} from "@t3tools/client-runtime/state/message-replies";
import { type TurnFileReference } from "@t3tools/client-runtime/state/turn-file-references";
import {
  type EnvironmentId,
  type MessageId,
  type ServerProviderSkill,
  type ServerProviderSlashCommand,
  type TurnId,
} from "@t3tools/contracts";
import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent as ReactPointerEvent,
  type TouchEvent as ReactTouchEvent,
  type WheelEvent as ReactWheelEvent,
} from "react";
import { flushSync } from "react-dom";
import { LegendList, type LegendListRef } from "@legendapp/list/react";
import {
  CHAT_LOAD_SETTLE_QUIET_MS,
  CHAT_LOAD_SETTLE_SOFT_CAP_MS,
} from "@t3tools/shared/chatLoadOverlay";
import { buildEditedMessageLinks, editedMessagesSignature } from "@t3tools/shared/messageEdit";
import { deriveTimelineEntries } from "../../session-logic";
import { type TurnDiffSummary } from "../../types";
import { type DiffThemeName } from "../../lib/diffRendering";
import { FastForwardIcon, LoaderCircleIcon } from "lucide-react";
import { ExpandedImagePreview } from "./ExpandedImagePreview";
import { timelineImagePreview } from "./timelineImageGallery";
import { type ProposedPlanImplementTarget } from "./ProposedPlanCard";
import type { ProposedPlanStatus } from "@t3tools/shared/proposedPlans";
import {
  deriveMessagesTimelineRows,
  deriveTimelineMinimapItems,
  resolveTimelineDrawDistance,
  resolveTimelineIsExactlyAtEnd,
  resolveTimelineMinimapHasPersistentGutter,
  resolveTimelineMinimapHitStripWidth,
  sameSetContents,
  sameTurnFileReferences,
  type MessagesTimelineRow,
  type TimelineLatestTurn,
} from "./MessagesTimeline.logic";
import {
  shouldCommitTimelineOlderNavigation,
  shouldMaintainTimelineVisibleContentPosition,
  shouldClearOlderNavigationIntent,
  resolveTimelineKeyboardScrollDirection,
  resolveTimelineManualScrollDirection,
  shouldReleaseTimelineLiveFollowForTouch,
  shouldRejoinTimelineEnd,
  shouldSnapTimelineToEndOnResize,
  TIMELINE_END_REJOIN_PX,
  TIMELINE_MOMENTUM_SETTLE_MS,
  TIMELINE_NATIVE_SCROLL_END_FALLBACK_MS,
  TIMELINE_PHYSICAL_END_EPSILON_PX,
  TIMELINE_TOUCH_SLOP_PX,
  shouldReleaseTimelineLiveFollowForWheel,
  type TimelineManualScrollDirection,
} from "./timelineScrollAnchoring";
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
  timelineMeasurementsMatch,
} from "./timelineViewport";
import {
  installTimelineScrollDiagnostics,
  isTimelineScrollDiagnosticsEnabled,
  withTimelineScrollWriter,
} from "./timelineScrollDiagnostics";
import { type UnsentMessage } from "../../messageDelivery";
import { cn } from "~/lib/utils";
import { type TimestampFormat } from "@t3tools/contracts/settings";
import { stackedThreadToast, toastManager } from "../ui/toast";

import {
  EMPTY_DELIVERED_MESSAGE_IDS,
  EMPTY_PROPOSED_PLAN_MARKDOWNS,
  EMPTY_PROPOSED_PLAN_STATUSES,
  EMPTY_TIMELINE_SKILLS,
  EMPTY_TIMELINE_SLASH_COMMANDS,
  EMPTY_TURN_REFERENCES,
  getItemType,
  keyExtractor,
  noopSendAgain,
  resolveTimelineRowHeight,
  resolveTimelineRowTop,
  TimelineHighlightedMessageCtx,
  TimelineRowActivityCtx,
  TimelineRowCtx,
  useSameContents,
  useStableRows,
  type TimelineRowActivityState,
  type TimelineRowSharedState,
} from "./timeline/timelineContexts";
import { TimelineMinimap } from "./timeline/TimelineMinimap";
import { TimelineRowContent } from "./timeline/TimelineRows";

export {
  USER_MESSAGE_IMAGE_RETRY_DELAYS_MS,
  USER_MESSAGE_IMAGE_STALL_MS,
  UserMessageImageGrid,
} from "./timeline/TimelineUserMessageParts";
export { ToolOutputViewer } from "./timeline/TimelineWorkEntryRow";

const TIMELINE_LIST_FOOTER = <div className="h-3 sm:h-4" data-timeline-footer />;

// ---------------------------------------------------------------------------
// Props (public API)
// ---------------------------------------------------------------------------

interface MessagesTimelineProps {
  turnFileReferences?: ReadonlyMap<string, ReadonlyArray<TurnFileReference>>;
  isWorking: boolean;
  /** Auto-resume gap: latest turn settled but the server will start a continuation turn. */
  pendingContinuation?: boolean;
  workingStatusLabel?: string | null;
  /**
   * The environment hosting this thread is offline or reconnecting, so its
   * state is last-known rather than live.
   */
  environmentUnreachable?: boolean;
  activeTurnInProgress: boolean;
  activeTurnStartedAt: string | null;
  listRef: React.RefObject<LegendListRef | null>;
  timelineEntries: ReturnType<typeof deriveTimelineEntries>;
  latestTurn: TimelineLatestTurn | null;
  runningTurnId: TurnId | null;
  turnDiffSummaryByAssistantMessageId: Map<MessageId, TurnDiffSummary>;
  routeThreadKey: string;
  onOpenTurnDiff: (turnId: TurnId, filePath?: string) => void;
  revertTurnCountByUserMessageId: Map<MessageId, number>;
  onRevertUserMessage: (messageId: MessageId) => void;
  onEditUserMessage?:
    | ((input: {
        readonly messageId: MessageId;
        readonly originalText: string;
        readonly editedText: string;
      }) => Promise<boolean>)
    | undefined;
  onReplyToMessage?: ((text: string) => void) | undefined;
  onDeleteMessage?: (messageId: MessageId) => void;
  isRevertingCheckpoint: boolean;
  onImageExpand: (preview: ExpandedImagePreview) => void;
  activeThreadEnvironmentId: EnvironmentId;
  markdownCwd: string | undefined;
  resolvedTheme: "light" | "dark";
  diffThemeName: DiffThemeName;
  timestampFormat: TimestampFormat;
  workspaceRoot: string | undefined;
  skills?: ReadonlyArray<Pick<ServerProviderSkill, "name" | "displayName">>;
  slashCommands?: ReadonlyArray<ServerProviderSlashCommand>;
  deliveredMessageIds?: ReadonlySet<string>;
  newestUserMessageId?: MessageId | null;
  pendingMessageIds?: ReadonlySet<string>;
  deliveryProviderName?: string;
  deliveryReceiptsExpected?: boolean;
  unsentMessage?: UnsentMessage | null;
  sendingAgainMessageIds?: ReadonlySet<string>;
  onSendAgain?: (messageId: MessageId) => void;
  followEnd?: boolean;
  initialScrollAtEnd?: boolean;
  initialScrollOffset?: number | null;
  onIsAtEndChange: (isAtEnd: boolean) => void;
  onManualNavigation: (towardEnd?: boolean) => void;
  onScrollStateChange: (state: {
    readonly scrollOffset: number;
    readonly isAtEnd: boolean | undefined;
  }) => void;
  hideEmptyPlaceholder?: boolean;
  topFadeEnabled?: boolean;
  onCompactAndContinue: () => void;
  isCompactAndContinueBusy: boolean;
  resumableAssistantMessageId: MessageId | null;
  resumableRuntimeErrorActivityId: string | null;
  onResumeIncompleteTurn: () => void;
  isResumeIncompleteTurnBusy: boolean;
  isResumeIncompleteTurnDisabled: boolean;
  hasOlderHistory?: boolean;
  olderHistoryMessageCount?: number;
  olderHistoryLoading?: boolean;
  onLoadOlderHistory?: () => void;
  proposedPlanStatuses?: ReadonlyMap<string, ProposedPlanStatus>;
  /** Each plan's trimmed markdown. Must keep a stable identity, like the statuses. */
  proposedPlanMarkdowns?: ReadonlySet<string>;
  /** Must keep a stable identity: it reaches every row through shared state. */
  onImplementProposedPlan?: (planId: string, target: ProposedPlanImplementTarget) => void;
  /** Whether initial load/measurement settle detection may complete for this mount. */
  canSettleInitialLoad?: boolean;
  /** Fires once per thread mount after initial layout and scroll reconciliation settle. */
  onInitialSettle?: () => void;
}

// ---------------------------------------------------------------------------
// MessagesTimeline — list owner
// ---------------------------------------------------------------------------

export const MessagesTimeline = memo(function MessagesTimeline({
  isWorking,
  pendingContinuation = false,
  workingStatusLabel = null,
  environmentUnreachable = false,
  activeTurnInProgress,
  activeTurnStartedAt,
  listRef,
  timelineEntries,
  latestTurn,
  runningTurnId,
  turnDiffSummaryByAssistantMessageId,
  turnFileReferences = EMPTY_TURN_REFERENCES,
  routeThreadKey,
  onOpenTurnDiff,
  revertTurnCountByUserMessageId,
  onRevertUserMessage,
  onEditUserMessage,
  onReplyToMessage,
  onDeleteMessage,
  isRevertingCheckpoint,
  onImageExpand,
  activeThreadEnvironmentId,
  markdownCwd,
  resolvedTheme,
  diffThemeName,
  timestampFormat,
  workspaceRoot,
  skills = EMPTY_TIMELINE_SKILLS,
  slashCommands = EMPTY_TIMELINE_SLASH_COMMANDS,
  deliveredMessageIds = EMPTY_DELIVERED_MESSAGE_IDS,
  newestUserMessageId = null,
  pendingMessageIds = EMPTY_DELIVERED_MESSAGE_IDS,
  deliveryProviderName = "provider CLI",
  deliveryReceiptsExpected = false,
  unsentMessage = null,
  sendingAgainMessageIds = EMPTY_DELIVERED_MESSAGE_IDS,
  onSendAgain = noopSendAgain,
  followEnd = true,
  initialScrollAtEnd = true,
  initialScrollOffset = null,
  onIsAtEndChange,
  onManualNavigation,
  onScrollStateChange,
  hideEmptyPlaceholder = false,
  topFadeEnabled = false,
  onCompactAndContinue,
  isCompactAndContinueBusy,
  resumableAssistantMessageId,
  resumableRuntimeErrorActivityId,
  onResumeIncompleteTurn,
  isResumeIncompleteTurnBusy,
  isResumeIncompleteTurnDisabled,
  hasOlderHistory = false,
  olderHistoryMessageCount = 0,
  olderHistoryLoading = false,
  onLoadOlderHistory,
  proposedPlanStatuses = EMPTY_PROPOSED_PLAN_STATUSES,
  proposedPlanMarkdowns = EMPTY_PROPOSED_PLAN_MARKDOWNS,
  onImplementProposedPlan,
  canSettleInitialLoad = true,
  onInitialSettle,
}: MessagesTimelineProps) {
  const drawDistance = resolveTimelineDrawDistance(
    typeof window !== "undefined" && window.desktopBridge !== undefined,
  );
  const [expandedTurnIds, setExpandedTurnIds] = useState<ReadonlySet<TurnId>>(new Set());
  const [expandedWorkGroupIds, setExpandedWorkGroupIds] = useState<ReadonlySet<string>>(new Set());
  const [expandedThoughtIds, setExpandedThoughtIds] = useState<ReadonlySet<string>>(new Set());
  const [minimapStripMap] = useState(() => new Map<string, HTMLSpanElement>());

  const onToggleTurnFold = useCallback((turnIds: readonly TurnId[]) => {
    setExpandedTurnIds((existing) => {
      const next = new Set(existing);
      const allOpen = turnIds.every((turnId) => next.has(turnId));
      for (const turnId of turnIds) {
        if (allOpen) next.delete(turnId);
        else next.add(turnId);
      }
      return next;
    });
  }, []);
  const onToggleWorkGroup = useCallback((groupId: string) => {
    setExpandedWorkGroupIds((existing) => {
      const next = new Set(existing);
      if (next.has(groupId)) next.delete(groupId);
      else next.add(groupId);
      return next;
    });
  }, []);
  const onToggleThought = useCallback((rowId: string) => {
    setExpandedThoughtIds((existing) => {
      const next = new Set(existing);
      if (next.has(rowId)) next.delete(rowId);
      else next.add(rowId);
      return next;
    });
  }, []);

  // Pressing Stop leaves that turn expanded so the person keeps their place.
  // Manual collapse still wins. Adjusting state synchronously during render
  // prevents a one-frame collapse-and-reexpand thrash in the virtualized list
  // when a running turn is interrupted. A turn their own message cut short
  // needs no memory here: `deriveTurnFolds` keeps it open while the
  // replacement works.
  const [observedLatestTurn, setObservedLatestTurn] = useState(latestTurn);
  if (observedLatestTurn !== latestTurn) {
    setObservedLatestTurn(latestTurn);
    if (
      observedLatestTurn?.state === "running" &&
      latestTurn?.turnId === observedLatestTurn.turnId &&
      latestTurn.state === "interrupted" &&
      !expandedTurnIds.has(latestTurn.turnId)
    ) {
      const turnId = latestTurn.turnId;
      setExpandedTurnIds((existing) => new Set(existing).add(turnId));
    }
  }

  // The orchestrator's single permanent thread is the only one that holds many
  // separate conversations; everywhere else a thread *is* the conversation.
  const isOrchestratorTimeline = useMemo(() => {
    const parsed = parseScopedThreadKey(routeThreadKey);
    return parsed !== null && isOrchestratorThreadId(parsed.threadId);
  }, [routeThreadKey]);

  const rawRows = useMemo(
    () =>
      deriveMessagesTimelineRows({
        timelineEntries,
        latestTurn,
        runningTurnId,
        expandedTurnIds,
        expandedWorkGroupIds,
        expandedThoughtIds,
        isWorking,
        pendingContinuation,
        activeTurnStartedAt,
        turnDiffSummaryByAssistantMessageId,
        revertTurnCountByUserMessageId,
        showConversationBoundaries: isOrchestratorTimeline,
      }),
    [
      timelineEntries,
      latestTurn,
      runningTurnId,
      expandedTurnIds,
      expandedWorkGroupIds,
      expandedThoughtIds,
      isWorking,
      pendingContinuation,
      workingStatusLabel,
      activeTurnStartedAt,
      turnDiffSummaryByAssistantMessageId,
      revertTurnCountByUserMessageId,
      isOrchestratorTimeline,
    ],
  );
  const rows = useStableRows(rawRows);
  const canSettleInitialLoadRef = useRef(canSettleInitialLoad);
  const isWorkingRef = useRef(isWorking);
  const onInitialSettleRef = useRef(onInitialSettle);
  const rowsLengthRef = useRef(rows.length);
  useLayoutEffect(() => {
    canSettleInitialLoadRef.current = canSettleInitialLoad;
    isWorkingRef.current = isWorking;
    onInitialSettleRef.current = onInitialSettle;
    rowsLengthRef.current = rows.length;
  }, [canSettleInitialLoad, isWorking, onInitialSettle, rows.length]);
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
          schedulePositionReconcileRef.current(false);
          recordInitialSettleActivityRef.current();
          return;
        }
      }
      initialSettledRef.current = true;
      clearInitialSettleTimers();
      onInitialSettleRef.current?.();
      if (restoreVerdictRef.current === "waiting") {
        restoreVerdictRef.current = "ready";
        schedulePositionReconcileRef.current(false);
      }
    },
    [clearInitialSettleTimers],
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
  const minimapItems = useMemo(() => deriveTimelineMinimapItems(rows), [rows]);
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
    [cancelPositionReconcile, onManualNavigation],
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
      clearManualFollowSuppression,
      deferPositionReconcile,
      endGestureWhenMomentumSettles,
      minimapItems,
      minimapStripMap,
      onIsAtEndChange,
      onManualNavigation,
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
        schedulePositionReconcileRef.current(false);
      }
    }
  }, [
    claimScrollbarDragIfEligible,
    endGestureWhenMomentumSettles,
    handleScroll,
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
        schedulePositionReconcileRef.current(false);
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
    settleUserGesture,
    timelineViewportElement,
    userGestureActive,
  ]);
  const listHeader = useMemo(
    () => (
      <div className={topFadeEnabled ? "pb-3 pt-10 sm:pt-12" : "py-3 sm:py-4"}>
        {hasOlderHistory ? (
          <button
            type="button"
            className="mx-auto flex min-h-9 items-center gap-2 rounded-full border border-border bg-card px-3 py-1.5 text-muted-foreground text-xs  transition-colors hover:border-border hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            disabled={olderHistoryLoading}
            onClick={onLoadOlderHistory}
          >
            {olderHistoryLoading ? (
              <LoaderCircleIcon aria-hidden className="size-3.5 animate-spin" />
            ) : (
              <FastForwardIcon aria-hidden className="size-3.5 rotate-180" />
            )}
            {olderHistoryLoading
              ? "Loading earlier history…"
              : olderHistoryMessageCount > 0
                ? `Load ${olderHistoryMessageCount.toLocaleString()} earlier messages`
                : "Load earlier history"}
          </button>
        ) : null}
      </div>
    ),
    [
      hasOlderHistory,
      olderHistoryLoading,
      olderHistoryMessageCount,
      onLoadOlderHistory,
      topFadeEnabled,
    ],
  );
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
          schedulePositionReconcileRef.current(false);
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
      if (!initialSettledRef.current && canSettleInitialLoadRef.current) {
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
            schedulePositionReconcileRef.current(false);
          }
        }
      }
    },
    [
      clearManualFollowSuppression,
      deferPositionReconcile,
      finishInitialSettle,
      handleScroll,
      initialScrollOffset,
      onIsAtEndChange,
      onManualNavigation,
      recordInitialSettleActivity,
      userGestureActive,
    ],
  );
  const reconcilePositionRef = useRef(reconcilePosition);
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
  const schedulePositionReconcileRef = useRef(schedulePositionReconcile);
  useLayoutEffect(() => {
    reconcilePositionRef.current = reconcilePosition;
    schedulePositionReconcileRef.current = schedulePositionReconcile;
    flushDeferredPositionReconcileRef.current = () => {
      const restoreSavedOffset = pendingPositionReconcileRef.current;
      if (restoreSavedOffset === null) return;
      pendingPositionReconcileRef.current = null;
      schedulePositionReconcile(restoreSavedOffset);
    };
  }, [reconcilePosition, schedulePositionReconcile]);
  const handleTimelineLoad = useCallback(() => {
    listLoadedRef.current = true;
    measurementRetryCountRef.current = 0;
    schedulePositionReconcile(true);
  }, [schedulePositionReconcile]);
  const handleTimelineItemSizeChanged = useCallback(() => {
    // LegendList reports the size before committing its new row positions.
    // The content observer below also catches image loads and footer changes.
    listLoadedRef.current = true;
    measurementRetryCountRef.current = 0;
    schedulePositionReconcile(false);
  }, [schedulePositionReconcile]);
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
    [claimManualNavigation, clearNativeScrollFallbackTimer, schedulePositionReconcile],
  );
  useEffect(
    () => () => {
      pendingPositionReconcileRef.current = null;
      cancelPositionReconcile();
      clearInitialSettleTimers();
    },
    [cancelPositionReconcile, clearInitialSettleTimers],
  );
  const rendersTimelineList = rows.length > 0 || isWorking;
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
  }, [clearInitialSettleTimers, initialScrollOffset, routeThreadKey]);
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
    if (rows.length === 0) {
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
    routeThreadKey,
    rows.length,
    schedulePositionReconcile,
  ]);
  const previousTouchYRef = useRef<number | null>(null);
  // Highest finger position since the last move toward newer content. Travel
  // toward older content is measured from here, so a wobble cannot add up.
  const touchOlderOriginYRef = useRef<number | null>(null);
  const pointerInsideTimelineRef = useRef(false);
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
    [claimManualNavigation, endGestureWhenMomentumSettles],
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
    [clearNativeScrollFallbackTimer],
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
    [claimManualNavigation],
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
    [claimManualNavigation, endGestureWhenMomentumSettles],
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
  }, [clearNativeScrollFallbackTimer]);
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
    [beginMouseScrollGesture],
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
    [beginMouseScrollGesture],
  );
  const handlePointerEnd = useCallback(() => {
    if (!pointerInsideTimelineRef.current) {
      pointerOverScrollbarRef.current = false;
    }
    if (!pointerActiveRef.current) return;
    pointerActiveRef.current = false;
    endGestureWhenMomentumSettles();
  }, [endGestureWhenMomentumSettles]);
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
  }, [claimManualNavigation, endGestureWhenMomentumSettles, timelineViewportElement]);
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
  }, [rendersTimelineList, timelineViewportElement]);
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

  // Pinned to the route key rather than re-parsed with the shared state: a
  // fresh object here reached every message's markdown as a "new" thread and
  // remounted its DOM, which is what wiped a text selection on mouse-up.
  const threadRef = useMemo(() => parseScopedThreadKey(routeThreadKey), [routeThreadKey]);
  // Read when an image is opened rather than on every render: the gallery is
  // built from the whole conversation, which changes with each streamed event.
  const timelineEntriesRef = useRef(timelineEntries);
  useLayoutEffect(() => {
    timelineEntriesRef.current = timelineEntries;
  }, [timelineEntries]);
  const [unavailableImageIds, setUnavailableImageIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  useEffect(() => {
    setUnavailableImageIds(new Set());
  }, [routeThreadKey]);
  const unavailableImageIdsRef = useRef(unavailableImageIds);
  useLayoutEffect(() => {
    unavailableImageIdsRef.current = unavailableImageIds;
  }, [unavailableImageIds]);
  const onMarkImageUnavailable = useCallback(
    (imageId: string) =>
      setUnavailableImageIds((previous) =>
        previous.has(imageId) ? previous : new Set(previous).add(imageId),
      ),
    [],
  );
  const onOpenTimelineImage = useCallback(
    (imageId: string, fallback: ExpandedImagePreview) =>
      onImageExpand(
        timelineImagePreview(
          timelineEntriesRef.current,
          { environmentId: activeThreadEnvironmentId, threadId: threadRef?.threadId ?? null },
          imageId,
          fallback,
          unavailableImageIdsRef.current,
        ),
      ),
    [activeThreadEnvironmentId, onImageExpand, threadRef],
  );
  // ChatView rebuilds these collections on every streamed update. Every row
  // reads the shared state, so a new identity with the same contents would
  // re-render each mounted row for nothing.
  const stableTurnFileReferences = useSameContents(turnFileReferences, sameTurnFileReferences);
  const stableDeliveredMessageIds = useSameContents(deliveredMessageIds, sameSetContents);
  const stablePendingMessageIds = useSameContents(pendingMessageIds, sameSetContents);
  // Rebuilt only when a reply arrives: replies are posted whole and never
  // stream, so streamed text elsewhere leaves the map (and every row) alone.
  const timelineMessages = timelineEntries.flatMap((entry) =>
    entry.kind === "message" ? [entry.message] : [],
  );
  const repliesByTarget = useSameContents(
    {
      signature: repliesSignature(timelineMessages),
      byTarget: repliesByMessageId(timelineMessages),
    },
    (previous, next) => previous.signature === next.signature,
  ).byTarget;
  const editsByOriginalId = useSameContents(
    {
      signature: editedMessagesSignature(timelineMessages),
      byOriginal: buildEditedMessageLinks(timelineMessages).editsByOriginalId,
    },
    (previous, next) => previous.signature === next.signature,
  ).byOriginal;
  const [highlightedMessageId, setHighlightedMessageId] = useState<MessageId | null>(null);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    return () => {
      if (highlightTimerRef.current !== null) {
        clearTimeout(highlightTimerRef.current);
      }
    };
  }, []);
  const rowsRef = useRef(rows);
  useLayoutEffect(() => {
    rowsRef.current = rows;
  }, [rows]);
  const onScrollToMessage = useCallback(
    (targetMessageId: MessageId) => {
      const rowIndex = rowsRef.current.findIndex(
        (candidate) => candidate.kind === "message" && candidate.message.id === targetMessageId,
      );
      if (rowIndex < 0) {
        toastManager.add(
          stackedThreadToast({
            type: "info",
            title: "Message not in view",
            description: "That message is in earlier history — load older messages to jump to it.",
          }),
        );
        return;
      }
      claimManualNavigation(false);
      void listRef.current?.scrollToIndex({
        index: rowIndex,
        animated: true,
        viewPosition: 0.35,
      });
      setHighlightedMessageId(targetMessageId);
      if (highlightTimerRef.current !== null) {
        clearTimeout(highlightTimerRef.current);
      }
      highlightTimerRef.current = setTimeout(() => {
        setHighlightedMessageId((current) => (current === targetMessageId ? null : current));
        highlightTimerRef.current = null;
      }, 1_600);
    },
    [claimManualNavigation, listRef],
  );
  const sharedState = useMemo<TimelineRowSharedState>(
    () => ({
      turnFileReferences: stableTurnFileReferences,
      timestampFormat,
      routeThreadKey,
      threadRef,
      markdownCwd,
      resolvedTheme,
      diffThemeName,
      workspaceRoot,
      skills,
      slashCommands,
      deliveredMessageIds: stableDeliveredMessageIds,
      repliesByMessageId: repliesByTarget,
      editsByOriginalId,
      newestUserMessageId,
      pendingMessageIds: stablePendingMessageIds,
      deliveryProviderName,
      deliveryReceiptsExpected,
      unsentMessage,
      sendingAgainMessageIds,
      onSendAgain,
      activeThreadEnvironmentId,
      onRevertUserMessage,
      onEditUserMessage,
      onScrollToMessage,
      onReplyToMessage,
      onDeleteMessage,
      onImageExpand,
      onOpenTimelineImage,
      unavailableImageIds,
      onMarkImageUnavailable,
      onOpenTurnDiff,
      onToggleTurnFold,
      onToggleWorkGroup,
      onToggleThought,
      onCompactAndContinue,
      isCompactAndContinueBusy,
      resumableAssistantMessageId,
      resumableRuntimeErrorActivityId,
      onResumeIncompleteTurn,
      isResumeIncompleteTurnBusy,
      isResumeIncompleteTurnDisabled,
      proposedPlanStatuses,
      proposedPlanMarkdowns,
      onImplementProposedPlan: onImplementProposedPlan ?? null,
    }),
    [
      stableTurnFileReferences,
      timestampFormat,
      routeThreadKey,
      threadRef,
      markdownCwd,
      resolvedTheme,
      diffThemeName,
      workspaceRoot,
      skills,
      slashCommands,
      stableDeliveredMessageIds,
      repliesByTarget,
      editsByOriginalId,
      newestUserMessageId,
      stablePendingMessageIds,
      deliveryProviderName,
      deliveryReceiptsExpected,
      unsentMessage,
      sendingAgainMessageIds,
      onSendAgain,
      activeThreadEnvironmentId,
      onRevertUserMessage,
      onEditUserMessage,
      onScrollToMessage,
      onReplyToMessage,
      onDeleteMessage,
      onImageExpand,
      onOpenTimelineImage,
      unavailableImageIds,
      onMarkImageUnavailable,
      onOpenTurnDiff,
      onToggleTurnFold,
      onToggleWorkGroup,
      onToggleThought,
      onCompactAndContinue,
      isCompactAndContinueBusy,
      resumableAssistantMessageId,
      resumableRuntimeErrorActivityId,
      onResumeIncompleteTurn,
      isResumeIncompleteTurnBusy,
      isResumeIncompleteTurnDisabled,
      proposedPlanStatuses,
      proposedPlanMarkdowns,
      onImplementProposedPlan,
    ],
  );
  const activityState = useMemo<TimelineRowActivityState>(
    () => ({
      isWorking,
      workingStatusLabel,
      environmentUnreachable,
      isRevertingCheckpoint,
      activeTurnInProgress,
      latestTurnId: latestTurn?.turnId ?? null,
    }),
    [
      activeTurnInProgress,
      environmentUnreachable,
      isRevertingCheckpoint,
      isWorking,
      latestTurn?.turnId,
      workingStatusLabel,
    ],
  );

  // Stable renderItem — no closure deps. Row components read shared state
  // from TimelineRowCtx, which propagates through LegendList's memo.
  const renderItem = useCallback(
    ({ item }: { item: MessagesTimelineRow }) => (
      <div
        className={cn(
          "mx-auto w-full min-w-0 max-w-3xl overflow-x-clip",
          // Keep the gap inside the measured row when an incoming message
          // splits a work card. A bottom margin can collapse out of the row.
          (item.cardEdge === "end" || item.cardEdge === "solo") && "pb-4",
        )}
        data-timeline-root="true"
      >
        <TimelineRowContent row={item} />
      </div>
    ),
    [],
  );
  const timelineShouldFollowEnd = followEnd && !manualFollowSuppressed;

  if (rows.length === 0 && !isWorking) {
    if (hideEmptyPlaceholder) {
      return null;
    }
    return (
      <div className="flex h-full items-center justify-center">
        <p className="text-sm text-muted-foreground">Send a message to start the conversation.</p>
      </div>
    );
  }

  return (
    <TimelineRowCtx value={sharedState}>
      <TimelineRowActivityCtx value={activityState}>
        <TimelineHighlightedMessageCtx value={highlightedMessageId}>
          <div
            ref={setTimelineViewportElement}
            data-chat-timeline-bottom-inset="0"
            // Overlays after the timeline (the "Scroll to end" pill) let touches
            // through to the chat while this is set, so a scroll can't press them.
            data-timeline-scrolling={userScrolling ? "true" : undefined}
            className="relative h-full min-h-0"
            onClickCapture={handleDisclosure}
            onKeyDownCapture={handleDisclosure}
            onPointerEnter={() => {
              pointerInsideTimelineRef.current = true;
            }}
            onPointerMove={(event) => {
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
            }}
            onPointerLeave={(event) => {
              pointerInsideTimelineRef.current = false;
              if ((event.buttons & 1) === 0 || !offsetDrivenGestureRef.current) {
                pointerOverScrollbarRef.current = false;
              }
            }}
          >
            <LegendList<MessagesTimelineRow>
              ref={attachListRef}
              data={rows}
              keyExtractor={keyExtractor}
              getItemType={getItemType}
              renderItem={renderItem}
              estimatedItemSize={90}
              // Measure ahead of the viewport. Desktop can afford a larger buffer;
              // remote Safari uses a tighter one so a long thread cannot mount and
              // request dozens of historical images at once. Both remain well above
              // the old 250px buffer that caused measurement corrections mid-gesture.
              drawDistance={drawDistance}
              initialScrollAtEnd={initialScrollAtEnd}
              {...(initialScrollOffset === null ? {} : { initialScrollOffset })}
              // The measured viewport owns end-follow. LegendList's scheduled
              // end correction would otherwise race gestures and disclosures.
              maintainScrollAtEnd={false}
              recycleItems={false}
              maintainVisibleContentPosition={
                !disclosureAnchored &&
                shouldMaintainTimelineVisibleContentPosition({
                  followEnd: timelineShouldFollowEnd,
                })
                  ? {
                      data: true,
                      // See `userScrolling`: the list corrects for rows that
                      // change size only while a person scrolls; at rest the
                      // reading anchor does, so the two never both correct.
                      size: userScrolling,
                      deferDuringTouch: true,
                      preferRestorePosition: (row) => row.kind === "message",
                    }
                  : false
              }
              onScroll={handleNativeScroll}
              onLoad={handleTimelineLoad}
              onItemSizeChanged={handleTimelineItemSizeChanged}
              onWheel={handleWheelNavigation}
              onTouchStart={handleTouchStart}
              onTouchMove={handleTouchMove}
              onTouchEnd={handleTouchEnd}
              onTouchCancel={handleTouchEnd}
              onPointerDown={handlePointerDown}
              onPointerUp={handlePointerEnd}
              onPointerCancel={handlePointerEnd}
              onMouseDown={handleMouseDown}
              onMouseUp={handlePointerEnd}
              className={cn(
                "scrollbar-gutter-both h-full min-h-0 overflow-x-hidden overscroll-y-contain px-3 [overflow-anchor:none] sm:px-5",
                topFadeEnabled && "chat-timeline-scroll-fade",
              )}
              ListHeaderComponent={listHeader}
              ListFooterComponent={TIMELINE_LIST_FOOTER}
            />
            <TimelineMinimap
              items={minimapItems}
              bottomInset={0}
              hasPersistentGutter={minimapHasPersistentGutter}
              hitStripWidth={minimapHitStripWidth}
              stripMap={minimapStripMap}
              onSelect={(item) => {
                claimManualNavigation(false);
                void listRef.current?.scrollToIndex({
                  index: item.rowIndex,
                  animated: true,
                  viewOffset: 24,
                });
              }}
            />
          </div>
        </TimelineHighlightedMessageCtx>
      </TimelineRowActivityCtx>
    </TimelineRowCtx>
  );
});
