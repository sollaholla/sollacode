import { isVibeBuilderPickup } from "@t3tools/shared/vibe";
import { isOrchestratorThreadId } from "@t3tools/shared/orchestratorIds";
import {
  repliesByMessageId,
  repliesSignature,
} from "@t3tools/client-runtime/state/message-replies";
import type { ProviderMessageCapacityWait } from "@t3tools/client-runtime/state/queued-turn-promotion";
import type { SlotHold } from "@t3tools/client-runtime/state/slot-wait";
import { type TurnFileReference } from "@t3tools/client-runtime/state/turn-file-references";
import {
  type EnvironmentId,
  type MessageId,
  type ServerProviderSkill,
  type ServerProviderSlashCommand,
  type TurnId,
} from "@t3tools/contracts";
import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { LegendList, type LegendListRef } from "@legendapp/list/react";
import { buildEditedMessageLinks, editedMessagesSignature } from "@t3tools/shared/messageEdit";
import { deriveTimelineEntries } from "../../session-logic";
import { type TurnDiffSummary } from "../../types";
import { type DiffThemeName } from "../../lib/diffRendering";
import { FastForwardIcon, LoaderCircleIcon } from "lucide-react";
import { ExpandedImagePreview } from "./ExpandedImagePreview";
import { WorkLogImagesProvider } from "./CollapsedWorkLogImages";
import { timelineImagePreview } from "./timelineImageGallery";
import { type ProposedPlanImplementTarget } from "./ProposedPlanCard";
import type { ProposedPlanStatus } from "@t3tools/shared/proposedPlans";
import {
  collectExpandedWorkGroupIdsForSearch,
  deriveMessagesTimelineRows,
  deriveTimelineMinimapItems,
  resolveTimelineDrawDistance,
  sameSetContents,
  sameTurnFileReferences,
  type MessagesTimelineRow,
  type TimelineLatestTurn,
} from "./MessagesTimeline.logic";
import { shouldMaintainTimelineVisibleContentPosition } from "./timelineScrollAnchoring";
import { type UnsentMessage } from "../../messageDelivery";
import { cn } from "~/lib/utils";
import { isIosWebKit } from "../../browser/isIosWebKit";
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
  TimelineHighlightedMessageCtx,
  TimelineRowActivityCtx,
  TimelineRowCtx,
  useSameContents,
  useStableRows,
  type TimelineRowActivityState,
  type TimelineRowSharedState,
} from "./timeline/timelineContexts";
import { ChatLocalSearchBar } from "./search/ChatLocalSearchBar";
import { useChatLocalSearch } from "./search/useChatLocalSearch";
import { TimelineMinimap } from "./timeline/TimelineMinimap";
import { TimelineRowContent } from "./timeline/TimelineRows";
import { useTimelineScrollController } from "./timeline/useTimelineScrollController";

export {
  USER_MESSAGE_IMAGE_RETRY_DELAYS_MS,
  USER_MESSAGE_IMAGE_STALL_MS,
  UserMessageImageGrid,
} from "./timeline/TimelineUserMessageParts";
export { ToolOutputViewer } from "./timeline/TimelineWorkEntryRow";

const TIMELINE_LIST_FOOTER = <div className="h-2 sm:h-4" data-timeline-footer />;

// ---------------------------------------------------------------------------
// Props (public API)
// ---------------------------------------------------------------------------

interface MessagesTimelineProps {
  turnFileReferences?: ReadonlyMap<string, ReadonlyArray<TurnFileReference>>;
  isWorking: boolean;
  /** Auto-resume gap: latest turn settled but the server will start a continuation turn. */
  pendingContinuation?: boolean;
  sharedModeActive?: boolean;
  compactWorkingStatusLabel?: string | null;
  workingStatusLabel?: string | null;
  receivedBy?: string | null;
  /** The server's own limits hold this chat's next turn. */
  slotHold?: SlotHold | null;
  canPromoteCapacityQueue?: boolean;
  isPromotingCapacityQueue?: boolean;
  onPromoteCapacityQueue?: (() => void) | undefined;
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
  unavailableImageIds?: ReadonlySet<string>;
  onMarkImageUnavailable?: (imageId: string) => void;
  activeThreadEnvironmentId: EnvironmentId;
  markdownCwd: string | undefined;
  resolvedTheme: "light" | "dark";
  diffThemeName: DiffThemeName;
  timestampFormat: TimestampFormat;
  workspaceRoot: string | undefined;
  skills?: ReadonlyArray<Pick<ServerProviderSkill, "name" | "displayName">>;
  slashCommands?: ReadonlyArray<ServerProviderSlashCommand>;
  deliveredMessageIds?: ReadonlySet<string>;
  withdrawnPromptIds?: ReadonlySet<string>;
  newestUserMessageId?: MessageId | null;
  pendingMessageIds?: ReadonlySet<string>;
  deliveryProviderName?: string;
  deliveryReceiptsExpected?: boolean;
  deliveryWaitingForCapacity?: boolean;
  deliveryCapacityWait?: ProviderMessageCapacityWait | null;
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
  /** True when mounted inside a right-panel embedded side chat. */
  embeddedSideChat?: boolean;
  /** Whether local Cmd+F chat search is currently eligible on this chat pane. */
  localSearchAvailable?: boolean;
  /** Enclosing `[data-chat-main-pane]` element for hover/focus hit-testing. */
  chatPaneElement?: HTMLDivElement | null;
  /** Ref to enclosing ChatView root element for header/composer focus attribution. */
  chatRootRef?: React.RefObject<HTMLDivElement | null> | null;
}

// ---------------------------------------------------------------------------
// MessagesTimeline — list owner
// ---------------------------------------------------------------------------

export const MessagesTimeline = memo(function MessagesTimeline({
  isWorking: showActivity,
  pendingContinuation = false,
  sharedModeActive = false,
  compactWorkingStatusLabel = null,
  workingStatusLabel = null,
  receivedBy = null,
  slotHold = null,
  canPromoteCapacityQueue = false,
  isPromotingCapacityQueue = false,
  onPromoteCapacityQueue,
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
  unavailableImageIds: sharedUnavailableImageIds,
  onMarkImageUnavailable: sharedOnMarkImageUnavailable,
  activeThreadEnvironmentId,
  markdownCwd,
  resolvedTheme,
  diffThemeName,
  timestampFormat,
  workspaceRoot,
  skills = EMPTY_TIMELINE_SKILLS,
  slashCommands = EMPTY_TIMELINE_SLASH_COMMANDS,
  deliveredMessageIds = EMPTY_DELIVERED_MESSAGE_IDS,
  withdrawnPromptIds = EMPTY_DELIVERED_MESSAGE_IDS,
  newestUserMessageId = null,
  pendingMessageIds = EMPTY_DELIVERED_MESSAGE_IDS,
  deliveryProviderName = "provider CLI",
  deliveryReceiptsExpected = false,
  deliveryWaitingForCapacity = false,
  deliveryCapacityWait = null,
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
  embeddedSideChat = false,
  localSearchAvailable = true,
  chatPaneElement = null,
  chatRootRef = null,
}: MessagesTimelineProps) {
  const drawDistance = resolveTimelineDrawDistance(
    typeof window !== "undefined" && window.desktopBridge !== undefined,
    isIosWebKit(),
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
  const onEnsureThoughtExpanded = useCallback((rowId: string) => {
    setExpandedThoughtIds((existing) => {
      if (existing.has(rowId)) return existing;
      const next = new Set(existing);
      next.add(rowId);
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

  // A queued pickup alone does not mean work has started. A live shared turn
  // can outlast its delivery receipt in the activity window. Keep that row
  // independent of the newest message, which may still be queued.
  const waitingForBuilder =
    newestUserMessageId !== null &&
    isVibeBuilderPickup(newestUserMessageId) &&
    !sharedModeActive &&
    !runningTurnId &&
    latestTurn?.state !== "running" &&
    (unsentMessage?.messageId === newestUserMessageId ||
      (!deliveryWaitingForCapacity &&
        (deliveryReceiptsExpected || deliveredMessageIds.size > 0) &&
        !deliveredMessageIds.has(newestUserMessageId)));
  const isWorking = showActivity && !waitingForBuilder;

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
      activeTurnStartedAt,
      turnDiffSummaryByAssistantMessageId,
      revertTurnCountByUserMessageId,
      isOrchestratorTimeline,
    ],
  );
  const rows = useStableRows(rawRows);
  const minimapItems = useMemo(() => deriveTimelineMinimapItems(rows), [rows]);

  const {
    timelineViewportElement,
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
  } = useTimelineScrollController({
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
  });

  const localSearch = useChatLocalSearch({
    routeThreadKey,
    embeddedSideChat,
    available: localSearchAvailable && rows.length > 0,
    rows,
    proposedPlanMarkdowns,
    listRef,
    viewportElement: timelineViewportElement,
    paneElement: chatPaneElement ?? timelineViewportElement,
    rootRef: chatRootRef,
    hasOlderHistory,
    olderHistoryLoading,
    claimManualNavigation,
    onEnsureThoughtExpanded,
  });

  const { collapsedFoldTurnIds, collapsedWorkGroupIds } = useMemo(() => {
    const turnIds: TurnId[] = [];
    const workGroupIds: string[] = [];
    for (const row of rows) {
      if (row.kind === "turn-fold" && !row.expanded) {
        turnIds.push(...row.turnIds);
      } else if (row.kind === "work-toggle" && !row.expanded) {
        workGroupIds.push(row.groupId);
      }
    }
    return { collapsedFoldTurnIds: turnIds, collapsedWorkGroupIds: workGroupIds };
  }, [rows]);
  const collapsedFoldCount = collapsedFoldTurnIds.length + collapsedWorkGroupIds.length;

  const handleExpandFoldedTurnsForSearch = useCallback(() => {
    if (collapsedFoldCount === 0) return;
    localSearch.requestScrollOnNextMatch("expand");
    if (collapsedFoldTurnIds.length > 0) {
      setExpandedTurnIds((existing) => {
        const next = new Set(existing);
        for (const turnId of collapsedFoldTurnIds) next.add(turnId);
        return next;
      });
    }
    // Expand currently visible collapsed work groups AND any work groups hidden inside
    // newly unfolded turns so one click reveals all tool calls cleanly.
    setExpandedWorkGroupIds((existing) =>
      collectExpandedWorkGroupIdsForSearch(
        existing,
        collapsedWorkGroupIds,
        collapsedFoldTurnIds.length > 0,
        timelineEntries,
      ),
    );
  }, [
    collapsedFoldCount,
    collapsedFoldTurnIds,
    collapsedWorkGroupIds,
    localSearch,
    timelineEntries,
  ]);

  const listHeader = useMemo(
    () => (
      <div
        className={cn(
          topFadeEnabled ? "pb-2 pt-8 sm:pb-3 sm:pt-12" : "py-2 sm:py-4",
          localSearch.open && "sm:pt-24",
        )}
      >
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
      localSearch.open,
      olderHistoryLoading,
      olderHistoryMessageCount,
      onLoadOlderHistory,
      topFadeEnabled,
    ],
  );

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
  const [localUnavailableImageIds, setLocalUnavailableImageIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  useEffect(() => {
    setLocalUnavailableImageIds(new Set());
  }, [routeThreadKey]);
  const unavailableImageIds = sharedUnavailableImageIds ?? localUnavailableImageIds;
  const unavailableImageIdsRef = useRef(unavailableImageIds);
  useLayoutEffect(() => {
    unavailableImageIdsRef.current = unavailableImageIds;
  }, [unavailableImageIds]);
  const onMarkImageUnavailable = useCallback(
    (imageId: string) => {
      if (sharedOnMarkImageUnavailable) {
        sharedOnMarkImageUnavailable(imageId);
        return;
      }
      setLocalUnavailableImageIds((previous) =>
        previous.has(imageId) ? previous : new Set(previous).add(imageId),
      );
    },
    [sharedOnMarkImageUnavailable],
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
  const stableWithdrawnPromptIds = useSameContents(withdrawnPromptIds, sameSetContents);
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
      withdrawnPromptIds: stableWithdrawnPromptIds,
      repliesByMessageId: repliesByTarget,
      editsByOriginalId,
      newestUserMessageId,
      pendingMessageIds: stablePendingMessageIds,
      deliveryProviderName,
      deliveryReceiptsExpected,
      deliveryWaitingForCapacity,
      deliveryCapacityWait,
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
      stableWithdrawnPromptIds,
      repliesByTarget,
      editsByOriginalId,
      newestUserMessageId,
      stablePendingMessageIds,
      deliveryProviderName,
      deliveryReceiptsExpected,
      deliveryWaitingForCapacity,
      deliveryCapacityWait,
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
  const capacityQueuePaused = deliveryCapacityWait?.savingUsage === true;
  const activityState = useMemo<TimelineRowActivityState>(
    () => ({
      isWorking,
      sharedModeActive,
      compactWorkingStatusLabel,
      workingStatusLabel,
      receivedBy,
      slotHold,
      canPromoteCapacityQueue,
      isPromotingCapacityQueue,
      capacityQueuePaused,
      onPromoteCapacityQueue,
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
      sharedModeActive,
      compactWorkingStatusLabel,
      workingStatusLabel,
      receivedBy,
      slotHold,
      canPromoteCapacityQueue,
      isPromotingCapacityQueue,
      capacityQueuePaused,
      onPromoteCapacityQueue,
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
          (item.cardEdge === "end" || item.cardEdge === "solo") && "pb-2 sm:pb-4",
        )}
        data-timeline-root="true"
      >
        <TimelineRowContent row={item} />
      </div>
    ),
    [],
  );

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

  const timeline = (
    <TimelineRowCtx value={sharedState}>
      <TimelineRowActivityCtx value={activityState}>
        <TimelineHighlightedMessageCtx value={highlightedMessageId}>
          <div
            ref={setTimelineViewportElement}
            data-chat-timeline-bottom-inset="0"
            // Overlays after the timeline (the "Scroll to end" pill) let touches
            // through to the chat while this is set, so a scroll can't press them.
            data-timeline-scrolling={userScrolling ? "true" : undefined}
            className="relative flex h-full min-h-0 flex-col"
            onClickCapture={handleDisclosure}
            onKeyDownCapture={handleDisclosure}
            onPointerEnter={handleViewportPointerEnter}
            onPointerMove={handleViewportPointerMove}
            onPointerLeave={handleViewportPointerLeave}
          >
            {localSearch.open ? (
              <ChatLocalSearchBar
                query={localSearch.query}
                deferredQuery={localSearch.deferredQuery}
                mode={localSearch.mode}
                caseSensitive={localSearch.caseSensitive}
                markdownSource={localSearch.markdownSource}
                activeIndex={localSearch.activeIndex}
                matchCount={localSearch.matchCount}
                truncated={localSearch.truncated}
                invalidRegexMessage={localSearch.invalidRegexMessage}
                rawMarkdownFallbackCount={localSearch.rawMarkdownFallbackCount}
                activeMatch={localSearch.activeMatch}
                focusRequestId={localSearch.focusRequestId}
                hasOlderHistory={hasOlderHistory}
                olderHistoryLoading={olderHistoryLoading}
                collapsedFoldCount={collapsedFoldCount}
                onQueryChange={localSearch.setQuery}
                onToggleFuzzy={localSearch.toggleFuzzy}
                onToggleMarkdownSource={localSearch.toggleMarkdownSource}
                onToggleCaseSensitive={localSearch.toggleCaseSensitive}
                onToggleRegex={localSearch.toggleRegex}
                onNext={localSearch.nextMatch}
                onPrevious={localSearch.previousMatch}
                onClose={localSearch.closeFind}
                {...(collapsedFoldCount > 0
                  ? { onExpandFoldedTurns: handleExpandFoldedTurnsForSearch }
                  : {})}
                {...(onLoadOlderHistory
                  ? {
                      onLoadOlderHistory: () => {
                        localSearch.requestScrollOnNextMatch("history");
                        onLoadOlderHistory();
                      },
                    }
                  : {})}
              />
            ) : null}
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
                "scrollbar-gutter-both min-h-0 flex-1 overflow-x-hidden overscroll-y-contain px-2.5 [overflow-anchor:none] sm:px-5",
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
  return (
    <WorkLogImagesProvider
      key={routeThreadKey}
      environmentId={activeThreadEnvironmentId}
      threadId={threadRef?.threadId ?? null}
      onImageOpen={onOpenTimelineImage}
      onUnavailable={onMarkImageUnavailable}
      unavailableImageIds={unavailableImageIds}
    >
      {timeline}
    </WorkLogImagesProvider>
  );
});
