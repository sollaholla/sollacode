import { isOrchestratorThreadId } from "@t3tools/shared/orchestratorIds";
import {
  parseUserInputResponseMessage,
  userInputQuestionExcerpt,
  visibleAttachmentMessageText,
} from "@t3tools/shared/userMessagePresentation";
import { messageImageId } from "@t3tools/client-runtime/state/thread-images";
import {
  repliesByMessageId,
  repliesSignature,
} from "@t3tools/client-runtime/state/message-replies";
import {
  collectWorkLogImages,
  workLogImageId,
} from "@t3tools/client-runtime/state/work-log-images";
import { CollapsedWorkLogImages } from "./CollapsedWorkLogImages";
import { ImageThumbnailLoading } from "./ImageThumbnailLoading";
import {
  extractAssistantReferencedLinks,
  type TurnFileReference,
} from "@t3tools/client-runtime/state/turn-file-references";
import { findLeadingProviderSlashCommand } from "../../providerSlashCommands";
import { MessageLinkPreviews } from "./MessageLinkPreviews";
import { ResultFileReferences } from "./ResultFileReferences";
import { VoiceNoteChip } from "./VoiceNoteChip";
import {
  SENDER_BUBBLE_CLASS_NAME,
  SenderThreadAvatar,
  isMessagesBridgeText,
  senderHueStyle,
} from "./SenderThreadAvatar";
import {
  EventId,
  type EnvironmentId,
  type MessageId,
  type OrchestrationThreadActivityContent,
  type ScopedThreadRef,
  type ServerProviderSkill,
  type ServerProviderSlashCommand,
  type ThreadId,
  type TurnId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  describeInterruptedTasks,
  extractTrailingInterruptedTasksNotice,
} from "../../lib/interruptedTasksNotice";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  createContext,
  Fragment,
  lazy,
  memo,
  Suspense,
  use,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type SyntheticEvent,
  type TouchEvent as ReactTouchEvent,
  type WheelEvent as ReactWheelEvent,
} from "react";
import { flushSync } from "react-dom";
import { LegendList, type LegendListRef } from "@legendapp/list/react";
import { extractAgentStopSignoff } from "@t3tools/shared/agentMode";
import {
  CHAT_LOAD_SETTLE_QUIET_MS,
  CHAT_LOAD_SETTLE_SOFT_CAP_MS,
} from "@t3tools/shared/chatLoadOverlay";
import { parseSettingsUpdatePrompt } from "@t3tools/shared/settingsPrompt";
import { stripSollaToolUpdateTags } from "@t3tools/shared/sollaToolUpdate";
import {
  describeSollaToolCall,
  sollaToolChatTarget,
  type SollaToolDescription,
} from "@t3tools/shared/sollaToolCall";
import { SollaToolIconSvg } from "./SollaToolIcon";
import { useThreadTitle } from "../../state/entities";
import { automaticMessageChip, type AutomaticMessageKind } from "@t3tools/shared/automaticMessages";
import {
  buildEditedMessageLinks,
  editedMessagesSignature,
  parseEditedMessage,
} from "@t3tools/shared/messageEdit";
import { parseShipItMessage } from "@t3tools/shared/shipIt";
import {
  isIncomingMessagesOrigin,
  parseIncomingMessagesText,
} from "@t3tools/shared/incomingMessagesDisplay";
import { hasChatSender, stripSenderIntroduction } from "@t3tools/shared/senderIntroduction";
import {
  deriveTimelineEntries,
  workEntryIndicatesToolFailure,
  workEntryIndicatesToolNeutralStatus,
  workEntryIndicatesToolSuccess,
  workLogEntryIsToolLike,
} from "../../session-logic";
import { type TurnDiffSummary } from "../../types";
import {
  getRenderablePatch,
  resolveFileDiffPath,
  type DiffThemeName,
} from "../../lib/diffRendering";
import { syncDiffTokenContrast } from "../../lib/diffTokenContrast";
import ChatMarkdown from "../ChatMarkdown";
import {
  describeFoldedThought,
  shouldRenderActivityOutputAsMarkdown,
  shouldShowToolOutputPreview,
  stripInlineMarkdownPreview,
} from "@t3tools/client-runtime/state/thread-activity";
import {
  ArrowUpRightIcon,
  BotIcon,
  BrainIcon,
  CalendarClockIcon,
  CheckIcon,
  CircleCheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  EyeIcon,
  FastForwardIcon,
  FileCodeIcon,
  FileSearchIcon,
  GlobeIcon,
  HardDriveIcon,
  HammerIcon,
  HandIcon,
  ImageOffIcon,
  KeyRoundIcon,
  LoaderCircleIcon,
  Maximize2Icon,
  MessageCircleIcon,
  MousePointerClickIcon,
  OctagonXIcon,
  PackageIcon,
  PlayIcon,
  ReplyIcon,
  Trash2Icon,
  PaintbrushIcon,
  CircleStopIcon,
  MinusIcon,
  MouseIcon,
  SlidersHorizontalIcon,
  SquarePenIcon,
  TerminalIcon,
  Undo2Icon,
  WrenchIcon,
  XIcon,
  AudioLinesIcon,
  ZapIcon,
} from "lucide-react";
import {
  previewComputerControlAction,
  previewComputerControlHeading,
} from "@t3tools/shared/previewComputerControl";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { buildExpandedImagePreview, ExpandedImagePreview } from "./ExpandedImagePreview";
import { timelineImagePreview } from "./timelineImageGallery";
import { ProposedPlanCard, type ProposedPlanImplementTarget } from "./ProposedPlanCard";
import type { ProposedPlanStatus } from "@t3tools/shared/proposedPlans";
import { ChangedFilesCard } from "./ChangedFilesTree";
import { shouldExpandChangedFileDirectories } from "./changedFilesPresentation";
import { MessageCopyButton } from "./MessageCopyButton";
import {
  applyWorkCardEdges,
  type WorkCardEdge,
  computeStableMessagesTimelineRows,
  deriveMessagesTimelineRows,
  deriveTimelineMinimapItems,
  normalizeCompactToolLabel,
  resolveAssistantMessageCopyState,
  visibleAssistantMessageText,
  resolveTimelineDrawDistance,
  resolveTimelineIsExactlyAtEnd,
  resolveTimelineMinimapHasPersistentGutter,
  resolveTimelineMinimapHeightStyle,
  resolveTimelineMinimapHitStripWidth,
  resolveTimelineMinimapIndexFromPointer,
  resolveTimelineMinimapInteractiveWidth,
  resolveTimelineMinimapTopPercent,
  sameSetContents,
  sameTurnFileReferences,
  type StableMessagesTimelineRowsState,
  type MessagesTimelineRow,
  TIMELINE_MINIMAP_EDGE_PADDING,
  TIMELINE_MINIMAP_MIN_ITEMS,
  type TimelineLatestTurn,
  type TimelineMinimapItem,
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
import { TerminalContextInlineChip } from "./TerminalContextInlineChip";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  type MessageDeliveryState,
  type UnsentMessage,
  messageDeliveryLabel,
  messageDeliveryState,
  shouldShowDeliveryIndicator,
  threadReportsDelivery,
} from "../../messageDelivery";
import {
  deriveDisplayedUserMessageState,
  type ParsedTerminalContextEntry,
} from "~/lib/terminalContext";
import {
  extractTrailingElementContexts,
  type ParsedElementContextEntry,
} from "~/lib/elementContext";
import {
  extractTrailingPreviewAnnotation,
  type ParsedPreviewAnnotation,
} from "~/lib/previewAnnotation";
import { cn } from "~/lib/utils";
import { useUiStateStore } from "~/uiStateStore";
import { type TimestampFormat } from "@t3tools/contracts/settings";
import { formatChatTimestampTooltip, formatShortTimestamp } from "../../timestampFormat";
import { withLoadAttempt } from "@t3tools/client-runtime/state/assets";
import { resolveReadImagePreview } from "@t3tools/client-runtime/state/read-image-preview";
import {
  displayAssetThumbnailUrl,
  markDisplayedImage,
  useAssetUrlState,
  withAssetRevision,
} from "../../assets/assetUrls";
import { assetEnvironment } from "../../state/assets";
import { useOpenInPreferredEditor } from "../../editorPreferences";
import { readLocalApi } from "../../localApi";
import { serverEnvironment } from "../../state/server";
import { loadThreadActivityContent } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useEnvironment } from "../../state/environments";
import { useRightPanelStore } from "../../rightPanelStore";
import { useRightPanelOwnerRef } from "../../rightPanelOwner";
import { useNavigateToChat } from "../../lib/chatNavigation";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { revealInFileExplorerLabel } from "../preview/fileExplorerLabel";
import { resolveLinkedFileAbsolutePath, resolveLocalFileFallback } from "./linkedFileBehavior";

import {
  buildInlineTerminalContextText,
  formatInlineTerminalContextLabel,
  textContainsInlineTerminalContextLabels,
} from "./userMessageTerminalContexts";
import { MessageRepliesButton, MessageReplyQuote } from "./MessageReplies";
import {
  EditedMessageChipRow,
  EditedMessageOriginalLink,
  EditUserMessageButton,
  InlineUserMessageEditor,
  OriginalMessageEditedLink,
} from "./EditedMessageComponents";
import { ShipItMessageChipRow } from "./ShipItMessageChipRow";
import { SkillInlineText } from "./SkillInlineText";
import { DiffStatLabel, hasNonZeroStat } from "./DiffStatLabel";
import { WorkEntryEmptyFileChangeCard, WorkEntryFileChangeDiff } from "./WorkEntryFileChangeDiff";
import { splitDisplayFilePath } from "../../lib/toolChangeDiff";
import {
  formatWorkspaceRelativePath,
  resolveWorkspaceRelativeFilePath,
} from "../../filePathDisplay";
import {
  buildReviewCommentRenderablePatch,
  formatReviewCommentFence,
  parseReviewCommentMessageSegments,
  type ReviewCommentContext,
} from "../../reviewCommentContext";

// ---------------------------------------------------------------------------
// Context — shared state consumed by every row component via Context.
// Propagates through LegendList's memo boundaries for shared callbacks and
// non-row-scoped state. `nowIso` is intentionally excluded — self-ticking
// components (WorkingTimer, LiveElapsed) handle it.
// ---------------------------------------------------------------------------

interface TimelineRowSharedState {
  turnFileReferences: ReadonlyMap<string, ReadonlyArray<TurnFileReference>>;
  timestampFormat: TimestampFormat;
  routeThreadKey: string;
  threadRef: ScopedThreadRef | null;
  markdownCwd: string | undefined;
  resolvedTheme: "light" | "dark";
  /** Shiki theme for inline diffs, from useTheme().diffThemeName. */
  diffThemeName: DiffThemeName;
  workspaceRoot: string | undefined;
  skills: ReadonlyArray<Pick<ServerProviderSkill, "name" | "displayName">>;
  /** The provider's slash commands, so a message that opens with one shows it. */
  slashCommands: ReadonlyArray<ServerProviderSlashCommand>;
  /** Message ids the provider has confirmed pulling into its agent loop. */
  deliveredMessageIds: ReadonlySet<string>;
  /** Agent replies posted to each of the person's messages, by the message they answer. */
  repliesByMessageId: ReadonlyMap<string, ReadonlyArray<TimelineMessage>>;
  /** Follow-up edited messages linked to each original message id, oldest first. */
  editsByOriginalId: ReadonlyMap<string, ReadonlyArray<TimelineMessage>>;
  /** Only this message shows an unconfirmed indicator; see shouldShowDeliveryIndicator. */
  newestUserMessageId: MessageId | null;
  /** Optimistic rows the server has not echoed back yet. */
  pendingMessageIds: ReadonlySet<string>;
  /** Provider expected to consume the newest queued user message. */
  deliveryProviderName: string;
  /** Whether the selected provider emits explicit consumption receipts. */
  deliveryReceiptsExpected: boolean;
  /** The newest user message when its delivery failed for good. */
  unsentMessage: UnsentMessage | null;
  /** Unsent messages whose Send again request is in flight. */
  sendingAgainMessageIds: ReadonlySet<string>;
  onSendAgain: (messageId: MessageId) => void;
  activeThreadEnvironmentId: EnvironmentId;
  onRevertUserMessage: (messageId: MessageId) => void;
  /** Sends a follow-up edit referencing an earlier user message; absent when editing is unavailable. */
  onEditUserMessage:
    | ((input: {
        readonly messageId: MessageId;
        readonly originalText: string;
        readonly editedText: string;
      }) => Promise<boolean>)
    | undefined;
  /** Smoothly scrolls to a message in this timeline and briefly highlights it. */
  onScrollToMessage: (messageId: MessageId) => void;
  /** Quotes a non-self message into the composer and focuses the input. */
  onReplyToMessage: ((text: string) => void) | undefined;
  /** Asks to delete a message for good; absent where deleting is not offered. */
  onDeleteMessage: ((messageId: MessageId) => void) | undefined;
  onImageExpand: (preview: ExpandedImagePreview) => void;
  /**
   * Opens an image by its id among every image the conversation shows, so the
   * viewer can move on to the others; `fallback` shows it alone if it isn't one.
   */
  onOpenTimelineImage: (imageId: string, fallback: ExpandedImagePreview) => void;
  /** Image ids already known to be expired, deleted, or undecodable in this thread. */
  unavailableImageIds: ReadonlySet<string>;
  onMarkImageUnavailable: (imageId: string) => void;
  onOpenTurnDiff: (turnId: TurnId, filePath?: string) => void;
  /** Opens a fold's turns, or closes them when they are all open. */
  onToggleTurnFold: (turnIds: readonly TurnId[]) => void;
  onToggleWorkGroup: (groupId: string) => void;
  /** Opens or closes a folded thought. */
  onToggleThought: (rowId: string) => void;
  onCompactAndContinue: () => void;
  isCompactAndContinueBusy: boolean;
  resumableAssistantMessageId: MessageId | null;
  resumableRuntimeErrorActivityId: string | null;
  onResumeIncompleteTurn: () => void;
  isResumeIncompleteTurnBusy: boolean;
  isResumeIncompleteTurnDisabled: boolean;
  /** What became of each proposed plan, by id; a thread can hold many. */
  proposedPlanStatuses: ReadonlyMap<string, ProposedPlanStatus>;
  /** Plans the timeline draws as cards, left out of the messages that carried them. */
  proposedPlanMarkdowns: ReadonlySet<string>;
  onImplementProposedPlan: ((planId: string, target: ProposedPlanImplementTarget) => void) | null;
}

interface TimelineRowActivityState {
  isWorking: boolean;
  workingStatusLabel: string | null;
  environmentUnreachable: boolean;
  isRevertingCheckpoint: boolean;
  activeTurnInProgress: boolean;
  latestTurnId: TurnId | null;
}

const TimelineRowCtx = createContext<TimelineRowSharedState>(null!);
const NO_REPLIES: ReadonlyArray<TimelineMessage> = [];
const NO_EDITS: ReadonlyArray<TimelineMessage> = [];
const TimelineRowActivityCtx = createContext<TimelineRowActivityState>(null!);
const TimelineHighlightedMessageCtx = createContext<MessageId | null>(null);
const TIMELINE_LIST_FOOTER = <div className="h-3 sm:h-4" data-timeline-footer />;

/** The icon each kind of message Solla wrote for the person carries on its chip. */
const AUTOMATIC_MESSAGE_CHIP_ICON: Record<AutomaticMessageKind, typeof FastForwardIcon> = {
  "agent-continue": FastForwardIcon,
  resume: FastForwardIcon,
  "artifact-request": PackageIcon,
  "artifact-revision": PackageIcon,
  "browser-tab-cleanup": GlobeIcon,
  "no-slop": EyeIcon,
  "project-action": PlayIcon,
  "project-check": CircleAlertIcon,
  "project-storage-cleanup": HardDriveIcon,
  "scheduled-task": CalendarClockIcon,
  "blocker-resolved": CircleCheckIcon,
  "approval-answer": CheckIcon,
  "question-answer": CheckIcon,
  "sign-in-answer": KeyRoundIcon,
  "tab-taken": HandIcon,
  "tab-returned": MousePointerClickIcon,
  "chat-ended": CircleCheckIcon,
  "chat-waiting": MessageCircleIcon,
  "chat-blocked": CircleAlertIcon,
  "response-request-nudge": MessageCircleIcon,
  "solla-tool-update": WrenchIcon,
};
const EMPTY_TURN_REFERENCES: ReadonlyMap<string, ReadonlyArray<TurnFileReference>> = new Map();
const EMPTY_TIMELINE_SKILLS: ReadonlyArray<Pick<ServerProviderSkill, "name" | "displayName">> = [];
const EMPTY_TIMELINE_SLASH_COMMANDS: ReadonlyArray<ServerProviderSlashCommand> = [];
// Stable identity: a fresh Set here would rebuild the row context every render.
const EMPTY_DELIVERED_MESSAGE_IDS: ReadonlySet<string> = new Set<string>();
const noopSendAgain = (_messageId: MessageId) => {};
const EMPTY_PROPOSED_PLAN_STATUSES: ReadonlyMap<string, ProposedPlanStatus> = new Map();
const EMPTY_PROPOSED_PLAN_MARKDOWNS: ReadonlySet<string> = new Set();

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

function keyExtractor(item: MessagesTimelineRow) {
  return item.id;
}

function getItemType(item: MessagesTimelineRow) {
  return item.kind === "message" ? `message:${item.message.role}` : item.kind;
}

interface TimelinePositionState {
  readonly contentLength?: number;
  readonly scroll?: number;
  readonly scrollLength?: number;
  readonly positionAtIndex?: (index: number) => number | undefined;
  readonly sizeAtIndex?: (index: number) => number | undefined;
}

function resolveTimelineRowTop(state: TimelinePositionState, rowIndex: number) {
  const top = state.positionAtIndex?.(rowIndex);
  return typeof top === "number" && Number.isFinite(top) ? top : null;
}

function resolveTimelineRowHeight(state: TimelinePositionState, rowIndex: number) {
  const height = state.sizeAtIndex?.(rowIndex);
  return typeof height === "number" && Number.isFinite(height) ? height : null;
}

function TimelineMinimap({
  bottomInset,
  hasPersistentGutter,
  hitStripWidth,
  items,
  stripMap,
  onSelect,
}: {
  bottomInset: number;
  hasPersistentGutter: boolean;
  hitStripWidth: number;
  items: ReadonlyArray<TimelineMinimapItem>;
  stripMap: Map<string, HTMLSpanElement>;
  onSelect: (item: TimelineMinimapItem) => void;
}) {
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  // The ticks' own span, inside the rail's edge padding; a pointer in the
  // padding clamps to the first or last chapter.
  const trackRef = useRef<HTMLDivElement>(null);

  const resolvedActiveIndex =
    activeIndex !== null && activeIndex < items.length ? activeIndex : null;
  const activeItem = resolvedActiveIndex === null ? null : (items[resolvedActiveIndex] ?? null);
  const activeTopPercent =
    resolvedActiveIndex === null
      ? 0
      : resolveTimelineMinimapTopPercent(resolvedActiveIndex, items.length);
  const activeTooltipTranslate =
    resolvedActiveIndex === null
      ? "-50%"
      : resolvedActiveIndex === 0
        ? "0%"
        : resolvedActiveIndex === items.length - 1
          ? "-100%"
          : "-50%";

  const resolveActiveIndexFromPointer = useCallback(
    (event: MouseEvent<HTMLElement>) => {
      const rect = (trackRef.current ?? event.currentTarget).getBoundingClientRect();
      return resolveTimelineMinimapIndexFromPointer({
        itemCount: items.length,
        railTop: rect.top,
        railHeight: rect.height,
        pointerY: event.clientY,
      });
    },
    [items.length],
  );

  const updateActiveIndexFromPointer = useCallback(
    (event: MouseEvent<HTMLElement>) => {
      const nextIndex = resolveActiveIndexFromPointer(event);
      setActiveIndex(nextIndex);
    },
    [resolveActiveIndexFromPointer],
  );

  const moveActiveIndex = useCallback(
    (delta: number) => {
      setActiveIndex((current) => {
        const base = current ?? 0;
        return Math.max(0, Math.min(items.length - 1, base + delta));
      });
    },
    [items.length],
  );

  if (items.length < TIMELINE_MINIMAP_MIN_ITEMS) {
    return null;
  }

  const safeBottomInset = Math.max(0, Math.ceil(bottomInset));

  return (
    <div
      className={cn(
        "group/minimap pointer-events-none absolute top-0 left-0 z-40 hidden w-18 [@media(pointer:fine)]:block",
        hasPersistentGutter
          ? "opacity-100"
          : "opacity-0 transition-opacity duration-150 hover:opacity-100 focus-within:opacity-100",
      )}
      data-testid="timeline-minimap"
      data-persistent-gutter={hasPersistentGutter ? "true" : "false"}
      style={{ bottom: safeBottomInset }}
    >
      <div className="relative h-full w-full select-none">
        <button
          aria-label={`Jump to message: ${activeItem?.userText ?? "User message"}`}
          className={cn(
            // Content-box, so the edge padding adds hover room past the end
            // ticks instead of squeezing them together.
            "absolute top-1/2 left-3 box-content -translate-y-1/2 cursor-pointer bg-transparent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70",
            // The strip is width-capped to the side gutter so it never overlays
            // the centered content column; with no usable gutter it goes inert.
            hitStripWidth > 0 ? "pointer-events-auto" : "pointer-events-none",
          )}
          onBlur={() => setActiveIndex(null)}
          onClick={(event) => {
            const nextIndex = resolveActiveIndexFromPointer(event);
            const nextItem = nextIndex === null ? null : (items[nextIndex] ?? null);
            if (nextItem) {
              onSelect(nextItem);
            }
            event.currentTarget.blur();
          }}
          onFocus={() => setActiveIndex((current) => current ?? 0)}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown") {
              event.preventDefault();
              moveActiveIndex(1);
            } else if (event.key === "ArrowUp") {
              event.preventDefault();
              moveActiveIndex(-1);
            } else if (event.key === "Home") {
              event.preventDefault();
              setActiveIndex(0);
            } else if (event.key === "End") {
              event.preventDefault();
              setActiveIndex(items.length - 1);
            } else if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              if (activeItem) {
                onSelect(activeItem);
              }
            }
          }}
          onMouseLeave={() => setActiveIndex(null)}
          onMouseMove={updateActiveIndexFromPointer}
          onMouseDown={(event) => {
            event.preventDefault();
          }}
          style={{
            height: resolveTimelineMinimapHeightStyle(items.length),
            width: resolveTimelineMinimapInteractiveWidth(hitStripWidth),
            paddingBlock: TIMELINE_MINIMAP_EDGE_PADDING,
          }}
          type="button"
        >
          <div
            ref={trackRef}
            className="pointer-events-none absolute inset-x-0"
            style={{ top: TIMELINE_MINIMAP_EDGE_PADDING, bottom: TIMELINE_MINIMAP_EDGE_PADDING }}
          >
            <div className="absolute top-0 left-3 h-full w-px bg-border/15" />
            {items.map((item, index) => {
              const top = `${resolveTimelineMinimapTopPercent(index, items.length)}%`;
              const activeDistance =
                resolvedActiveIndex === null ? null : Math.abs(index - resolvedActiveIndex);
              return (
                <span
                  aria-hidden="true"
                  className={cn(
                    "pointer-events-none absolute left-0 h-0.5 -translate-y-1/2 rounded-full bg-muted-foreground/35 transition-[background-color,width] duration-150 data-[in-view=true]:bg-foreground/90",
                    activeDistance === 0
                      ? "w-6 bg-muted-foreground/75"
                      : activeDistance === 1
                        ? "w-4"
                        : activeDistance === 2
                          ? "w-2.5"
                          : "w-2",
                  )}
                  data-in-view="false"
                  data-minimap-strip
                  key={item.id}
                  ref={(node) => {
                    if (node) {
                      stripMap.set(item.id, node);
                    } else {
                      stripMap.delete(item.id);
                    }
                  }}
                  style={{ top }}
                />
              );
            })}
            {activeItem ? (
              <span
                // Non-interactive on purpose. While this accepted pointer events
                // the strip had to widen to reach it, which put a 22rem block over
                // the conversation that ate clicks and held the preview open until
                // the pointer left the whole block. Ignoring the pointer means the
                // card closes the moment you leave the tick row, and never blocks
                // anything underneath.
                className="pointer-events-none absolute left-8 w-80"
                data-minimap-preview
                style={{
                  top: `${activeTopPercent}%`,
                  transform: `translateY(${activeTooltipTranslate})`,
                }}
              >
                <span className="dropdown-glass block rounded-xl p-3 text-left text-popover-foreground shadow-xl shadow-black/25">
                  <span className="block max-w-full overflow-hidden text-ellipsis whitespace-nowrap text-sm font-medium leading-5">
                    {activeItem.userText ?? "User message"}
                  </span>
                  {activeItem.assistantText ? (
                    <span
                      className="mt-1 max-h-[3.75rem] overflow-hidden text-muted-foreground text-sm leading-5"
                      style={{
                        display: "-webkit-box",
                        WebkitBoxOrient: "vertical",
                        WebkitLineClamp: 3,
                      }}
                    >
                      {activeItem.assistantText}
                    </span>
                  ) : null}
                </span>
              </span>
            ) : null}
          </div>
        </button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// TimelineRowContent — the actual row component
// ---------------------------------------------------------------------------

type TimelineEntry = ReturnType<typeof deriveTimelineEntries>[number];
type TimelineMessage = Extract<TimelineEntry, { kind: "message" }>["message"];
type TimelineWorkEntry = Extract<MessagesTimelineRow, { kind: "work" }>["groupedEntries"][number];
type TimelineRow = MessagesTimelineRow;

const TimelineRowContent = memo(function TimelineRowContent({ row }: { row: TimelineRow }) {
  const cardEdge: WorkCardEdge | undefined = row.cardEdge;
  const inCard = cardEdge !== undefined;
  const drawsTop = cardEdge === "start" || cardEdge === "solo";
  const drawsBottom = cardEdge === "end" || cardEdge === "solo";
  return (
    <div
      className={cn(
        // The agent's turn is one bordered card painted row by row: the
        // virtualized list keeps rows independent, so each draws the sides
        // and only the first and last draw the top and bottom edges.
        inCard
          ? "border-x border-[var(--line)] bg-[var(--card)] px-3 sm:px-4"
          : // Commentary (non-terminal assistant) rows carry no metadata row,
            // so they sit closer to the work that follows them.
            (row.kind === "message" &&
                row.message.role === "assistant" &&
                !row.showAssistantMeta) ||
              row.kind === "work" ||
              row.kind === "thought" ||
              row.kind === "work-toggle"
            ? "pb-2"
            : "pb-4",
        inCard && drawsTop ? "rounded-t-[14px] rounded-tl-[5px] border-t pt-3" : null,
        inCard && drawsBottom ? "rounded-b-[14px] border-b pb-3" : null,
        // Rows of one card have to meet without a seam, and nothing a row
        // paints can cover one: the list clips every row to its own box. So
        // the seam is prevented where rows are placed. Our @legendapp/list
        // patch keeps every row on the device pixel grid and offsets it by the
        // height of the one above, floored to whole device pixels, so a row
        // never starts below the end of the previous one (rounding to CSS
        // pixels left a hairline of page colour between them). Neighbours meet
        // exactly or overlap by one device pixel; splitting the 8px between
        // rows as 7px below and 1px above keeps that pixel on padding instead
        // of the first pixel of the next row's content.
        inCard && !drawsBottom ? "pb-[7px]" : null,
        inCard && !drawsTop ? "pt-px" : null,
        row.kind === "message" && row.message.role === "assistant" ? "group/assistant" : null,
      )}
      data-timeline-row-id={row.id}
      data-timeline-row-kind={row.kind}
      data-work-card-edge={cardEdge}
      data-message-id={row.kind === "message" ? row.message.id : undefined}
      data-message-role={row.kind === "message" ? row.message.role : undefined}
    >
      {row.kind === "work" ? <WorkGroupSection groupedEntries={row.groupedEntries} /> : null}
      {row.kind === "thought" ? <ThoughtTimelineRow row={row} /> : null}
      {row.kind === "work-toggle" ? <WorkGroupToggleTimelineRow row={row} /> : null}
      {row.kind === "turn-fold" ? <TurnFoldTimelineRow row={row} /> : null}
      {row.kind === "provider-transition" ? <ProviderTransitionTimelineRow row={row} /> : null}
      {row.kind === "solla-tool-update" ? <SollaToolUpdateTimelineRow row={row} /> : null}
      {row.kind === "conversation-boundary" ? <ConversationBoundaryTimelineRow row={row} /> : null}
      {row.kind === "message" && row.message.role === "user" ? <UserTimelineRow row={row} /> : null}
      {row.kind === "message" && row.message.role === "assistant" ? (
        <AssistantTimelineRow row={row} />
      ) : null}
      {row.kind === "proposed-plan" ? <ProposedPlanTimelineRow row={row} /> : null}
      {row.kind === "working" ? <WorkingTimelineRow row={row} /> : null}
    </div>
  );
});

/**
 * The model thinking out loud.
 *
 * Drawn in the timeline rather than inside the work group: a thought narrates
 * the calls around it, and inside the group it was folded behind the work
 * disclosure — stored, rendered, and never seen.
 *
 * Typeset exactly like an assistant message, through the same markdown
 * renderer in the same container. Providers whose reasoning already reads
 * right arrive as ordinary assistant text, so anything quieter here — smaller,
 * greyed, unparsed — would make the same sentence look like a different class
 * of thing depending on which provider wrote it.
 */
function ThoughtTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "thought" }> }) {
  const ctx = use(TimelineRowCtx);
  if (row.folded) return <FoldedThoughtTimelineRow row={row} />;
  return (
    <div className="relative min-w-0 px-1 py-0.5" data-timeline-thought>
      <ChatMarkdown
        text={row.text}
        cwd={ctx.markdownCwd}
        threadRef={ctx.threadRef ?? undefined}
        skills={ctx.skills}
      />
    </div>
  );
}

/**
 * A model's own working (Gemini's thinking, DeepSeek's reasoning): one quiet
 * line that previews it, opening in place to the whole thought. Raw thinking
 * runs to thousands of words a turn, which drawn in full would bury the
 * replies it leads to.
 */
function FoldedThoughtTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "thought" }> }) {
  const ctx = use(TimelineRowCtx);
  const bodyId = `thought-body-${row.id}`;
  const { excerpt, hasHiddenContent } = describeFoldedThought(row.text);
  const excerptRef = useRef<HTMLSpanElement | null>(null);
  const [isVisuallyClipped, setIsVisuallyClipped] = useState(false);

  const canExpand = row.expanded || hasHiddenContent || isVisuallyClipped;

  // Only single-line thoughts with no hidden lines need a width check: if the
  // entire line fits, omit the expand affordance; if a narrow pane clips it,
  // keep the toggle so the hidden tail stays reachable. Re-runs when
  // `canExpand` flips so the observer re-attaches to the newly mounted span.
  useLayoutEffect(() => {
    if (hasHiddenContent || row.expanded) {
      setIsVisuallyClipped(false);
      return;
    }
    const element = excerptRef.current;
    if (!element) return;
    const measure = () => {
      setIsVisuallyClipped(element.scrollWidth > element.clientWidth + 1);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [canExpand, excerpt, hasHiddenContent, row.expanded]);
  if (!canExpand) {
    return (
      <div className="min-w-0 px-1 py-0.5" data-timeline-thought data-folded>
        <div
          className="flex w-full min-w-0 items-center gap-1.5 py-0.5 text-left text-[13px] leading-5 text-muted-foreground"
          aria-label={`Thought: ${excerpt}`}
        >
          <BrainIcon className="size-3.5 shrink-0 opacity-70" aria-hidden />
          {excerpt.length > 0 ? (
            <span ref={excerptRef} className="min-w-0 truncate">
              {excerpt}
            </span>
          ) : null}
        </div>
      </div>
    );
  }

  const handleExpandedContainerClick = (event: MouseEvent<HTMLDivElement>) => {
    if (event.defaultPrevented) return;
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest("a, button, input, textarea, select, summary, [role='button']")) {
      return;
    }
    const selection = typeof window !== "undefined" ? window.getSelection() : null;
    if (selection && selection.toString().trim().length > 0) {
      return;
    }
    ctx.onToggleThought(row.id);
  };

  if (row.expanded) {
    return (
      <div
        className="group/thought flex min-w-0 cursor-pointer items-start gap-2 rounded-md px-1 py-0.5 transition-colors hover:bg-accent/25"
        data-timeline-thought
        data-folded
        data-thought-expanded="true"
        data-timeline-disclosure="expanded"
        onClick={handleExpandedContainerClick}
      >
        <button
          type="button"
          className="relative flex min-h-6 min-w-6 shrink-0 cursor-pointer items-center justify-center gap-1 rounded-sm px-0.5 py-0.5 text-muted-foreground transition-colors duration-150 hover:text-foreground pointer-coarse:min-h-11 pointer-coarse:min-w-11 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70"
          aria-expanded
          aria-controls={bodyId}
          aria-label="Hide thought"
          onClick={() => ctx.onToggleThought(row.id)}
        >
          <BrainIcon className="size-3.5 shrink-0 opacity-70" aria-hidden />
          <ChevronRightIcon
            className="size-3.5 shrink-0 rotate-90 opacity-60 transition-transform duration-150"
            aria-hidden
          />
        </button>
        <div
          id={bodyId}
          className="min-w-0 flex-1 border-s border-[var(--line)] ps-3 [&_.chat-markdown>*:first-child]:mt-0"
        >
          <ChatMarkdown
            text={row.text}
            cwd={ctx.markdownCwd}
            threadRef={ctx.threadRef ?? undefined}
            skills={ctx.skills}
          />
        </div>
      </div>
    );
  }

  return (
    <div className="min-w-0 px-1 py-0.5" data-timeline-thought data-folded>
      <button
        type="button"
        className="group flex min-h-6 w-full min-w-0 cursor-pointer items-center gap-2 rounded-md py-0.5 text-left text-[13px] leading-5 text-muted-foreground transition-colors duration-150 hover:text-foreground pointer-coarse:min-h-11 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70"
        aria-expanded={false}
        aria-controls={bodyId}
        // The brain says what the row is; the name is for screen readers.
        aria-label={`Thought: ${excerpt}`}
        onClick={() => ctx.onToggleThought(row.id)}
      >
        <span className="flex shrink-0 items-center gap-1">
          <BrainIcon className="size-3.5 shrink-0 opacity-70" aria-hidden />
          <ChevronRightIcon
            className="size-3.5 shrink-0 opacity-60 transition-transform duration-150"
            aria-hidden
          />
        </span>
        {excerpt.length > 0 ? (
          <span ref={excerptRef} className="min-w-0 truncate">
            {excerpt}
          </span>
        ) : null}
      </button>
    </div>
  );
}

function ProviderTransitionTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "provider-transition" }>;
}) {
  return (
    <div
      className="flex items-center gap-3 py-2 text-muted-foreground"
      role="status"
      aria-label={row.detail ? `${row.label}. ${row.detail}` : row.label}
    >
      <span className="h-px min-w-4 flex-1 bg-border/70" aria-hidden="true" />
      <span className="min-w-0 text-center">
        <span className="block font-medium text-foreground/80 text-xs">{row.label}</span>
        {row.detail ? <span className="mt-0.5 block text-[11px]">{row.detail}</span> : null}
      </span>
      <span className="h-px min-w-4 flex-1 bg-border/70" aria-hidden="true" />
    </div>
  );
}

/**
 * Collapsed chip showing newly added Solla host MCP tools delivered to an
 * existing or resumed session; expands to the exact prompt sent to the agent.
 */
function SollaToolUpdateTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "solla-tool-update" }>;
}) {
  const ctx = use(TimelineRowCtx);
  const [expanded, setExpanded] = useState(false);
  const body = stripSollaToolUpdateTags(row.prompt);
  return (
    <div className="flex flex-col items-end gap-1.5 py-0.5">
      <button
        type="button"
        className="inline-flex items-center gap-1.5 rounded-full border border-border bg-accent/70 px-2.5 py-1 text-xs font-medium text-foreground/80 transition-colors hover:bg-accent"
        aria-expanded={expanded}
        onClick={() => setExpanded((current) => !current)}
      >
        <span className="max-w-[min(28rem,70vw)] truncate">{row.label}</span>
        <WrenchIcon className="size-3.5 shrink-0" aria-hidden />
      </button>
      {expanded ? (
        <div className="max-w-[80%] rounded-[14px] rounded-tr-[5px] bg-accent p-3">
          <CollapsibleUserMessageBody
            text={body}
            terminalContexts={[]}
            skills={ctx.skills}
            markdownCwd={ctx.markdownCwd}
          />
        </div>
      ) : null}
    </div>
  );
}

/**
 * Where one sitting ended and the next began.
 *
 * The orchestrator thread never closes, so without this the transcript reads as
 * one endless conversation when it is really dozens — and both the reader and
 * the model lose track of which exchange a line belongs to. Styled like the
 * provider transition above because it carries the same instruction: what
 * follows starts over.
 */
const CONVERSATION_BOUNDARY_FORMAT = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

function ConversationBoundaryTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "conversation-boundary" }>;
}) {
  const startedAt = Date.parse(row.createdAt);
  const when = Number.isFinite(startedAt)
    ? CONVERSATION_BOUNDARY_FORMAT.format(new Date(startedAt))
    : null;
  return (
    <div
      className="flex items-center gap-3 py-2 text-muted-foreground"
      role="separator"
      aria-label={when ? `New conversation, ${when}` : "New conversation"}
    >
      <span className="h-px min-w-4 flex-1 bg-border/70" aria-hidden="true" />
      <span className="min-w-0 text-center">
        <span className="block font-medium text-foreground/80 text-xs">New conversation</span>
        {when ? <span className="mt-0.5 block text-[11px]">{when}</span> : null}
      </span>
      <span className="h-px min-w-4 flex-1 bg-border/70" aria-hidden="true" />
    </div>
  );
}

function UserTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "message" }> }) {
  const ctx = use(TimelineRowCtx);
  const highlightedMessageId = use(TimelineHighlightedMessageCtx);
  const isHighlighted = highlightedMessageId === row.message.id;
  const [syntheticPromptExpanded, setSyntheticPromptExpanded] = useState(false);
  const [editExpanded, setEditExpanded] = useState(false);
  const [shipItExpanded, setShipItExpanded] = useState(false);
  const [editing, setEditing] = useState(false);
  const [originalVersionForEditId, setOriginalVersionForEditId] = useState<MessageId | null>(null);
  const userImages = (row.message.attachments ?? []).filter(
    (attachment) => attachment.type === "image",
  );
  const voiceNotes = (row.message.attachments ?? []).filter(
    (attachment) => attachment.type === "audio",
  );
  const [interruptedExpanded, setInterruptedExpanded] = useState(false);
  // Stripped first. `deriveDisplayedUserMessageState` needs `<element_context>`
  // to be the trailing block, and this one is appended after it at send time.
  // A message from another chat reads without its "From the X chat:" opening:
  // the sender chip already says who wrote it.
  const incomingMessages = isIncomingMessagesOrigin(row.message)
    ? parseIncomingMessagesText(row.message.text)
    : null;
  const interrupted = extractTrailingInterruptedTasksNotice(
    incomingMessages !== null
      ? incomingMessages.body
      : hasChatSender(row.message)
        ? stripSenderIntroduction(row.message.text)
        : row.message.text,
  );
  const displayedUserMessage = deriveDisplayedUserMessageState(interrupted.promptText);
  const terminalContexts = displayedUserMessage.contexts;
  const previewAnnotations: ParsedPreviewAnnotation[] = [];
  let visibleText = displayedUserMessage.visibleText;
  while (true) {
    const extracted = extractTrailingPreviewAnnotation(visibleText);
    if (!extracted.annotation) break;
    previewAnnotations.unshift(extracted.annotation);
    visibleText = extracted.promptText;
  }
  const elementContextState = extractTrailingElementContexts(visibleText);
  const elementContexts = [
    ...displayedUserMessage.elementContexts,
    ...elementContextState.contexts,
  ];
  const previewImages = userImages.filter((image) => image.name.startsWith("preview-annotation-"));
  const regularImages = userImages.filter((image) => !image.name.startsWith("preview-annotation-"));
  const canRevertAgentWork = typeof row.revertTurnCount === "number";
  const isDelivered = ctx.deliveredMessageIds.has(row.message.id);
  const deliveryState = messageDeliveryState({
    // Still only the client's own echo — the server has not stored it yet, so it
    // cannot claim to have been sent. On a dropped link this can persist.
    isOptimistic: ctx.pendingMessageIds.has(row.message.id),
    isDelivered,
  });
  const unsent =
    row.message.voiceTranscript !== true && ctx.unsentMessage?.messageId === row.message.id
      ? ctx.unsentMessage
      : null;
  const showDeliveryIndicator =
    unsent === null &&
    // Voice-transcript rows are history of a conversation that already
    // happened aloud — they are never dispatched to a provider, so a delivery
    // indicator would show "Queued" forever.
    row.message.voiceTranscript !== true &&
    shouldShowDeliveryIndicator({
      isOptimistic: ctx.pendingMessageIds.has(row.message.id),
      isDelivered,
      isNewestUserMessage: ctx.newestUserMessageId === row.message.id,
      providerReportsDelivery: ctx.deliveryReceiptsExpected,
      threadReportsDelivery: threadReportsDelivery(ctx.deliveredMessageIds),
    });

  const settingsUpdate = row.message.senderThreadId
    ? null
    : parseSettingsUpdatePrompt(row.message.text);
  if (settingsUpdate !== null) {
    return (
      <div
        className="flex items-center gap-3 py-1"
        role="separator"
        aria-label={`Settings updated: ${settingsUpdate.description}${row.settingsUpdateCompleted ? ". Switch complete" : ". Applying settings"}`}
      >
        <div className="h-px flex-1 bg-border/70" />
        <span className="inline-flex items-center gap-1.5 rounded-full border border-border bg-background/60 px-2.5 py-0.5 text-[11px] font-medium text-muted-foreground">
          <SlidersHorizontalIcon className="size-3" aria-hidden />
          {settingsUpdate.description}
          {row.settingsUpdateCompleted ? (
            <CheckIcon
              className="size-3 text-emerald-600 dark:text-emerald-400"
              aria-label="Switch complete"
            />
          ) : null}
        </span>
        <div className="h-px flex-1 bg-border/70" />
      </div>
    );
  }

  const automaticChip = automaticMessageChip(row.message);

  if (automaticChip !== null) {
    const ChipIcon = AUTOMATIC_MESSAGE_CHIP_ICON[automaticChip.kind];
    const visibleRegularImages = regularImages.filter(
      (image) =>
        !image.previewUnavailable && !ctx.unavailableImageIds.has(messageImageId(image.id)),
    );
    const hasChipAttachments =
      voiceNotes.length > 0 ||
      visibleRegularImages.length > 0 ||
      previewAnnotations.length > 0 ||
      elementContexts.length > 0;
    return (
      <div className="flex flex-col items-end gap-1.5">
        <button
          type="button"
          className="inline-flex items-center gap-1.5 rounded-full border border-border bg-accent/70 px-2.5 py-1 text-xs font-medium text-foreground/80 transition-colors hover:bg-accent"
          aria-expanded={syntheticPromptExpanded}
          onClick={() => setSyntheticPromptExpanded((expanded) => !expanded)}
        >
          <span className="max-w-[min(28rem,70vw)] truncate">{automaticChip.label}</span>
          <ChipIcon className="size-3.5 shrink-0" aria-hidden />
        </button>
        {hasChipAttachments ? (
          <div className="flex max-w-[80%] flex-col items-end gap-2">
            {voiceNotes.length > 0 ? (
              <div className="flex flex-col gap-2">
                {voiceNotes.map((note) => (
                  <VoiceNoteChip
                    key={note.id}
                    src={note.previewUrl}
                    durationMs={note.durationMs}
                    transcript={note.transcript}
                    pending={ctx.pendingMessageIds.has(row.message.id)}
                  />
                ))}
              </div>
            ) : null}
            <UserMessageImageGrid
              images={regularImages}
              environmentId={ctx.activeThreadEnvironmentId}
              unavailableImageIds={ctx.unavailableImageIds}
              onOpenImage={ctx.onOpenTimelineImage}
            />
            {previewAnnotations.map((annotation, index) => (
              <UserMessagePreviewAnnotationCard
                key={annotation.id}
                annotation={annotation}
                image={previewImages[index] ?? null}
              />
            ))}
            {elementContexts.length > 0 ? (
              <div className="flex flex-wrap justify-end gap-1.5">
                {elementContexts.map((context) => (
                  <UserMessageElementContextChip
                    key={`${context.header}:${context.body}`}
                    context={context}
                  />
                ))}
              </div>
            ) : null}
          </div>
        ) : null}
        {interrupted.titles.length > 0 ? (
          <div className="flex flex-col items-end gap-1">
            <button
              type="button"
              className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 text-[10px] font-medium text-amber-700 transition-colors hover:bg-amber-500/20 dark:text-amber-400"
              aria-expanded={interruptedExpanded}
              data-scroll-anchor-ignore
              onClick={() => setInterruptedExpanded((expanded) => !expanded)}
            >
              <OctagonXIcon className="size-3 shrink-0" aria-hidden />
              <span>{describeInterruptedTasks(interrupted.titles)}</span>
            </button>
            {interruptedExpanded ? (
              <div className="rounded-md border border-border bg-background/60 px-2 py-1.5 text-[11px] text-muted-foreground">
                <p className="mb-1">
                  Sending this message cancelled these. The agent was told to restart any that are
                  still needed.
                </p>
                <ul className="list-inside list-disc space-y-0.5">
                  {interrupted.titles.map((title, index) => (
                    <li key={`${index}:${title}`}>{title}</li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        ) : null}
        {showDeliveryIndicator ? (
          <MessageDeliveryIndicator state={deliveryState} providerName={ctx.deliveryProviderName} />
        ) : null}
        {unsent ? (
          <UnsentMessageIndicator messageId={row.message.id} detail={unsent.detail} />
        ) : null}
        {syntheticPromptExpanded ? (
          <>
            <div className="max-w-[80%] rounded-[14px] rounded-tr-[5px] bg-accent p-3">
              <CollapsibleUserMessageBody
                text={
                  automaticChip.kind === "solla-tool-update"
                    ? stripSollaToolUpdateTags(elementContextState.promptText)
                    : elementContextState.promptText
                }
                terminalContexts={terminalContexts}
                skills={ctx.skills}
                markdownCwd={ctx.markdownCwd}
              />
            </div>
            <DeleteMessageButton messageId={row.message.id} />
          </>
        ) : null}
      </div>
    );
  }

  const replies = ctx.repliesByMessageId.get(row.message.id) ?? NO_REPLIES;
  const edits = ctx.editsByOriginalId.get(row.message.id) ?? NO_EDITS;
  const latestEdit = edits.at(-1) ?? null;
  const parsedEdit = parseEditedMessage(row.message);
  const parsedShipIt =
    parsedEdit === null
      ? parseShipItMessage({ id: row.message.id, text: interrupted.promptText })
      : null;

  if (parsedShipIt !== null) {
    const isFreshLaunch = Date.now() - Date.parse(row.message.createdAt) < 4_000;
    const repliesControl =
      replies.length > 0 ? (
        <MessageRepliesButton count={replies.length}>
          {replies.map((reply) => (
            <div key={reply.id} className="min-w-0" data-message-reply-id={reply.id}>
              <ChatMarkdown
                text={reply.text}
                cwd={ctx.markdownCwd}
                threadRef={ctx.threadRef ?? undefined}
                isStreaming={false}
                assetRevision={reply.id}
                sourceMessageId={reply.id}
                skills={ctx.skills}
              />
              <p className="mt-1 text-muted-foreground text-xs tabular-nums">
                {formatShortTimestamp(reply.createdAt, ctx.timestampFormat)}
              </p>
            </div>
          ))}
        </MessageRepliesButton>
      ) : null;
    const collapsedMeta =
      repliesControl !== null ? (
        <div className="flex flex-wrap items-center justify-end gap-2 pe-1">{repliesControl}</div>
      ) : null;
    const expandedFooter = (
      <div className="flex w-full max-w-[80%] flex-wrap items-center justify-end gap-1.5 pe-1 text-xs tabular-nums">
        {repliesControl}
        {repliesControl !== null ? (
          <span aria-hidden className="text-muted-foreground/50">
            ·
          </span>
        ) : null}
        <div className="flex shrink-0 items-center gap-2">
          <Tooltip>
            <TooltipTrigger render={<p className="text-muted-foreground text-xs tabular-nums" />}>
              {formatShortTimestamp(row.message.createdAt, ctx.timestampFormat)}
            </TooltipTrigger>
            <TooltipPopup>
              {formatChatTimestampTooltip(row.message.createdAt, ctx.timestampFormat)}
            </TooltipPopup>
          </Tooltip>
          <div className="flex items-center gap-0.5 max-md:gap-5 pointer-coarse:gap-5">
            <MessageCopyButton text={parsedShipIt.prompt} variant="ghost" />
            <DeleteMessageButton messageId={row.message.id} />
          </div>
        </div>
      </div>
    );
    const deliveryNotice = (
      <>
        {showDeliveryIndicator ? (
          <MessageDeliveryIndicator state={deliveryState} providerName={ctx.deliveryProviderName} />
        ) : null}
        {unsent ? (
          <UnsentMessageIndicator messageId={row.message.id} detail={unsent.detail} />
        ) : null}
      </>
    );
    return (
      <ShipItMessageChipRow
        messageId={row.message.id}
        label={parsedShipIt.label}
        isHighlighted={isHighlighted}
        expanded={shipItExpanded}
        animateRocket={isFreshLaunch}
        onToggleExpanded={() => setShipItExpanded((expanded) => !expanded)}
        renderBody={
          <CollapsibleUserMessageBody
            text={parsedShipIt.prompt}
            terminalContexts={[]}
            skills={ctx.skills}
            markdownCwd={ctx.markdownCwd}
          />
        }
        collapsedMeta={collapsedMeta}
        expandedFooter={expandedFooter}
        deliveryNotice={deliveryNotice}
      />
    );
  }

  if (parsedEdit !== null) {
    const originalId = parsedEdit.originalMessageId as MessageId | null;
    if (editing && ctx.onEditUserMessage !== undefined) {
      return (
        <div className="group flex flex-col items-end gap-1">
          <InlineUserMessageEditor
            initialText={parsedEdit.editedText}
            onCancel={() => setEditing(false)}
            onSubmit={(editedText) =>
              ctx.onEditUserMessage!({
                messageId: row.message.id,
                originalText: parsedEdit.editedText,
                editedText,
              })
            }
          />
        </div>
      );
    }
    const originalLink =
      originalId !== null ? (
        <EditedMessageOriginalLink
          originalId={originalId}
          originalExcerpt={parsedEdit.originalExcerpt}
          onScrollToMessage={ctx.onScrollToMessage}
        />
      ) : null;
    const newerEditLink =
      latestEdit !== null ? (
        <OriginalMessageEditedLink
          editCount={edits.length}
          latestEditId={latestEdit.id}
          label={edits.length === 1 ? "Newer edit" : `Newer edits (${edits.length})`}
          onScrollToMessage={ctx.onScrollToMessage}
        />
      ) : null;
    const repliesControl =
      replies.length > 0 ? (
        <MessageRepliesButton count={replies.length}>
          {replies.map((reply) => (
            <div key={reply.id} className="min-w-0" data-message-reply-id={reply.id}>
              <ChatMarkdown
                text={reply.text}
                cwd={ctx.markdownCwd}
                threadRef={ctx.threadRef ?? undefined}
                isStreaming={false}
                assetRevision={reply.id}
                sourceMessageId={reply.id}
                skills={ctx.skills}
              />
              <p className="mt-1 text-muted-foreground text-xs tabular-nums">
                {formatShortTimestamp(reply.createdAt, ctx.timestampFormat)}
              </p>
            </div>
          ))}
        </MessageRepliesButton>
      ) : null;
    const collapsedMeta =
      originalLink !== null || newerEditLink !== null || repliesControl !== null ? (
        <div className="flex flex-wrap items-center justify-end gap-2 pe-1">
          {originalLink}
          {newerEditLink}
          {repliesControl}
        </div>
      ) : null;
    const expandedFooter = (
      <div className="flex w-full max-w-[80%] flex-wrap items-center justify-end gap-1.5 pe-1 text-xs tabular-nums">
        {originalLink}
        {newerEditLink}
        {repliesControl}
        {originalLink !== null || newerEditLink !== null || repliesControl !== null ? (
          <span aria-hidden className="text-muted-foreground/50">
            ·
          </span>
        ) : null}
        <div className="flex shrink-0 items-center gap-2">
          <Tooltip>
            <TooltipTrigger render={<p className="text-muted-foreground text-xs tabular-nums" />}>
              {formatShortTimestamp(row.message.createdAt, ctx.timestampFormat)}
            </TooltipTrigger>
            <TooltipPopup>
              {formatChatTimestampTooltip(row.message.createdAt, ctx.timestampFormat)}
            </TooltipPopup>
          </Tooltip>
          <div className="flex items-center gap-0.5 max-md:gap-5 pointer-coarse:gap-5">
            {ctx.onEditUserMessage !== undefined && parsedEdit.editedText.trim().length > 0 ? (
              <EditUserMessageButton onClick={() => setEditing(true)} />
            ) : null}
            {parsedEdit.editedText.trim().length > 0 ? (
              <MessageCopyButton text={parsedEdit.editedText} variant="ghost" />
            ) : null}
            <DeleteMessageButton messageId={row.message.id} />
          </div>
        </div>
      </div>
    );
    const deliveryNotice = (
      <>
        {showDeliveryIndicator ? (
          <MessageDeliveryIndicator state={deliveryState} providerName={ctx.deliveryProviderName} />
        ) : null}
        {unsent ? (
          <UnsentMessageIndicator messageId={row.message.id} detail={unsent.detail} />
        ) : null}
      </>
    );
    return (
      <EditedMessageChipRow
        messageId={row.message.id}
        isHighlighted={isHighlighted}
        expanded={editExpanded}
        onToggleExpanded={() => setEditExpanded((expanded) => !expanded)}
        renderEditedBody={
          <CollapsibleUserMessageBody
            text={parsedEdit.editedText}
            terminalContexts={[]}
            skills={ctx.skills}
            markdownCwd={ctx.markdownCwd}
          />
        }
        collapsedMeta={collapsedMeta}
        expandedFooter={expandedFooter}
        deliveryNotice={deliveryNotice}
      />
    );
  }

  const originalText =
    voiceNotes.length > 0 && elementContextState.promptText === "[Voice note attached]"
      ? ""
      : visibleAttachmentMessageText(elementContextState.promptText, userImages.length > 0);
  const editedText = latestEdit === null ? undefined : parseEditedMessage(latestEdit)?.editedText;
  const showOriginal = originalVersionForEditId === latestEdit?.id;
  const effectiveUserText = showOriginal ? originalText : (editedText ?? originalText);
  const editableText = (editedText ?? originalText).trim();
  const copyText = visibleAttachmentMessageText(
    !showOriginal && editedText !== undefined ? editedText : displayedUserMessage.copyText,
    userImages.length > 0,
  );
  const questionResponse =
    editedText === undefined || showOriginal
      ? parseUserInputResponseMessage(row.message.id, effectiveUserText)
      : null;
  const canEditUserMessage =
    !row.message.senderThreadId &&
    ctx.onEditUserMessage !== undefined &&
    editableText.length > 0 &&
    row.message.voiceTranscript !== true;

  const messageFooter = (
    <div
      className={
        row.message.senderThreadId
          ? "mt-2 flex w-full flex-wrap items-center justify-start gap-x-2 gap-y-1.5 text-xs tabular-nums"
          : "flex w-full max-w-[80%] flex-wrap items-center justify-end gap-1.5 pe-1 text-xs tabular-nums"
      }
    >
      {latestEdit !== null ? (
        <>
          <OriginalMessageEditedLink
            editCount={edits.length}
            latestEditId={latestEdit.id}
            onScrollToMessage={ctx.onScrollToMessage}
          />
          <button
            type="button"
            className="cursor-pointer text-[11px] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
            onClick={() => setOriginalVersionForEditId(showOriginal ? null : latestEdit.id)}
          >
            {showOriginal ? "Show latest" : "Show original"}
          </button>
          <span aria-hidden className="text-muted-foreground/50">
            ·
          </span>
        </>
      ) : null}
      {replies.length > 0 ? (
        <MessageRepliesButton count={replies.length}>
          {replies.map((reply) => (
            <div key={reply.id} className="min-w-0" data-message-reply-id={reply.id}>
              <ChatMarkdown
                text={reply.text}
                cwd={ctx.markdownCwd}
                threadRef={ctx.threadRef ?? undefined}
                isStreaming={false}
                assetRevision={reply.id}
                sourceMessageId={reply.id}
                skills={ctx.skills}
              />
              <p className="mt-1 text-muted-foreground text-xs tabular-nums">
                {formatShortTimestamp(reply.createdAt, ctx.timestampFormat)}
              </p>
            </div>
          ))}
        </MessageRepliesButton>
      ) : null}
      <div className="flex shrink-0 items-center gap-2">
        <Tooltip>
          <TooltipTrigger render={<p className="text-muted-foreground text-xs tabular-nums" />}>
            {formatShortTimestamp(row.message.createdAt, ctx.timestampFormat)}
          </TooltipTrigger>
          <TooltipPopup>
            {formatChatTimestampTooltip(row.message.createdAt, ctx.timestampFormat)}
          </TooltipPopup>
        </Tooltip>
        <div className="flex items-center gap-0.5 max-md:gap-5 pointer-coarse:gap-5">
          {canRevertAgentWork && <RevertUserMessageButton messageId={row.message.id} />}
          {canEditUserMessage ? <EditUserMessageButton onClick={() => setEditing(true)} /> : null}
          {Boolean(row.message.senderThreadId) && displayedUserMessage.copyText ? (
            <ReplyToMessageButton text={displayedUserMessage.copyText} />
          ) : null}
          {copyText && <MessageCopyButton text={copyText} variant="ghost" />}
          <DeleteMessageButton messageId={row.message.id} />
        </div>
      </div>
      {showDeliveryIndicator ? (
        <MessageDeliveryIndicator state={deliveryState} providerName={ctx.deliveryProviderName} />
      ) : null}
      {unsent ? (
        <UnsentMessageIndicator
          messageId={row.message.id}
          detail={unsent.detail}
          className={row.message.senderThreadId ? "ml-auto" : undefined}
        />
      ) : null}
    </div>
  );

  const senderThreadId = row.message.senderThreadId;
  const visibleRegularImages = regularImages.filter(
    (image) => !image.previewUnavailable && !ctx.unavailableImageIds.has(messageImageId(image.id)),
  );
  const hasVisibleBubbleContent =
    voiceNotes.length > 0 ||
    visibleRegularImages.length > 0 ||
    previewAnnotations.length > 0 ||
    elementContexts.length > 0 ||
    terminalContexts.length > 0 ||
    effectiveUserText.trim().length > 0 ||
    interrupted.titles.length > 0 ||
    (row.message.inputOrigin === "transcription" && voiceNotes.length === 0) ||
    Boolean(senderThreadId);
  if (!hasVisibleBubbleContent && regularImages.length > 0) {
    return null;
  }
  if (editing && canEditUserMessage && ctx.onEditUserMessage !== undefined) {
    return (
      <div className="group flex flex-col items-end gap-1">
        <InlineUserMessageEditor
          initialText={editableText}
          onCancel={() => setEditing(false)}
          onSubmit={(editedText) =>
            ctx.onEditUserMessage!({
              messageId: row.message.id,
              originalText: editableText,
              editedText,
            })
          }
        />
      </div>
    );
  }
  return (
    <div
      className={
        senderThreadId ? "group flex items-start gap-2.5" : "group flex flex-col items-end gap-1"
      }
      style={senderThreadId ? senderHueStyle(senderThreadId) : undefined}
    >
      {senderThreadId ? (
        <SenderThreadAvatar
          routeRef={ctx.threadRef}
          environmentId={ctx.activeThreadEnvironmentId}
          senderThreadId={senderThreadId}
          title={row.message.senderThreadTitle}
          viaMessages={isMessagesBridgeText({
            senderThreadId,
            senderThreadTitle: row.message.senderThreadTitle,
            threadId: ctx.threadRef?.threadId ?? null,
          })}
        />
      ) : null}
      <div
        className={cn(
          senderThreadId
            ? `${SENDER_BUBBLE_CLASS_NAME} max-w-[min(90%,calc(100%-2.625rem))]`
            : "relative max-w-[80%] rounded-[14px] rounded-tr-[5px] border border-[var(--gold-line)] bg-[var(--gold-tint)] px-3.5 py-3 transition-shadow",
          isHighlighted && "ring-2 ring-ring/70 ring-offset-1 ring-offset-background",
        )}
      >
        {voiceNotes.length > 0 && (
          <div className="mb-2 flex flex-col gap-2">
            {voiceNotes.map((note) => (
              <VoiceNoteChip
                key={note.id}
                src={note.previewUrl}
                durationMs={note.durationMs}
                transcript={note.transcript}
                pending={ctx.pendingMessageIds.has(row.message.id)}
              />
            ))}
          </div>
        )}
        <UserMessageImageGrid
          images={regularImages}
          environmentId={ctx.activeThreadEnvironmentId}
          className="mb-2"
          unavailableImageIds={ctx.unavailableImageIds}
          onOpenImage={ctx.onOpenTimelineImage}
        />
        {previewAnnotations.map((annotation, index) => (
          <UserMessagePreviewAnnotationCard
            key={annotation.id}
            annotation={annotation}
            image={previewImages[index] ?? null}
          />
        ))}
        {elementContexts.length > 0 ? (
          <div className="mb-2 flex flex-wrap gap-1.5">
            {elementContexts.map((context) => (
              <UserMessageElementContextChip
                key={`${context.header}:${context.body}`}
                context={context}
              />
            ))}
          </div>
        ) : null}
        {incomingMessages !== null ? (
          <div className="mb-1 text-xs font-semibold text-foreground/85">
            {incomingMessages.senderName}
          </div>
        ) : null}
        {questionResponse ? (
          <div className="space-y-2.5">
            {questionResponse.sections.map((section) => (
              <div key={section.offset} className="space-y-0.5">
                {section.question ? <AnsweredQuestionQuote question={section.question} /> : null}
                <CollapsibleUserMessageBody
                  text={section.answer}
                  terminalContexts={[]}
                  skills={ctx.skills}
                  markdownCwd={ctx.markdownCwd}
                />
              </div>
            ))}
            {questionResponse.preferFewerQuestions ? (
              <p className="text-xs text-muted-foreground">Ask fewer questions</p>
            ) : null}
          </div>
        ) : (
          <CollapsibleUserMessageBody
            text={effectiveUserText}
            terminalContexts={terminalContexts}
            skills={ctx.skills}
            markdownCwd={ctx.markdownCwd}
          />
        )}
        {interrupted.titles.length > 0 ? (
          <div className="mt-2 flex flex-col items-start gap-1">
            <button
              type="button"
              className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 text-[10px] font-medium text-amber-700 transition-colors hover:bg-amber-500/20 dark:text-amber-400"
              aria-expanded={interruptedExpanded}
              data-scroll-anchor-ignore
              onClick={() => setInterruptedExpanded((expanded) => !expanded)}
            >
              <OctagonXIcon className="size-3 shrink-0" aria-hidden />
              <span>{describeInterruptedTasks(interrupted.titles)}</span>
            </button>
            {interruptedExpanded ? (
              <div className="rounded-md border border-border bg-background/60 px-2 py-1.5 text-[11px] text-muted-foreground">
                <p className="mb-1">
                  Sending this message cancelled these. The agent was told to restart any that are
                  still needed.
                </p>
                <ul className="list-inside list-disc space-y-0.5">
                  {interrupted.titles.map((title, index) => (
                    // Index is part of the key on purpose: two tasks can carry
                    // the same title, and this list is parsed from immutable
                    // message text, so it never reorders or grows.
                    // eslint-disable-next-line react/no-array-index-key
                    <li key={`${index}:${title}`} className="truncate">
                      {title}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        ) : null}
        {row.message.inputOrigin === "transcription" && voiceNotes.length === 0 ? (
          <div className="mt-2 flex justify-start">
            <span className="rounded-full border border-border bg-background/55 px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
              Transcribed
            </span>
          </div>
        ) : null}
        {senderThreadId ? messageFooter : null}
      </div>
      {!senderThreadId ? messageFooter : null}
    </div>
  );
}

/**
 * WhatsApp-style delivery state for a user message.
 *
 * One check means the orchestrator stored it; two mean the provider actually
 * pulled it into its agent loop. The gap between them is the steering window —
 * a message sent mid-turn waits in the prompt queue, and until now there was no
 * way to tell a steer that had landed from one the CLI had not reached.
 *
 * Unlike the timestamp and copy button beside it, this is not gated on hover:
 * an indicator you have to go looking for cannot answer "did that land?".
 */
function MessageDeliveryIndicator({
  state,
  providerName,
}: {
  state: Exclude<MessageDeliveryState, "pending"> | "pending";
  providerName: string;
}) {
  const label = messageDeliveryLabel(state, providerName);
  const showInlineStatus = state !== "read";

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            className={cn(
              "flex shrink-0 items-center gap-1 text-[11px] font-medium text-muted-foreground",
              // Delivered reads in the accent: it is the one state worth
              // noticing at a glance.
              state === "read" && "text-gold-600 dark:text-gold-400",
            )}
            aria-label={label}
            role="status"
          />
        }
      >
        {state === "pending" ? (
          <LoaderCircleIcon className="size-3 animate-spin" aria-hidden />
        ) : state === "read" ? (
          // Overlapped pair, second check tucked left — the WhatsApp shape.
          <span className="flex items-center">
            <CheckIcon className="size-3.5" aria-hidden />
            <CheckIcon className="-ms-2 size-3.5" aria-hidden />
          </span>
        ) : (
          <CheckIcon className="size-3" aria-hidden />
        )}
        {showInlineStatus ? <span>{label}</span> : null}
      </TooltipTrigger>
      <TooltipPopup>{label}</TooltipPopup>
    </Tooltip>
  );
}

/**
 * Replaces the delivery indicator when a message's turn failed for good, so
 * the row stops promising it is queued. Send again delivers the same message
 * with the thread's current model.
 */
function UnsentMessageIndicator({
  messageId,
  detail,
  className,
}: {
  messageId: MessageId;
  detail: string;
  className?: string | undefined;
}) {
  const ctx = use(TimelineRowCtx);
  const sending = ctx.sendingAgainMessageIds.has(messageId);

  return (
    <span className={cn("flex shrink-0 items-center gap-1.5", className)}>
      <Tooltip>
        <TooltipTrigger
          render={
            <span
              className="flex items-center gap-1 text-[11px] font-medium text-muted-foreground"
              aria-label={`Not sent: ${detail}`}
              role="status"
            />
          }
        >
          <CircleAlertIcon className="size-3" aria-hidden />
          <span>Not sent</span>
        </TooltipTrigger>
        <TooltipPopup className="max-w-80">{detail}</TooltipPopup>
      </Tooltip>
      <Button
        type="button"
        size="xs"
        variant="outline"
        disabled={sending}
        aria-busy={sending || undefined}
        onClick={() => ctx.onSendAgain(messageId)}
      >
        {sending ? (
          <LoaderCircleIcon
            className="size-3 animate-spin motion-reduce:animate-none"
            aria-hidden
          />
        ) : null}
        {sending ? "Sending…" : "Send again"}
      </Button>
    </span>
  );
}

function RevertUserMessageButton({ messageId }: { messageId: MessageId }) {
  const ctx = use(TimelineRowCtx);
  const activity = use(TimelineRowActivityCtx);

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={activity.isRevertingCheckpoint || activity.isWorking}
            onClick={() => ctx.onRevertUserMessage(messageId)}
            aria-label="Revert to this message"
          />
        }
      >
        <Undo2Icon className="size-3" />
      </TooltipTrigger>
      <TooltipPopup side="top">Revert to this message</TooltipPopup>
    </Tooltip>
  );
}

/** Quotes a non-self message into the composer and focuses the input box. */
function ReplyToMessageButton({ text }: { text: string }) {
  const ctx = use(TimelineRowCtx);
  const onReply = ctx.onReplyToMessage;
  if (onReply === undefined || text.trim().length === 0) return null;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={() => onReply(text)}
            aria-label="Reply to message"
          />
        }
      >
        <ReplyIcon className="size-3" />
      </TooltipTrigger>
      <TooltipPopup side="top">Reply</TooltipPopup>
    </Tooltip>
  );
}

/** Deletes a message for good, after a confirmation the chat view shows. */
function DeleteMessageButton({ messageId }: { messageId: MessageId }) {
  const ctx = use(TimelineRowCtx);
  const activity = use(TimelineRowActivityCtx);
  const onDelete = ctx.onDeleteMessage;
  if (onDelete === undefined) return null;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={activity.isWorking}
            onClick={() => onDelete(messageId)}
            aria-label="Delete message"
          />
        }
      >
        <Trash2Icon className="size-3" />
      </TooltipTrigger>
      <TooltipPopup side="top">
        {activity.isWorking ? "Stop the chat to delete a message" : "Delete message"}
      </TooltipPopup>
    </Tooltip>
  );
}

function TurnFoldTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "turn-fold" }> }) {
  const ctx = use(TimelineRowCtx);
  const Icon = row.expanded ? ChevronDownIcon : ChevronRightIcon;

  return (
    <div className="pb-2 pt-1">
      <button
        type="button"
        aria-expanded={row.expanded}
        data-scroll-anchor-ignore
        onClick={() => ctx.onToggleTurnFold(row.turnIds)}
        className="flex min-h-6 cursor-pointer select-none items-center gap-1 rounded-md px-1.5 py-0.5 text-xs text-muted-foreground tabular-nums transition-colors hover:text-foreground max-sm:min-h-9 pointer-coarse:min-h-11 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
      >
        <span>{row.label}</span>
        <Icon className="size-3.5" />
      </button>
    </div>
  );
}

function AssistantTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "message" }> }) {
  const ctx = use(TimelineRowCtx);
  const messageText =
    visibleAssistantMessageText(row.message.text, ctx.proposedPlanMarkdowns) ||
    (row.message.streaming ? "" : "(empty response)");
  const stopSignoff = row.message.streaming
    ? { hasStop: false, text: messageText }
    : extractAgentStopSignoff(messageText);
  const referencedLinks = useMemo(
    () => (row.message.streaming ? [] : extractAssistantReferencedLinks(stopSignoff.text)),
    [row.message.streaming, stopSignoff.text],
  );

  return (
    <>
      <div className="relative min-w-0 px-1 py-0.5">
        {row.message.replyTo ? <MessageReplyQuote excerpt={row.message.replyTo.excerpt} /> : null}
        {stopSignoff.text.length > 0 || row.message.streaming ? (
          <ChatMarkdown
            text={stopSignoff.text}
            cwd={ctx.markdownCwd}
            threadRef={ctx.threadRef ?? undefined}
            isStreaming={Boolean(row.message.streaming)}
            assetRevision={row.message.id}
            sourceMessageId={row.message.id}
            skills={ctx.skills}
            lowContextWarningAction={
              row.message.streaming
                ? undefined
                : {
                    onCompactAndContinue: ctx.onCompactAndContinue,
                    busy: ctx.isCompactAndContinueBusy,
                  }
            }
          />
        ) : null}
        {stopSignoff.hasStop ? (
          <div
            className="mt-2 inline-flex items-center gap-1.5 rounded-full border border-red-500/35 bg-red-500/10 px-2.5 py-1 font-medium text-red-600 text-xs dark:text-red-400"
            data-agent-stop-badge="true"
            role="status"
          >
            <CircleStopIcon aria-hidden="true" className="size-3.5" />
            <span>Agent stop</span>
          </div>
        ) : null}
        {referencedLinks.length > 0 ? (
          <MessageLinkPreviews links={referencedLinks} threadRef={ctx.threadRef} />
        ) : null}
        <AssistantChangedFilesSection
          references={
            row.showAssistantMeta && row.message.turnId
              ? ctx.turnFileReferences.get(row.message.turnId)
              : undefined
          }
          turnSummary={row.assistantTurnDiffSummary}
          routeThreadKey={ctx.routeThreadKey}
          resolvedTheme={ctx.resolvedTheme}
          onOpenTurnDiff={ctx.onOpenTurnDiff}
        />
        {ctx.resumableAssistantMessageId === row.message.id ? (
          <div className="mt-2 flex items-center">
            <Button
              type="button"
              variant="outline"
              size="sm"
              aria-label={
                ctx.isResumeIncompleteTurnBusy
                  ? "Resuming incomplete response"
                  : ctx.isResumeIncompleteTurnDisabled
                    ? "Resume unavailable while the remote machine is disconnected"
                    : "Resume incomplete response"
              }
              aria-busy={ctx.isResumeIncompleteTurnBusy}
              disabled={ctx.isResumeIncompleteTurnBusy || ctx.isResumeIncompleteTurnDisabled}
              onClick={ctx.onResumeIncompleteTurn}
              title={
                ctx.isResumeIncompleteTurnDisabled
                  ? "Reconnect the remote machine to resume this response."
                  : undefined
              }
              className="h-8 gap-1.5 rounded-lg bg-card/80 text-foreground  disabled:text-muted-foreground disabled:opacity-55"
            >
              {ctx.isResumeIncompleteTurnBusy ? (
                <LoaderCircleIcon aria-hidden="true" className="size-3.5 animate-spin" />
              ) : (
                <MessageCircleIcon aria-hidden="true" className="size-3.5" />
              )}
              {ctx.isResumeIncompleteTurnBusy ? "Resuming…" : "Resume"}
            </Button>
          </div>
        ) : null}
        {row.showAssistantMeta ? (
          <div className="mt-1.5 flex items-center gap-2 max-md:gap-5 pointer-coarse:gap-5 text-xs tabular-nums">
            <AssistantCopyButton row={row} />
            {!row.message.streaming && (
              <Tooltip>
                <TooltipTrigger
                  render={<p className="text-muted-foreground text-xs tabular-nums" />}
                >
                  {formatShortTimestamp(row.message.updatedAt, ctx.timestampFormat)}
                </TooltipTrigger>
                <TooltipPopup>
                  {formatChatTimestampTooltip(row.message.updatedAt, ctx.timestampFormat)}
                </TooltipPopup>
              </Tooltip>
            )}
          </div>
        ) : null}
      </div>
    </>
  );
}

function AssistantCopyButton({ row }: { row: Extract<TimelineRow, { kind: "message" }> }) {
  const ctx = use(TimelineRowCtx);
  const assistantCopyState = resolveAssistantMessageCopyState({
    text: row.message.text ?? null,
    showCopyButton: row.showAssistantCopyButton,
    streaming: row.assistantCopyStreaming,
    shownPlanMarkdowns: ctx.proposedPlanMarkdowns,
  });

  if (!assistantCopyState.visible) {
    return null;
  }

  return (
    <>
      <ReplyToMessageButton text={assistantCopyState.text ?? ""} />
      <MessageCopyButton text={assistantCopyState.text ?? ""} variant="ghost" />
      <DeleteMessageButton messageId={row.message.id} />
    </>
  );
}

function ProposedPlanTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "proposed-plan" }>;
}) {
  const ctx = use(TimelineRowCtx);
  const { isWorking } = use(TimelineRowActivityCtx);
  const planId = row.proposedPlan.id;
  const implement = ctx.onImplementProposedPlan;
  const onImplement = useMemo(
    () =>
      implement === null
        ? undefined
        : (target: ProposedPlanImplementTarget) => implement(planId, target),
    [implement, planId],
  );

  return (
    <div className="min-w-0 px-1 py-0.5">
      <ProposedPlanCard
        planId={planId}
        planMarkdown={row.proposedPlan.planMarkdown}
        environmentId={ctx.activeThreadEnvironmentId}
        threadRef={ctx.threadRef ?? undefined}
        cwd={ctx.markdownCwd}
        workspaceRoot={ctx.workspaceRoot}
        status={ctx.proposedPlanStatuses.get(planId) ?? null}
        onImplement={onImplement}
        implementDisabled={isWorking}
      />
    </div>
  );
}

function WorkingTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "working" }> }) {
  const { workingStatusLabel } = use(TimelineRowActivityCtx);
  // The local clock keeps running from the last observed start time. Connection
  // state belongs to the Wi-Fi chip; fresh host data settles this row on reconnect.
  return (
    <div className="py-0.5 pl-1">
      <div className="flex items-center gap-2 pt-1 text-[12px] text-muted-foreground tabular-nums">
        <span className="inline-flex size-5 shrink-0 items-center justify-center rounded-md bg-[var(--gold-tint)] text-gold-600 dark:text-gold-400">
          <AudioLinesIcon className="working-pillars size-3.5" aria-hidden />
        </span>
        <span>
          {workingStatusLabel ? (
            <>{workingStatusLabel}…</>
          ) : row.createdAt ? (
            <>
              Working for <WorkingTimer createdAt={row.createdAt} />
            </>
          ) : (
            "Working..."
          )}
        </span>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Self-ticking labels — update their own text nodes so elapsed-time display
// does not create a React commit every second while a response is streaming.
// ---------------------------------------------------------------------------

/** Live "Working for Xs" label. */
function WorkingTimer({ createdAt }: { createdAt: string }) {
  const textRef = useRef<HTMLSpanElement>(null);
  const initialText = formatWorkingTimerNow(createdAt);

  useEffect(() => {
    const updateText = () => {
      if (textRef.current) {
        textRef.current.textContent = formatWorkingTimerNow(createdAt);
      }
    };
    updateText();
    const id = setInterval(updateText, 1000);
    return () => clearInterval(id);
  }, [createdAt]);

  return (
    <span ref={textRef} className="tabular-nums">
      {initialText}
    </span>
  );
}

// ---------------------------------------------------------------------------
// Extracted row sections — own their state / store subscriptions so changes
// re-render only the affected row, not the entire list.
// ---------------------------------------------------------------------------

/**
 * Renders one or more already-derived work log rows. Overflow expansion is
 * modeled as LegendList data. The rows say what they are, so the group has no
 * visible heading; its name is for screen readers only.
 */
const WorkGroupSection = memo(function WorkGroupSection({
  groupedEntries,
}: {
  groupedEntries: Extract<MessagesTimelineRow, { kind: "work" }>["groupedEntries"];
}) {
  const ctx = use(TimelineRowCtx);
  const { workspaceRoot } = ctx;
  const nonEmptyEntries = useMemo(
    () => groupedEntries.filter((entry) => !workEntryIndicatesToolNeutralStatus(entry)),
    [groupedEntries],
  );
  const onlyToolEntries = nonEmptyEntries.every((entry) => workLogEntryIsToolLike(entry));
  const groupLabel = !onlyToolEntries
    ? "Work log"
    : nonEmptyEntries.length === 1
      ? "1 tool call"
      : `${nonEmptyEntries.length} tool calls`;
  const showsResumableRuntimeError = nonEmptyEntries.some(
    (entry) => entry.id === ctx.resumableRuntimeErrorActivityId,
  );

  if (nonEmptyEntries.length === 0) return null;

  return (
    <section className="-mx-1 space-y-0.5 px-1 py-0.5" aria-label={groupLabel}>
      <div className="space-y-1.5">
        {nonEmptyEntries.map((workEntry) => (
          <SimpleWorkEntryRow
            key={workEntry.id}
            workEntry={workEntry}
            workspaceRoot={workspaceRoot}
          />
        ))}
      </div>
      {showsResumableRuntimeError ? (
        <div className="pt-1">
          <Button
            type="button"
            variant="outline"
            size="xs"
            aria-label={
              ctx.isResumeIncompleteTurnBusy
                ? "Resuming after runtime error"
                : ctx.isResumeIncompleteTurnDisabled
                  ? "Resume unavailable while the remote machine is disconnected"
                  : "Resume after runtime error"
            }
            aria-busy={ctx.isResumeIncompleteTurnBusy}
            disabled={ctx.isResumeIncompleteTurnBusy || ctx.isResumeIncompleteTurnDisabled}
            onClick={ctx.onResumeIncompleteTurn}
            title={
              ctx.isResumeIncompleteTurnDisabled
                ? "Reconnect the remote machine to resume this task."
                : undefined
            }
            className="h-7 gap-1.5 rounded-lg bg-card/80 text-foreground  disabled:text-muted-foreground disabled:opacity-55"
            data-runtime-error-resume="true"
          >
            {ctx.isResumeIncompleteTurnBusy ? (
              <LoaderCircleIcon aria-hidden="true" className="size-3.5 animate-spin" />
            ) : (
              <FastForwardIcon aria-hidden="true" className="size-3.5" />
            )}
            {ctx.isResumeIncompleteTurnBusy ? "Resuming…" : "Resume"}
          </Button>
        </div>
      ) : null}
    </section>
  );
});

function WorkGroupToggleTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "work-toggle" }>;
}) {
  const ctx = use(TimelineRowCtx);
  const labelNoun = row.onlyToolEntries
    ? row.hiddenCount === 1
      ? "tool call"
      : "tool calls"
    : row.hiddenCount === 1
      ? "log entry"
      : "log entries";

  return (
    <div className="min-w-0 py-0.5">
      {/* Images the earlier calls viewed sit above them, before the newest calls. */}
      {!row.expanded && row.images.length > 0 ? (
        <CollapsedWorkLogImages
          images={row.images}
          environmentId={ctx.activeThreadEnvironmentId}
          threadId={ctx.threadRef?.threadId ?? null}
          onImageOpen={ctx.onOpenTimelineImage}
          onImageUnavailable={ctx.onMarkImageUnavailable}
        />
      ) : null}
      {/* Plain inline text, like a link: the row is a quiet way back into the log. */}
      <button
        type="button"
        className="inline-flex min-h-6 cursor-pointer items-center rounded-sm py-0.5 text-left text-[12px] leading-5 text-muted-foreground transition-colors duration-150 hover:text-foreground pointer-coarse:min-h-11 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70"
        aria-expanded={row.expanded}
        onClick={() => ctx.onToggleWorkGroup(row.groupId)}
      >
        {row.expanded
          ? `Show fewer ${row.onlyToolEntries ? "tool calls" : "log entries"}`
          : `+${row.hiddenCount} previous ${labelNoun}`}
      </button>
    </div>
  );
}

/** Subscribes directly to the UI state store for expand/collapse state,
 *  so toggling re-renders only this component — not the entire list. */
const AssistantChangedFilesSection = memo(function AssistantChangedFilesSection({
  references,
  turnSummary,
  routeThreadKey,
  resolvedTheme,
  onOpenTurnDiff,
}: {
  references?: ReadonlyArray<TurnFileReference> | undefined;
  turnSummary: TurnDiffSummary | undefined;
  routeThreadKey: string;
  resolvedTheme: "light" | "dark";
  onOpenTurnDiff: (turnId: TurnId, filePath?: string) => void;
}) {
  const ctx = use(TimelineRowCtx);
  const referenceSection = references?.length ? (
    <ResultFileReferences
      references={references}
      threadRef={ctx.threadRef}
      cwd={ctx.markdownCwd}
      standalone
      onImageOpen={ctx.onOpenTimelineImage}
    />
  ) : null;
  if (!turnSummary || turnSummary.files.length === 0) return referenceSection;
  return (
    <>
      <AssistantChangedFilesSectionInner
        turnSummary={turnSummary}
        routeThreadKey={routeThreadKey}
        resolvedTheme={resolvedTheme}
        onOpenTurnDiff={onOpenTurnDiff}
      />
      {referenceSection}
    </>
  );
});

/** Inner component that only mounts when there are actual changed files,
 *  so the store subscription is unconditional (no hooks after early return). */
function AssistantChangedFilesSectionInner({
  turnSummary,
  routeThreadKey,
  resolvedTheme,
  onOpenTurnDiff,
}: {
  turnSummary: TurnDiffSummary;
  routeThreadKey: string;
  resolvedTheme: "light" | "dark";
  onOpenTurnDiff: (turnId: TurnId, filePath?: string) => void;
}) {
  const activity = use(TimelineRowActivityCtx);
  const isLatestTurn = activity.latestTurnId === turnSummary.turnId;
  const persistedExpanded = useUiStateStore(
    (store) => store.threadChangedFilesExpandedById[routeThreadKey]?.[turnSummary.turnId],
  );
  const setExpanded = useUiStateStore((store) => store.setThreadChangedFilesExpanded);
  const [allDirectoriesExpanded, setAllDirectoriesExpanded] = useState(() =>
    shouldExpandChangedFileDirectories(turnSummary.files, isLatestTurn),
  );

  return (
    <ChangedFilesCard
      turnId={turnSummary.turnId}
      files={turnSummary.files}
      expanded={persistedExpanded ?? false}
      allDirectoriesExpanded={allDirectoriesExpanded}
      resolvedTheme={resolvedTheme}
      onExpandedChange={(nextExpanded) =>
        setExpanded(routeThreadKey, turnSummary.turnId, nextExpanded)
      }
      onToggleAllDirectories={() => setAllDirectoriesExpanded((current) => !current)}
      onOpenTurnDiff={onOpenTurnDiff}
    />
  );
}

// ---------------------------------------------------------------------------
// Leaf components
// ---------------------------------------------------------------------------

const UserMessageTerminalContextInlineLabel = memo(
  function UserMessageTerminalContextInlineLabel(props: { context: ParsedTerminalContextEntry }) {
    const tooltipText =
      props.context.body.length > 0
        ? `${props.context.header}\n${props.context.body}`
        : props.context.header;

    return <TerminalContextInlineChip label={props.context.header} tooltipText={tooltipText} />;
  },
);

const UserMessageElementContextChip = memo(function UserMessageElementContextChip(props: {
  context: ParsedElementContextEntry;
}) {
  const ctx = use(TimelineRowCtx);
  const panelThreadRef = useRightPanelOwnerRef(ctx.threadRef);
  const resolvedSource =
    props.context.source && panelThreadRef && ctx.markdownCwd
      ? resolveWorkspaceRelativeFilePath(props.context.source.filePath, ctx.markdownCwd)
      : null;
  const openLine = props.context.source?.lineNumber ?? resolvedSource?.line ?? undefined;
  const tooltipText = props.context.body
    ? `${props.context.header}\n${props.context.body}`
    : props.context.header;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          resolvedSource && panelThreadRef ? (
            <button
              type="button"
              data-open-element-source={resolvedSource.relativePath}
              className="inline-flex max-w-full cursor-pointer items-center gap-1 rounded-md border border-border bg-background/70 px-1.5 py-0.5 text-xs text-foreground/85 transition-colors hover:border-foreground/30 hover:bg-background hover:text-foreground"
              onClick={() => {
                useRightPanelStore
                  .getState()
                  .openFile(panelThreadRef, resolvedSource.relativePath, openLine);
              }}
            >
              <MousePointerClickIcon className="size-3 shrink-0" />
              <span className="truncate underline-offset-2 hover:underline">
                {props.context.header}
              </span>
            </button>
          ) : (
            <span className="inline-flex max-w-full items-center gap-1 rounded-md border border-border bg-background/70 px-1.5 py-0.5 text-xs text-foreground/85">
              <MousePointerClickIcon className="size-3 shrink-0" />
              <span className="truncate">{props.context.header}</span>
            </span>
          )
        }
      />
      <TooltipPopup side="top" className="max-w-96 whitespace-pre-wrap leading-tight">
        {tooltipText}
      </TooltipPopup>
    </Tooltip>
  );
});

/** Waits before each automatic reload of a message image that failed or stalled. */
export const USER_MESSAGE_IMAGE_RETRY_DELAYS_MS = [1_000, 4_000] as const;
/**
 * How long a tile waits before treating a load as stalled. A remote image can
 * stay open without ever delivering `load` or `error`, so the tile cannot rely
 * on either event alone. The link wait outlasts `assets.createUrl`'s own 20 s
 * timeout, and the image waits outlast the desktop proxy's 30 s deadline, so a
 * host that answers slowly still gets to finish.
 */
export const USER_MESSAGE_IMAGE_STALL_MS = {
  link: 25_000,
  thumbnail: 35_000,
  full: 60_000,
} as const;

export function UserMessageImageGrid(props: {
  readonly images: ReadonlyArray<NonNullable<TimelineMessage["attachments"]>[number]>;
  /** The host that stores the attachments; lets a stalled tile ask it for a fresh link. */
  readonly environmentId?: EnvironmentId;
  readonly className?: string;
  readonly unavailableImageIds?: ReadonlySet<string>;
  readonly onOpenImage: (imageId: string, preview: ExpandedImagePreview) => void;
}) {
  const registry = use(RegistryContext);
  const { environmentId } = props;
  // Only an image the host no longer has (`previewUnavailable`) leaves the
  // message. A failed or stalled load is transient: the tile retries, then
  // offers a Retry button, rather than silently dropping the picture.
  const visibleImages = props.images.filter(
    (image) =>
      !(image.type === "image" && image.previewUnavailable) &&
      !props.unavailableImageIds?.has(messageImageId(image.id)),
  );
  if (visibleImages.length === 0) return null;
  return (
    <div className={cn("grid max-w-[420px] grid-cols-2 gap-2", props.className)}>
      {visibleImages.map((image) => {
        const galleryId = messageImageId(image.id);
        const refreshLink =
          environmentId === undefined
            ? undefined
            : () =>
                registry.refresh(
                  assetEnvironment.createUrl({
                    environmentId,
                    input: { resource: { _tag: "attachment", attachmentId: image.id } },
                  }),
                );
        return (
          <div
            key={image.id}
            className="relative aspect-video overflow-hidden rounded-lg border border-border bg-background/70"
          >
            <UserMessageImage
              name={image.name}
              previewUrl={image.previewUrl}
              onClick={() => {
                const preview = buildExpandedImagePreview(visibleImages, image.id);
                if (preview) props.onOpenImage(galleryId, preview);
              }}
              onRefreshLink={refreshLink}
            />
          </div>
        );
      })}
    </div>
  );
}

function UserMessageImage(props: {
  readonly name: string;
  /** Undefined until the host has issued a link. */
  readonly previewUrl: string | undefined;
  readonly onClick: () => void;
  readonly onRefreshLink: (() => void) | undefined;
}) {
  const { previewUrl } = props;
  // The grid hands over a new closure every render, and a streaming turn
  // re-renders it often. Read it through a ref so the retry timers below are
  // not restarted (and starved) by every unrelated update.
  const onRefreshLinkRef = useRef(props.onRefreshLink);
  useLayoutEffect(() => {
    onRefreshLinkRef.current = props.onRefreshLink;
  }, [props.onRefreshLink]);
  const [attempt, setAttempt] = useState(0);
  const [showFullImage, setShowFullImage] = useState(false);
  const [loadedSrc, setLoadedSrc] = useState<string | null>(null);
  const [failedKey, setFailedKey] = useState<string | null>(null);

  const thumbnail = previewUrl ? displayAssetThumbnailUrl(previewUrl, "bubble") : undefined;
  const loadingThumbnail = thumbnail !== undefined && thumbnail !== previewUrl && !showFullImage;
  const baseSrc = loadingThumbnail ? thumbnail : previewUrl;
  const src = baseSrc === undefined ? null : withLoadAttempt(baseSrc, attempt);
  // Names this load, including the wait for a link, so a failure belongs to
  // exactly one attempt and a new link or attempt starts clean.
  const loadKey = src ?? `awaiting-link:${attempt}`;
  const loaded = src !== null && loadedSrc === src;
  const failed = failedKey === loadKey;
  const retriesExhausted = attempt >= USER_MESSAGE_IMAGE_RETRY_DELAYS_MS.length;

  const handleError = useCallback(() => {
    // A thumbnail the host could not make falls back to the whole image at once.
    if (loadingThumbnail) setShowFullImage(true);
    else setFailedKey(loadKey);
  }, [loadKey, loadingThumbnail]);

  useEffect(() => {
    if (loaded || failed) return;
    // A stall is a stuck request, not a bad thumbnail: try the same small copy
    // again with a fresh link rather than a larger download over a slow link.
    const timer = globalThis.setTimeout(
      () => setFailedKey(loadKey),
      src === null
        ? USER_MESSAGE_IMAGE_STALL_MS.link
        : loadingThumbnail
          ? USER_MESSAGE_IMAGE_STALL_MS.thumbnail
          : USER_MESSAGE_IMAGE_STALL_MS.full,
    );
    return () => globalThis.clearTimeout(timer);
  }, [failed, loadKey, loaded, loadingThumbnail, src]);

  const startNextAttempt = useCallback(() => {
    // A freshly signed link recovers an expired one; the attempt counter makes
    // the browser issue a new request instead of rejoining a stalled one.
    onRefreshLinkRef.current?.();
    setShowFullImage(false);
    setFailedKey(null);
    setAttempt((previous) => previous + 1);
  }, []);

  useEffect(() => {
    if (!failed || retriesExhausted) return;
    const delay = USER_MESSAGE_IMAGE_RETRY_DELAYS_MS[attempt];
    if (delay === undefined) return;
    const timer = globalThis.setTimeout(startNextAttempt, delay);
    return () => globalThis.clearTimeout(timer);
  }, [attempt, failed, retriesExhausted, startNextAttempt]);

  if (failed && retriesExhausted) {
    return (
      <button
        type="button"
        className="flex size-full items-center justify-center gap-1.5 px-2 text-xs text-muted-foreground hover:text-foreground"
        aria-label={`Retry loading ${props.name}`}
        onClick={startNextAttempt}
      >
        <ImageOffIcon className="size-4" aria-hidden />
        Retry image
      </button>
    );
  }

  return (
    <button
      type="button"
      className="block size-full cursor-zoom-in"
      aria-label={`Preview ${props.name}`}
      aria-busy={!loaded}
      disabled={!loaded}
      onClick={props.onClick}
    >
      {loaded ? null : <ImageThumbnailLoading />}
      {/* The timeline already mounts only nearby rows. Nested lazy loading can
          defer drawing the tile again when a virtualized row is moved. */}
      {src !== null ? (
        <img
          key={src}
          src={src}
          alt={props.name}
          draggable={loaded}
          data-composer-image-source={previewUrl}
          className={cn("relative block size-full object-contain", !loaded && "opacity-0")}
          onLoad={(event) => {
            rememberDrawnImage(event);
            setLoadedSrc(src);
          }}
          onError={handleError}
        />
      ) : (
        <span className="sr-only">Loading {props.name}</span>
      )}
    </button>
  );
}

function UserMessagePreviewAnnotationCard(props: {
  annotation: ParsedPreviewAnnotation;
  image: NonNullable<TimelineMessage["attachments"]>[number] | null;
}) {
  const ctx = use(TimelineRowCtx);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const panelThreadRef = useRightPanelOwnerRef(ctx.threadRef);
  const clickableSources = (() => {
    if (panelThreadRef === null || !ctx.markdownCwd) return [];
    const seen = new Set<string>();
    const items: Array<{
      label: string;
      relativePath: string;
      line: number | undefined;
      key: string;
    }> = [];
    for (const source of props.annotation.sources) {
      const resolved = resolveWorkspaceRelativeFilePath(source.filePath, ctx.markdownCwd);
      if (!resolved) continue;
      const line = source.lineNumber ?? resolved.line ?? undefined;
      const key = `${resolved.relativePath}:${line ?? ""}:${source.label}`;
      if (seen.has(key)) continue;
      seen.add(key);
      items.push({ label: source.label, relativePath: resolved.relativePath, line, key });
    }
    return items;
  })();
  const cropPreviewUrl = props.image?.previewUrl ?? null;
  const cropImageId = props.image ? messageImageId(props.image.id) : null;
  const showCropImage =
    cropPreviewUrl !== null &&
    props.image !== null &&
    !(props.image.type === "image" && props.image.previewUnavailable) &&
    (cropImageId === null || !ctx.unavailableImageIds.has(cropImageId)) &&
    failedSrc !== cropPreviewUrl;
  return (
    <div className="mb-2 flex max-w-full items-center overflow-hidden rounded-lg border border-border bg-background/70">
      {showCropImage && props.image ? (
        <button
          type="button"
          className="size-14 shrink-0 cursor-zoom-in overflow-hidden border-r border-border bg-muted"
          aria-label={`Preview ${props.image.name}`}
          onClick={() => {
            if (!props.image) return;
            const preview = buildExpandedImagePreview([props.image], props.image.id);
            if (preview) ctx.onOpenTimelineImage(messageImageId(props.image.id), preview);
          }}
        >
          <img
            src={displayAssetThumbnailUrl(cropPreviewUrl, "bubble")}
            onLoad={rememberDrawnImage}
            onError={() => {
              setFailedSrc(cropPreviewUrl);
              if (cropImageId) ctx.onMarkImageUnavailable(cropImageId);
            }}
            alt="Annotated preview crop"
            className="size-full object-cover"
            loading="lazy"
            decoding="async"
          />
        </button>
      ) : null}
      <div className="min-w-0 px-2.5 py-2">
        {props.annotation.comment ? (
          <div className="max-w-80 truncate text-xs font-medium text-foreground/90">
            {props.annotation.comment}
          </div>
        ) : null}
        <div
          className={cn(
            "flex items-center gap-2 text-[10px] text-muted-foreground",
            props.annotation.comment && "mt-1",
          )}
        >
          {props.annotation.targetSummary ? (
            <span className="truncate">{props.annotation.targetSummary}</span>
          ) : null}
          {props.annotation.styleChanges.length > 0 ? (
            <span className="inline-flex shrink-0 items-center gap-1">
              <PaintbrushIcon className="size-3" />
              {props.annotation.styleChanges.length}
            </span>
          ) : null}
        </div>
        {clickableSources.length > 0 && panelThreadRef ? (
          <div className="mt-1 flex flex-wrap items-center gap-1">
            {clickableSources.slice(0, 3).map((source) => (
              <button
                key={source.key}
                type="button"
                data-open-element-source={source.relativePath}
                title={`Open ${source.relativePath}${source.line ? `:${source.line}` : ""}`}
                className="max-w-52 cursor-pointer truncate rounded border border-border/80 bg-muted/50 px-1.5 py-0.5 font-mono text-[10px] text-foreground/80 underline-offset-2 transition-colors hover:bg-muted hover:text-foreground hover:underline"
                onClick={() => {
                  useRightPanelStore
                    .getState()
                    .openFile(panelThreadRef, source.relativePath, source.line);
                }}
              >
                {source.label}
              </button>
            ))}
            {clickableSources.length > 3 ? (
              <span className="text-[10px] text-muted-foreground">
                +{clickableSources.length - 3}
              </span>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

const MAX_COLLAPSED_USER_MESSAGE_LINES = 8;
const MAX_COLLAPSED_USER_MESSAGE_LENGTH = 600;
const COLLAPSED_USER_MESSAGE_FADE_HEIGHT_REM = 1.75;
const COLLAPSED_USER_MESSAGE_FADE_MASK = `linear-gradient(to bottom, black calc(100% - ${COLLAPSED_USER_MESSAGE_FADE_HEIGHT_REM}rem), transparent)`;

function shouldCollapseUserMessage(text: string): boolean {
  if (text.trim().length === 0) {
    return false;
  }

  return (
    text.length > MAX_COLLAPSED_USER_MESSAGE_LENGTH ||
    text.split("\n").length > MAX_COLLAPSED_USER_MESSAGE_LINES
  );
}

function AnsweredQuestionQuote({ question }: { readonly question: string }) {
  const [expanded, setExpanded] = useState(false);
  const excerpt = userInputQuestionExcerpt(question);
  return (
    <blockquote className="border-s-2 border-foreground/20 ps-2 text-xs leading-snug text-muted-foreground break-words">
      {excerpt !== null ? (
        <button
          type="button"
          className="block w-full whitespace-pre-wrap text-start hover:text-foreground"
          aria-expanded={expanded}
          onClick={() => setExpanded((open) => !open)}
        >
          {expanded ? question : excerpt}
        </button>
      ) : (
        <span className="whitespace-pre-wrap">{question}</span>
      )}
    </blockquote>
  );
}

const CollapsibleUserMessageBody = memo(function CollapsibleUserMessageBody(props: {
  text: string;
  terminalContexts: ParsedTerminalContextEntry[];
  skills: ReadonlyArray<Pick<ServerProviderSkill, "name" | "displayName">>;
  markdownCwd: string | undefined;
  footer?: ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const hasVisibleBody = props.text.trim().length > 0 || props.terminalContexts.length > 0;
  const canCollapse = hasVisibleBody && shouldCollapseUserMessage(props.text);
  const isCollapsed = canCollapse && !expanded;

  return (
    <div>
      {hasVisibleBody ? (
        <div
          className={cn("relative", isCollapsed && "max-h-44 overflow-hidden")}
          data-user-message-body="true"
          data-user-message-collapsed={isCollapsed ? "true" : "false"}
          data-user-message-collapsible={canCollapse ? "true" : "false"}
          data-user-message-fade={isCollapsed ? "true" : "false"}
          style={
            isCollapsed
              ? {
                  WebkitMaskImage: COLLAPSED_USER_MESSAGE_FADE_MASK,
                  maskImage: COLLAPSED_USER_MESSAGE_FADE_MASK,
                }
              : undefined
          }
        >
          <UserMessageBody
            text={props.text}
            terminalContexts={props.terminalContexts}
            skills={props.skills}
            markdownCwd={props.markdownCwd}
          />
        </div>
      ) : null}
      {canCollapse || props.footer ? (
        <div
          className={cn(
            "mt-1.5 flex items-center gap-2",
            canCollapse && props.footer
              ? "justify-between"
              : canCollapse
                ? "justify-start"
                : "justify-end",
          )}
          data-user-message-footer="true"
        >
          {canCollapse ? (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              aria-expanded={expanded}
              data-scroll-anchor-ignore
              onClick={() => setExpanded((value) => !value)}
              className="-ml-1 h-6 rounded-md px-1.5 text-xs text-muted-foreground hover:bg-muted/55 hover:text-foreground"
            >
              {expanded ? "Show less" : "Show full message"}
            </Button>
          ) : null}
          {props.footer ? (
            <div className="ml-auto flex items-center gap-2">{props.footer}</div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
});

const UserMessageBody = memo(function UserMessageBody(props: {
  text: string;
  terminalContexts: ParsedTerminalContextEntry[];
  skills: ReadonlyArray<Pick<ServerProviderSkill, "name" | "displayName">>;
  markdownCwd: string | undefined;
}) {
  const ctx = use(TimelineRowCtx);
  const renderInlineMarkdownSegment = (text: string, key: string) => {
    const leadingWhitespace = /^\s+/.exec(text)?.[0] ?? "";
    const textWithoutLeadingWhitespace = text.slice(leadingWhitespace.length);
    const trailingWhitespace = /\s+$/.exec(textWithoutLeadingWhitespace)?.[0] ?? "";
    const content = textWithoutLeadingWhitespace.slice(
      0,
      textWithoutLeadingWhitespace.length - trailingWhitespace.length,
    );

    return (
      <Fragment key={key}>
        {leadingWhitespace ? <span aria-hidden="true">{leadingWhitespace}</span> : null}
        {content ? (
          <ChatMarkdown
            text={content}
            cwd={props.markdownCwd}
            threadRef={ctx.threadRef ?? undefined}
            skills={props.skills}
            className="text-foreground"
            lineBreaks
          />
        ) : null}
        {trailingWhitespace ? <span aria-hidden="true">{trailingWhitespace}</span> : null}
      </Fragment>
    );
  };

  const reviewCommentSegments = parseReviewCommentMessageSegments(props.text);
  if (reviewCommentSegments.some((segment) => segment.kind === "review-comment")) {
    return (
      <div className="space-y-3 text-sm leading-relaxed text-foreground">
        {reviewCommentSegments.map((segment) =>
          segment.kind === "text" ? (
            segment.text.trim().length > 0 ? (
              <div key={segment.id} className="wrap-break-word">
                <ChatMarkdown
                  text={segment.text.trim()}
                  cwd={props.markdownCwd}
                  threadRef={ctx.threadRef ?? undefined}
                  skills={props.skills}
                  className="text-foreground"
                  lineBreaks
                />
              </div>
            ) : null
          ) : (
            <UserMessageReviewCommentCard key={segment.comment.id} comment={segment.comment} />
          ),
        )}
      </div>
    );
  }

  if (props.terminalContexts.length > 0) {
    const hasEmbeddedInlineLabels = textContainsInlineTerminalContextLabels(
      props.text,
      props.terminalContexts,
    );
    const inlinePrefix = buildInlineTerminalContextText(props.terminalContexts);
    const inlineNodes: ReactNode[] = [];

    if (hasEmbeddedInlineLabels) {
      let cursor = 0;

      for (const context of props.terminalContexts) {
        const label = formatInlineTerminalContextLabel(context.header);
        const matchIndex = props.text.indexOf(label, cursor);
        if (matchIndex === -1) {
          inlineNodes.length = 0;
          break;
        }
        if (matchIndex > cursor) {
          inlineNodes.push(
            renderInlineMarkdownSegment(
              props.text.slice(cursor, matchIndex),
              `user-terminal-context-inline-before:${context.header}:${cursor}`,
            ),
          );
        }
        inlineNodes.push(
          <UserMessageTerminalContextInlineLabel
            key={`user-terminal-context-inline:${context.header}`}
            context={context}
          />,
        );
        cursor = matchIndex + label.length;
      }

      if (inlineNodes.length > 0) {
        if (cursor < props.text.length) {
          inlineNodes.push(
            renderInlineMarkdownSegment(
              props.text.slice(cursor),
              `user-message-terminal-context-inline-rest:${cursor}`,
            ),
          );
        }

        return (
          <div className="whitespace-pre-wrap wrap-break-word text-sm leading-relaxed text-foreground">
            {inlineNodes}
          </div>
        );
      }
    }

    for (const context of props.terminalContexts) {
      inlineNodes.push(
        <UserMessageTerminalContextInlineLabel
          key={`user-terminal-context-inline:${context.header}`}
          context={context}
        />,
      );
      inlineNodes.push(
        <span key={`user-terminal-context-inline-space:${context.header}`} aria-hidden="true">
          {" "}
        </span>,
      );
    }

    if (props.text.length > 0) {
      inlineNodes.push(
        <ChatMarkdown
          key="user-message-terminal-context-inline-text"
          text={props.text}
          cwd={props.markdownCwd}
          threadRef={ctx.threadRef ?? undefined}
          skills={props.skills}
          className="text-foreground"
          lineBreaks
        />,
      );
    } else if (inlinePrefix.length === 0) {
      return null;
    }

    return (
      <div className="whitespace-pre-wrap wrap-break-word text-sm leading-relaxed text-foreground">
        {inlineNodes}
      </div>
    );
  }

  if (props.text.length === 0) {
    return null;
  }

  return (
    <ChatMarkdown
      text={props.text}
      cwd={props.markdownCwd}
      threadRef={ctx.threadRef ?? undefined}
      skills={props.skills}
      leadingSlashCommand={findLeadingProviderSlashCommand(props.text, ctx.slashCommands)}
      className="text-foreground"
      lineBreaks
    />
  );
});

/**
 * The diff renderer is about 130 KB of script that only review-comment cards
 * use, so it loads with the first such card instead of with every chat.
 */
const FileDiff = lazy(() =>
  import("@pierre/diffs/react").then((module) => ({ default: module.FileDiff })),
);

function UserMessageReviewCommentCard({ comment }: { comment: ReviewCommentContext }) {
  const ctx = use(TimelineRowCtx);
  const fenceLanguage = comment.fenceLanguage ?? "diff";
  const renderablePatch = getRenderablePatch(
    buildReviewCommentRenderablePatch(comment),
    `review-comment:${comment.id}`,
  );

  return (
    <div className="space-y-2 rounded-lg border border-border bg-background/70 p-3">
      <div className="space-y-1">
        <div className="text-xs font-medium text-foreground">
          {formatWorkspaceRelativePath(comment.filePath, ctx.workspaceRoot)}
        </div>
        <div className="text-[11px] text-muted-foreground">
          {comment.sectionTitle} · {comment.rangeLabel}
        </div>
      </div>
      {comment.text.length > 0 && (
        <div className="whitespace-pre-wrap wrap-break-word text-sm">
          <SkillInlineText text={comment.text} skills={ctx.skills} />
        </div>
      )}
      {fenceLanguage !== "diff" && comment.diff.trim().length > 0 && (
        <ChatMarkdown
          text={formatReviewCommentFence(fenceLanguage, comment.diff)}
          cwd={ctx.markdownCwd}
          threadRef={ctx.threadRef ?? undefined}
          skills={ctx.skills}
          className="text-foreground"
        />
      )}
      {renderablePatch?.kind === "files" &&
        renderablePatch.files.map((fileDiff) => (
          <Suspense
            key={resolveFileDiffPath(fileDiff)}
            fallback={
              <div data-testid="file-diff-loading" className="h-16 rounded-md bg-muted/40" />
            }
          >
            <FileDiff
              key={resolveFileDiffPath(fileDiff)}
              fileDiff={fileDiff}
              options={{
                collapsed: false,
                diffStyle: "unified",
                theme: ctx.diffThemeName,
                onPostRender: syncDiffTokenContrast,
              }}
            />
          </Suspense>
        ))}
      {renderablePatch?.kind === "raw" && (
        <pre className="overflow-x-auto rounded-md bg-muted/40 p-2 text-xs">
          {renderablePatch.text}
        </pre>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Structural sharing — reuse old row references when data hasn't changed
// so LegendList (and React) can skip re-rendering unchanged items.
// ---------------------------------------------------------------------------

/** The previous value for as long as `next` has the same contents. */
function useSameContents<T>(next: T, same: (previous: T, next: T) => boolean): T {
  const [retained, setRetained] = useState(next);
  if (retained !== next && !same(retained, next)) {
    setRetained(next);
    return next;
  }
  return retained;
}

/** Returns a structurally-shared copy of `rows`: for each row whose content
 *  hasn't changed since last call, the previous object reference is reused. */
function useStableRows(rows: MessagesTimelineRow[]): MessagesTimelineRow[] {
  const prevState = useRef<StableMessagesTimelineRowsState>({
    byId: new Map<string, MessagesTimelineRow>(),
    result: [],
  });

  return useMemo(() => {
    const nextState = computeStableMessagesTimelineRows(rows, prevState.current);
    prevState.current = nextState;
    // Box edges ride on the row objects (identity-stable per source row) so a
    // neighbour change re-renders exactly the rows whose edge moved.
    return applyWorkCardEdges(nextState.result);
  }, [rows]);
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

function formatWorkingTimer(startIso: string, endIso: string): string | null {
  const startedAtMs = Date.parse(startIso);
  const endedAtMs = Date.parse(endIso);
  if (!Number.isFinite(startedAtMs) || !Number.isFinite(endedAtMs)) {
    return null;
  }

  const elapsedSeconds = Math.max(0, Math.floor((endedAtMs - startedAtMs) / 1000));
  if (elapsedSeconds < 60) {
    return `${elapsedSeconds}s`;
  }

  const hours = Math.floor(elapsedSeconds / 3600);
  const minutes = Math.floor((elapsedSeconds % 3600) / 60);
  const seconds = elapsedSeconds % 60;

  if (hours > 0) {
    return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  }

  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

function formatWorkingTimerNow(startIso: string): string {
  return formatWorkingTimer(startIso, new Date().toISOString()) ?? "0s";
}

type WorkEntryIconName =
  | "bot"
  | "check"
  | "circle-alert"
  | "eye"
  | "file-search"
  | "globe"
  | "hammer"
  | "message-circle"
  | "mouse"
  | "minus"
  | "square-pen"
  | "terminal"
  | "wrench"
  | "x"
  | "zap";

function WorkEntryIconSvg({ name, className }: { name: WorkEntryIconName; className: string }) {
  switch (name) {
    case "bot":
      return <BotIcon className={className} aria-hidden />;
    case "check":
      return <CheckIcon className={className} aria-hidden />;
    case "minus":
      return <MinusIcon className={className} aria-hidden />;
    case "circle-alert":
      return <CircleAlertIcon className={className} aria-hidden />;
    case "eye":
      return <EyeIcon className={className} aria-hidden />;
    case "file-search":
      return <FileSearchIcon className={className} aria-hidden />;
    case "globe":
      return <GlobeIcon className={className} aria-hidden />;
    case "hammer":
      return <HammerIcon className={className} aria-hidden />;
    case "message-circle":
      return <MessageCircleIcon className={className} aria-hidden />;
    case "mouse":
      return <MouseIcon className={className} aria-hidden />;
    case "square-pen":
      return <SquarePenIcon className={className} aria-hidden />;
    case "terminal":
      return <TerminalIcon className={className} aria-hidden />;
    case "wrench":
      return <WrenchIcon className={className} aria-hidden />;
    case "x":
      return <XIcon className={className} aria-hidden />;
    case "zap":
      return <ZapIcon className={className} aria-hidden />;
  }
}

function workToneIcon(tone: TimelineWorkEntry["tone"]): {
  iconName: WorkEntryIconName;
  className: string;
} {
  if (tone === "error") {
    return {
      iconName: "circle-alert",
      className: "text-foreground/92",
    };
  }
  if (tone === "thinking") {
    return {
      iconName: "bot",
      className: "text-foreground/92",
    };
  }
  if (tone === "info") {
    return {
      iconName: "check",
      className: "text-muted-foreground",
    };
  }
  return {
    iconName: "zap",
    className: "text-foreground/92",
  };
}

interface WorkEntryFilePreview {
  readonly fileName: string;
  readonly directory: string | null;
  readonly extraFileCount: number;
  readonly fullDisplayPath: string;
}

const FILE_TOOL_HEADING_PATTERN = /^(?:read|view|edit|write|create|delete)\s+file$/i;

function workEntryFilePreview(
  workEntry: Pick<
    TimelineWorkEntry,
    "detail" | "command" | "changedFiles" | "itemType" | "requestKind" | "toolTitle" | "label"
  >,
  workspaceRoot: string | undefined,
): WorkEntryFilePreview | null {
  if (workEntry.command) return null;
  if ((workEntry.changedFiles?.length ?? 0) > 0) {
    const [firstPath] = workEntry.changedFiles ?? [];
    if (!firstPath) return null;
    const displayPath = formatWorkspaceRelativePath(firstPath, workspaceRoot);
    const split = splitDisplayFilePath(displayPath);
    if (!split.fileName) return null;
    return {
      fileName: split.fileName,
      directory: split.directory,
      extraFileCount: Math.max(0, (workEntry.changedFiles?.length ?? 1) - 1),
      fullDisplayPath: displayPath,
    };
  }
  const detail = workEntry.detail?.trim();
  if (!detail || detail.includes("\n")) return null;
  const heading = normalizeCompactToolLabel(workEntry.toolTitle ?? workEntry.label);
  const looksLikeFileTool =
    workEntry.itemType === "file_change" ||
    workEntry.requestKind === "file-change" ||
    workEntry.requestKind === "file-read" ||
    FILE_TOOL_HEADING_PATTERN.test(heading);
  if (!looksLikeFileTool || (!detail.includes("/") && !detail.includes("\\"))) {
    return null;
  }
  const displayPath = formatWorkspaceRelativePath(detail, workspaceRoot);
  const split = splitDisplayFilePath(displayPath);
  if (!split.fileName) return null;
  return {
    fileName: split.fileName,
    directory: split.directory,
    extraFileCount: 0,
    fullDisplayPath: displayPath,
  };
}

function workEntryPreview(
  workEntry: Pick<TimelineWorkEntry, "detail" | "command" | "changedFiles">,
  workspaceRoot: string | undefined,
) {
  if (workEntry.command) return workEntry.command;
  if ((workEntry.changedFiles?.length ?? 0) === 0) return workEntry.detail ?? null;
  const [firstPath] = workEntry.changedFiles ?? [];
  if (!firstPath) return null;
  const displayPath = formatWorkspaceRelativePath(firstPath, workspaceRoot);
  return workEntry.changedFiles!.length === 1
    ? displayPath
    : `${displayPath} +${workEntry.changedFiles!.length - 1} more`;
}

function workEntryRawCommand(
  workEntry: Pick<TimelineWorkEntry, "command" | "rawCommand">,
): string | null {
  const rawCommand = workEntry.rawCommand?.trim();
  if (!rawCommand || !workEntry.command) {
    return null;
  }
  return rawCommand === workEntry.command.trim() ? null : rawCommand;
}

function buildToolCallExpandedBody(
  workEntry: TimelineWorkEntry,
  workspaceRoot: string | undefined,
  loadedFullContent?: string | null,
): string | null {
  const blocks: string[] = [];
  const pushUnique = (value: string | null | undefined) => {
    const trimmed = value?.trim();
    if (trimmed && !blocks.includes(trimmed)) {
      blocks.push(trimmed);
    }
  };
  if (workEntry.tokenOptimizer) {
    const optimized = workEntry.tokenOptimizer;
    pushUnique(
      [
        `${optimized.compressedChars.toLocaleString()} characters rendered across ${optimized.pageCount.toLocaleString()} ${optimized.pageCount === 1 ? "page" : "pages"}`,
        optimized.estimatedTextTokens !== undefined
          ? `Text baseline: ~${optimized.estimatedTextTokens.toLocaleString()} tokens`
          : null,
        optimized.estimatedImageTokens !== undefined
          ? `Image input: ~${optimized.estimatedImageTokens.toLocaleString()} tokens`
          : null,
        optimized.estimatedNativeTokens !== undefined
          ? `Optimizer framing: ~${optimized.estimatedNativeTokens.toLocaleString()} tokens`
          : null,
        optimized.estimatedTokensSaved !== undefined
          ? `Estimated saved: ~${optimized.estimatedTokensSaved.toLocaleString()} tokens`
          : null,
      ]
        .filter((line): line is string => line !== null)
        .join("\n"),
    );
  }
  if (workEntry.itemType === "mcp_tool_call" && workEntry.toolData !== undefined) {
    // When full uncapped MCP output has been loaded on demand, omit the inline
    // capped `result` copy from the MCP metadata header so it isn't duplicated.
    if (
      loadedFullContent &&
      workEntry.toolData !== null &&
      typeof workEntry.toolData === "object" &&
      !Array.isArray(workEntry.toolData) &&
      "result" in workEntry.toolData
    ) {
      const { result: _cappedResult, ...mcpMeta } = workEntry.toolData as Record<string, unknown>;
      if (Object.keys(mcpMeta).length > 0) {
        pushUnique(`MCP call\n${JSON.stringify(mcpMeta, null, 2)}`);
      }
    } else {
      pushUnique(`MCP call\n${JSON.stringify(workEntry.toolData, null, 2)}`);
    }
  } else if (workEntry.sollaTool) {
    const { tool, args } = workEntry.sollaTool;
    pushUnique(args === null ? tool : `${tool}\n${JSON.stringify(args, null, 2)}`);
  }
  const raw = workEntryRawCommand(workEntry);
  if (raw?.trim()) {
    pushUnique(raw);
  } else if (workEntry.command?.trim()) {
    pushUnique(workEntry.command);
  }
  pushUnique(loadedFullContent ?? workEntry.fullOutput ?? workEntry.detail);
  const changedFiles = workEntry.changedFiles ?? [];
  if (changedFiles.length > 0) {
    pushUnique(
      changedFiles
        .map((filePath) => formatWorkspaceRelativePath(filePath, workspaceRoot))
        .join("\n"),
    );
  }
  return blocks.length > 0 ? blocks.join("\n\n") : null;
}

function workEntryIconName(workEntry: TimelineWorkEntry): WorkEntryIconName {
  if (workEntry.toolLifecycleStatus === "stopped") return "minus";
  if (workEntry.sourceActivityKind === "token-optimizer.applied") {
    return "zap";
  }
  if (
    workEntry.sourceActivityKind === "user-input.requested" ||
    workEntry.sourceActivityKind === "user-input.resolved" ||
    workEntry.sourceActivityKind === "user-input.auto-answered"
  ) {
    return "message-circle";
  }
  if (workEntry.requestKind === "command") return "terminal";
  if (workEntry.requestKind === "file-read") return "eye";
  if (workEntry.requestKind === "file-change") return "square-pen";

  if (workEntry.itemType === "command_execution" || workEntry.command) {
    return "terminal";
  }
  if (workEntry.itemType === "file_change" || (workEntry.changedFiles?.length ?? 0) > 0) {
    return "square-pen";
  }
  if (
    normalizeCompactToolLabel(workEntry.toolTitle ?? workEntry.label).toLowerCase() ===
    "searched files"
  ) {
    return "file-search";
  }
  if (workEntry.itemType === "web_search") return "globe";
  if (workEntry.itemType === "image_view") return "eye";
  if (
    previewComputerControlAction({
      ...(workEntry.toolTitle !== undefined ? { toolTitle: workEntry.toolTitle } : {}),
      toolData: workEntry.toolData,
    }) !== null
  ) {
    return "mouse";
  }

  switch (workEntry.itemType) {
    case "mcp_tool_call":
      return "wrench";
    case "dynamic_tool_call":
    case "collab_agent_tool_call":
      return "hammer";
  }

  return workToneIcon(workEntry.tone).iconName;
}

function capitalizePhrase(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return value;
  }
  return `${trimmed.charAt(0).toUpperCase()}${trimmed.slice(1)}`;
}

function toolWorkEntryHeading(workEntry: TimelineWorkEntry): string {
  // The built-in Preview MCP tools are the agent driving the user's browser;
  // "t3-code · preview_click" describes the transport, not the act.
  const computerControlAction = previewComputerControlAction({
    ...(workEntry.toolTitle !== undefined ? { toolTitle: workEntry.toolTitle } : {}),
    toolData: workEntry.toolData,
  });
  if (computerControlAction !== null) {
    return previewComputerControlHeading(computerControlAction);
  }
  if (!workEntry.toolTitle) {
    return capitalizePhrase(normalizeCompactToolLabel(workEntry.label));
  }
  return capitalizePhrase(normalizeCompactToolLabel(workEntry.toolTitle));
}

/**
 * The icon and sentence for a call to one of Solla's own MCP tools, naming the
 * chat it acted on when this client knows that chat.
 */
function useSollaToolPresentation(
  workEntry: Pick<TimelineWorkEntry, "sollaTool" | "sollaMessage">,
  threadRef: ScopedThreadRef | null | undefined,
): {
  readonly description: SollaToolDescription | null;
  readonly targetRef: ScopedThreadRef | null;
  readonly targetTitle: string | null;
} {
  const call = workEntry.sollaTool ?? null;
  const target =
    workEntry.sollaMessage?.target ?? (call === null ? null : sollaToolChatTarget(call));
  const targetEnvironmentId = target?.environmentId ?? threadRef?.environmentId ?? null;
  const targetThreadId = target?.threadId ?? null;
  const targetRef = useMemo<ScopedThreadRef | null>(
    () =>
      targetEnvironmentId !== null && targetThreadId !== null
        ? {
            environmentId: targetEnvironmentId as EnvironmentId,
            threadId: targetThreadId as ThreadId,
          }
        : null,
    [targetEnvironmentId, targetThreadId],
  );
  const resolvedTitle = useThreadTitle(targetRef);
  const targetTitle = resolvedTitle ?? workEntry.sollaMessage?.fallbackTargetTitle ?? null;
  const description = useMemo(
    () => (call === null ? null : describeSollaToolCall(call, { chatTitle: targetTitle })),
    [call, targetTitle],
  );
  return { description, targetRef, targetTitle };
}

const stopRowToggle = (e: { stopPropagation: () => void }) => e.stopPropagation();

const SimpleWorkEntryRow = memo(function SimpleWorkEntryRow(props: {
  workEntry: TimelineWorkEntry;
  workspaceRoot: string | undefined;
}) {
  const { workEntry, workspaceRoot } = props;
  const activity = use(TimelineRowActivityCtx);
  const ctx = use(TimelineRowCtx);
  const panelThreadRef = useRightPanelOwnerRef(ctx.threadRef);
  const images = useMemo(() => collectWorkLogImages([workEntry]), [workEntry]);
  const [expanded, setExpanded] = useState(false);
  const [outputViewerOpen, setOutputViewerOpen] = useState(false);
  const [loadedContent, setLoadedContent] = useState<OrchestrationThreadActivityContent | null>(
    null,
  );
  const [loadingFullContent, setLoadingFullContent] = useState(false);
  const [fullContentAttempted, setFullContentAttempted] = useState(false);
  const loadActivityContent = useAtomCommand(loadThreadActivityContent, { reportFailure: false });
  const handleOpenFullOutput = useCallback(() => setOutputViewerOpen(true), []);
  const {
    description: sollaDescription,
    targetRef: sollaTargetRef,
    targetTitle: sollaTargetTitle,
  } = useSollaToolPresentation(workEntry, ctx.threadRef);
  const sollaMessage = workEntry.sollaMessage ?? null;
  const navigateToChat = useNavigateToChat(panelThreadRef ?? null);
  const sollaTargetEnvironment = useEnvironment(sollaTargetRef?.environmentId ?? null);
  const canOpenSollaChat =
    sollaMessage !== null &&
    sollaTargetRef !== null &&
    sollaTargetEnvironment !== null &&
    (ctx.threadRef === null ||
      sollaTargetRef.environmentId !== ctx.threadRef.environmentId ||
      sollaTargetRef.threadId !== ctx.threadRef.threadId);
  const fullOutputActivityId = workEntry.fullOutputSourceActivityId ?? workEntry.id;
  const fullOutputRevision = `${fullOutputActivityId}:${workEntry.sourceActivityKind ?? ""}:${workEntry.createdAt}`;
  const isDetailOpen = expanded || outputViewerOpen;

  // Reset cached on-demand output when a task row updates in place (e.g.
  // task.progress -> task.completed) so an already-open viewer fetches the final output.
  useEffect(() => {
    setLoadedContent(null);
    setFullContentAttempted(false);
  }, [fullOutputRevision]);

  // Fetch full activity output only while this row or its viewer is open, and
  // drop it immediately on collapse/close so full outputs never sit in RAM.
  useEffect(() => {
    if (!isDetailOpen) {
      setLoadedContent(null);
      setLoadingFullContent(false);
      setFullContentAttempted(false);
      return;
    }
    if (
      workEntry.hasFullOutput !== true ||
      loadedContent !== null ||
      fullContentAttempted ||
      ctx.activeThreadEnvironmentId === null ||
      ctx.threadRef === null
    ) {
      return;
    }
    let cancelled = false;
    setLoadingFullContent(true);
    void loadActivityContent({
      environmentId: ctx.activeThreadEnvironmentId,
      input: {
        threadId: ctx.threadRef.threadId,
        activityId: EventId.make(fullOutputActivityId),
      },
    })
      .then((result) => {
        if (cancelled) return;
        if (result._tag === "Success" && Option.isSome(result.value)) {
          setLoadedContent(result.value.value);
        }
      })
      .finally(() => {
        if (cancelled) return;
        setLoadingFullContent(false);
        setFullContentAttempted(true);
      });
    return () => {
      cancelled = true;
    };
  }, [
    ctx.activeThreadEnvironmentId,
    ctx.threadRef,
    fullContentAttempted,
    fullOutputActivityId,
    fullOutputRevision,
    isDetailOpen,
    loadActivityContent,
    loadedContent,
    workEntry.hasFullOutput,
  ]);
  const isInlineReasoning =
    workEntry.sourceActivityKind === "reasoning.updated" &&
    workEntry.label.trim().toLowerCase() === "thinking";
  if (isInlineReasoning) {
    const thought = workEntry.detail?.trim();
    if (!thought) return null;
    return (
      <p className="px-1 py-0.5 whitespace-pre-wrap text-[12px] leading-5 text-muted-foreground">
        {thought}
      </p>
    );
  }
  const iconConfig = workToneIcon(workEntry.tone);
  const showWarningIndicator = workEntry.sourceActivityKind === "runtime.warning";
  // A red X reads as "this failed and your turn stopped". A runtime.warning is
  // a degradation the run continued through, and its heading is already
  // text-warning — so the icon matches it instead of contradicting it.
  const entryIconName = showWarningIndicator ? "circle-alert" : workEntryIconName(workEntry);
  // Solla's own tools say what they did ("Read Atlas") instead of the
  // transport ("MCP tool call · mcp__t3-code__workspace_consult: {…}"); the raw
  // call stays in the expanded body.
  const sollaIcon =
    sollaDescription !== null && !showWarningIndicator && entryIconName !== "minus"
      ? sollaDescription.icon
      : null;
  const heading = sollaDescription?.heading ?? toolWorkEntryHeading(workEntry);
  const filePreview =
    sollaDescription !== null ? null : workEntryFilePreview(workEntry, workspaceRoot);
  const rawPreview =
    sollaMessage !== null
      ? null
      : sollaDescription !== null
        ? (sollaDescription.detail ?? null)
        : workEntryPreview(workEntry, workspaceRoot);
  const preview =
    rawPreview &&
    normalizeCompactToolLabel(rawPreview).toLowerCase() ===
      normalizeCompactToolLabel(heading).toLowerCase()
      ? null
      : rawPreview;
  const isProseTaskPreview =
    sollaDescription === null &&
    !workEntry.command &&
    (workEntry.changedFiles?.length ?? 0) === 0 &&
    workEntry.outputFormat !== "plain" &&
    (workEntry.sourceActivityKind === "task.completed" ||
      workEntry.sourceActivityKind === "task.progress" ||
      workEntry.outputFormat === "markdown");
  const displayPreview =
    preview && isProseTaskPreview ? stripInlineMarkdownPreview(preview) || preview : preview;
  const displayText = displayPreview ? `${heading} - ${displayPreview}` : heading;
  const fileChangeDiff = workEntry.fileChangeDiff ?? null;
  const isFileChangeEntry =
    workEntry.itemType === "file_change" || workEntry.requestKind === "file-change";
  const expandedBody = buildToolCallExpandedBody(
    workEntry,
    workspaceRoot,
    loadedContent?.content ?? null,
  );
  const hasLeadingStructuredBlock =
    workEntry.tokenOptimizer !== undefined ||
    (workEntry.itemType === "mcp_tool_call" && workEntry.toolData !== undefined) ||
    workEntry.sollaTool !== undefined ||
    Boolean(workEntry.command?.trim()) ||
    Boolean(workEntryRawCommand(workEntry)?.trim()) ||
    (workEntry.changedFiles?.length ?? 0) > 0;
  const renderOutputAsMarkdown =
    !hasLeadingStructuredBlock &&
    expandedBody !== null &&
    shouldRenderActivityOutputAsMarkdown({
      outputFormat: loadedContent?.format ?? workEntry.outputFormat,
      sourceActivityKind: workEntry.sourceActivityKind,
      content: expandedBody,
    });
  const canExpand =
    sollaMessage !== null ||
    expandedBody !== null ||
    workEntry.hasFullOutput === true ||
    images.length > 0 ||
    fileChangeDiff !== null ||
    isFileChangeEntry;
  const singleEditableFilePath =
    fileChangeDiff !== null
      ? fileChangeDiff.files.length === 1 && fileChangeDiff.files[0]?.kind !== "delete"
        ? fileChangeDiff.files[0]?.path
        : undefined
      : workEntry.itemType === "file_change" && workEntry.changedFiles?.length === 1
        ? workEntry.changedFiles[0]
        : undefined;
  const singleWorkspaceFileTarget = singleEditableFilePath
    ? resolveWorkspaceRelativeFilePath(singleEditableFilePath, workspaceRoot)
    : null;
  const showFailedIndicator = workEntryIndicatesToolFailure(workEntry);
  const hasMeaningfulExtraToolOutput = Boolean(
    showFailedIndicator ||
    workEntry.hasFullOutput ||
    workEntry.fullOutput?.trim() ||
    (workEntry.detail?.trim() &&
      workEntry.detail.trim() !== singleEditableFilePath &&
      workEntry.detail.trim() !== preview),
  );
  const showDestructiveRowStyle =
    showFailedIndicator &&
    (workEntry.sourceActivityKind === "runtime.error" || !workLogEntryIsToolLike(workEntry));
  // The leading glyph sits in a small raised tile so a row reads as a card
  // header even before its body is expanded.
  const iconWrapperClass = cn(
    "flex size-6 shrink-0 items-center justify-center rounded-md bg-surface-tile border border-[var(--line)]",
    showWarningIndicator
      ? "text-warning"
      : showDestructiveRowStyle
        ? "text-destructive"
        : workEntry.tone === "tool" || showFailedIndicator
          ? "text-muted-foreground"
          : iconConfig.className,
  );
  const headingClass = showWarningIndicator
    ? "font-semibold text-warning"
    : showDestructiveRowStyle
      ? "font-semibold text-destructive"
      : "font-semibold text-foreground";
  const turnSettled = !activity.activeTurnInProgress;
  const showNeutralIndicator = !turnSettled && workEntryIndicatesToolNeutralStatus(workEntry);
  const showStoppedIndicator = workEntry.toolLifecycleStatus === "stopped";
  const stoppedIndicator = showStoppedIndicator ? (
    <span
      className="shrink-0 text-[10px] text-muted-foreground"
      aria-label={
        workEntry.pausedForQueuedMessage
          ? "Task paused for your queued message"
          : "Task stopped before completion"
      }
    >
      {workEntry.pausedForQueuedMessage ? "Paused" : "Stopped"}
    </span>
  ) : null;
  const showSuccessIndicator =
    !showStoppedIndicator &&
    (workEntryIndicatesToolSuccess(workEntry) ||
      (turnSettled && workEntryIndicatesToolNeutralStatus(workEntry)));
  // A command still running shows the last lines it printed under its row,
  // so a long build is not a silent "Run command" until it ends.
  // Only for the turn that is running: a command a follow-up cut off never
  // reports an end, and its last lines must not sit there looking live.
  const liveOutput =
    !expanded &&
    !turnSettled &&
    workEntry.toolLifecycleStatus === "inProgress" &&
    workEntry.turnId != null &&
    workEntry.turnId === activity.latestTurnId
      ? liveOutputPreview(workEntry.liveOutput)
      : null;
  const rowToggleProps = canExpand
    ? {
        role: "button" as const,
        "aria-expanded": expanded,
        tabIndex: 0 as const,
        "aria-label": displayText,
        "data-no-press-scale": "" as const,
        onClick: () => setExpanded((v) => !v),
        onKeyDown: (e: KeyboardEvent<HTMLDivElement>) => {
          if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
            e.preventDefault();
            setExpanded((v) => !v);
          }
        },
      }
    : {};

  return (
    <>
      <div
        className={cn(
          "flex flex-col rounded-[10px] border border-[var(--line)] bg-surface-row px-2.5 py-1.5 transition-colors",
          canExpand &&
            "cursor-pointer hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
        )}
        {...rowToggleProps}
      >
        <div className="flex select-none items-center gap-1.5 transition-[opacity,translate] duration-200">
          <span
            className={iconWrapperClass}
            {...(workEntry.sourceActivityKind === "token-optimizer.applied"
              ? { title: "Optimized", "aria-label": "Optimized" }
              : {})}
          >
            {sollaIcon !== null ? (
              <SollaToolIconSvg
                icon={sollaIcon}
                className="block size-3.5 shrink-0 stroke-[1.8] opacity-80"
              />
            ) : (
              <WorkEntryIconSvg
                name={entryIconName}
                className="block size-3.5 shrink-0 stroke-[1.8] opacity-80"
              />
            )}
          </span>
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <div className="min-w-0 flex-1 overflow-hidden">
              {filePreview && preview ? (
                <div className="flex h-6 min-w-0 w-full flex-nowrap items-center gap-x-2 overflow-hidden text-[12.5px] leading-6">
                  <span className="flex shrink-0 items-center gap-2">
                    <span className={cn("shrink-0 whitespace-nowrap", headingClass)}>
                      {heading}
                    </span>
                    {stoppedIndicator}
                  </span>
                  <span
                    title={filePreview.fullDisplayPath}
                    data-work-file-preview="true"
                    className="inline-flex min-w-0 flex-1 items-baseline gap-1.5 overflow-hidden rounded-md bg-surface-tile px-1.5 py-px font-mono text-[11px] leading-5 text-gold-700 dark:text-gold-300/85"
                  >
                    <span className="shrink-0 max-w-full truncate font-medium">
                      {filePreview.fileName}
                    </span>
                    {filePreview.extraFileCount > 0 ? (
                      <span className="shrink-0 text-[10px] opacity-80">
                        +{filePreview.extraFileCount} more
                      </span>
                    ) : null}
                    {filePreview.directory ? (
                      <span className="min-w-0 truncate text-[10.5px] opacity-60">
                        {filePreview.directory}
                      </span>
                    ) : null}
                  </span>
                </div>
              ) : (
                /* One visible line: a preview that can't have half the row wraps to
                  the clipped second line rather than shrinking to an empty sliver. */
                <p className="flex h-6 min-w-0 w-full flex-wrap content-start items-center gap-x-2 overflow-hidden text-[12.5px] leading-6">
                  <span className="flex min-w-0 max-w-full items-center gap-2">
                    <span className={cn("min-w-0 shrink truncate", headingClass)}>{heading}</span>
                    {stoppedIndicator}
                  </span>
                  {displayPreview &&
                    (sollaDescription !== null || isProseTaskPreview ? (
                      // What the call or subagent was about, as words rather than code.
                      <span className="min-w-0 grow basis-[calc(50%-0.25rem)] truncate text-[12px] leading-5 text-muted-foreground">
                        {displayPreview}
                      </span>
                    ) : (
                      <span className="min-w-0 grow basis-[calc(50%-0.25rem)] truncate rounded-md bg-surface-tile px-1.5 py-px font-mono text-[11px] leading-5 text-gold-700 dark:text-gold-300/85">
                        {displayPreview}
                      </span>
                    ))}
                </p>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-1 text-muted-foreground">
              {fileChangeDiff && hasNonZeroStat(fileChangeDiff) ? (
                <DiffStatLabel
                  additions={fileChangeDiff.additions}
                  deletions={fileChangeDiff.deletions}
                  layout="inline"
                  className="mr-0.5 text-[11px]"
                />
              ) : fileChangeDiff?.noChanges ? (
                <span className="mr-0.5 shrink-0 font-mono text-[10px] text-muted-foreground">
                  0 changes
                </span>
              ) : null}
              {canOpenSollaChat && sollaTargetRef ? (
                <button
                  type="button"
                  aria-label={sollaTargetTitle ? `Go to ${sollaTargetTitle}` : "Go to chat"}
                  className="relative inline-flex min-h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md border border-[var(--line)] bg-surface-tile px-1.5 text-[11px] font-medium text-foreground/85 transition-colors pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:border-ring/60 hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  onPointerDown={stopRowToggle}
                  onClick={(event) => {
                    event.stopPropagation();
                    navigateToChat(sollaTargetRef);
                  }}
                >
                  <span>Open chat</span>
                  <ArrowUpRightIcon className="size-3 shrink-0 opacity-75" aria-hidden />
                </button>
              ) : null}
              {singleWorkspaceFileTarget && panelThreadRef ? (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <button
                        type="button"
                        aria-label={`Open ${singleWorkspaceFileTarget.relativePath} in editor`}
                        className="relative flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        onPointerDown={stopRowToggle}
                        onClick={(event) => {
                          event.stopPropagation();
                          useRightPanelStore
                            .getState()
                            .openFile(
                              panelThreadRef,
                              singleWorkspaceFileTarget.relativePath,
                              singleWorkspaceFileTarget.line ?? undefined,
                            );
                        }}
                      />
                    }
                  >
                    <FileCodeIcon className="size-3 shrink-0" aria-hidden />
                  </TooltipTrigger>
                  <TooltipPopup>Open in file editor</TooltipPopup>
                </Tooltip>
              ) : null}
              <span
                className="flex size-4 shrink-0 items-center justify-center"
                aria-hidden={!canExpand}
              >
                {canExpand ? (
                  <ChevronDownIcon
                    className={cn(
                      "size-3 shrink-0 opacity-70 transition-transform duration-200",
                      expanded && "rotate-180",
                    )}
                    aria-hidden
                  />
                ) : null}
              </span>
              <span className="flex size-4 shrink-0 items-center justify-center">
                {showFailedIndicator ? (
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <span
                          className="flex size-4 items-center justify-center"
                          aria-label="Tool call failed"
                        />
                      }
                    >
                      <XIcon className="block size-3 shrink-0 text-destructive" aria-hidden />
                    </TooltipTrigger>
                    <TooltipPopup>Failed</TooltipPopup>
                  </Tooltip>
                ) : showSuccessIndicator ? (
                  <Tooltip>
                    <TooltipTrigger
                      render={<span className="flex size-4 items-center justify-center" />}
                    >
                      <span className="inline-flex size-4 items-center justify-center text-ok">
                        <CheckIcon
                          className="block size-3.5 shrink-0 stroke-current"
                          stroke="currentColor"
                          strokeWidth={2.25}
                          aria-hidden
                        />
                      </span>
                    </TooltipTrigger>
                    <TooltipPopup>Completed</TooltipPopup>
                  </Tooltip>
                ) : showNeutralIndicator ? (
                  <Tooltip>
                    <TooltipTrigger
                      render={<span className="flex size-4 items-center justify-center" />}
                    >
                      <MinusIcon className="block size-3 shrink-0 opacity-70" aria-hidden />
                    </TooltipTrigger>
                    <TooltipPopup>Empty</TooltipPopup>
                  </Tooltip>
                ) : null}
              </span>
            </div>
          </div>
        </div>
        {liveOutput !== null ? (
          // Anchored to its last line: a wrapped line pushes the oldest one out
          // of view, never the newest.
          <div className="mt-1 ms-7 flex max-h-[6.75rem] flex-col justify-end overflow-hidden border-s border-border ps-3">
            <pre className="shrink-0 whitespace-pre-wrap break-words font-mono text-[11px] leading-[1.125rem] text-muted-foreground">
              {liveOutput}
            </pre>
          </div>
        ) : null}
        {!expanded && sollaMessage !== null ? (
          <div className="mt-1.5 ms-7 min-w-0 border-s-2 border-[var(--line)] ps-2.5">
            <p className="line-clamp-2 whitespace-pre-line break-words text-[12px] leading-[1.45] text-foreground/80">
              {sollaMessage.body}
            </p>
            {sollaMessage.reply ? (
              <p className="mt-1 line-clamp-1 text-[11.5px] leading-snug text-muted-foreground">
                <span className="font-medium text-foreground/70">Reply: </span>
                {sollaMessage.reply}
              </p>
            ) : null}
          </div>
        ) : null}
        {!expanded && images.length > 0 ? (
          <div className="ms-7 min-w-0">
            <CollapsedWorkLogImages
              images={images}
              environmentId={ctx.activeThreadEnvironmentId}
              threadId={ctx.threadRef?.threadId ?? null}
              onImageOpen={ctx.onOpenTimelineImage}
              onImageUnavailable={ctx.onMarkImageUnavailable}
            />
          </div>
        ) : null}
        {expanded && workEntry.readImagePath ? (
          <ToolReadImagePreview
            path={workEntry.readImagePath}
            revision={workEntry.id}
            sourceActivityId={workEntry.readImageSourceActivityId ?? workEntry.id}
            inlineSrc={workEntry.readImageInlineSrc}
            attachmentId={workEntry.readImageAttachmentId}
            workspaceRoot={workspaceRoot}
          />
        ) : null}
        {expanded && workEntry.snapshotAttachmentId ? (
          <ToolSnapshotAttachmentPreview attachmentId={workEntry.snapshotAttachmentId} />
        ) : expanded && workEntry.snapshotImageSrc ? (
          <ToolSnapshotImagePreview
            src={workEntry.snapshotImageSrc}
            imageId={workLogImageId.stored(workEntry.id)}
          />
        ) : null}
        {expanded && fileChangeDiff ? (
          <WorkEntryFileChangeDiff
            workEntryId={workEntry.id}
            diff={fileChangeDiff}
            workspaceRoot={workspaceRoot}
            threadRef={panelThreadRef}
            diffThemeName={ctx.diffThemeName}
            resolvedTheme={ctx.resolvedTheme}
            isFailed={showFailedIndicator}
            extraOutput={showFailedIndicator ? expandedBody : null}
            onOpenFullOutput={
              expandedBody && hasMeaningfulExtraToolOutput ? handleOpenFullOutput : undefined
            }
          />
        ) : expanded && isFileChangeEntry ? (
          <WorkEntryEmptyFileChangeCard
            changedFiles={workEntry.changedFiles ?? []}
            workspaceRoot={workspaceRoot}
            threadRef={panelThreadRef}
            isFailed={showFailedIndicator}
            extraOutput={
              hasMeaningfulExtraToolOutput
                ? (workEntry.fullOutput ?? workEntry.detail ?? null)
                : null
            }
            onOpenFullOutput={
              expandedBody && hasMeaningfulExtraToolOutput ? handleOpenFullOutput : undefined
            }
          />
        ) : expanded && sollaMessage !== null ? (
          <div
            className="mt-1.5 ms-7 cursor-default border-s-2 border-border ps-3 pt-0.5"
            onClick={(event) => {
              event.stopPropagation();
              if (window.getSelection()?.isCollapsed === false) return;
              if (event.target instanceof Element && event.target.closest("button, a, input"))
                return;
              setExpanded(false);
            }}
            onPointerDown={stopRowToggle}
          >
            <div className="max-h-72 cursor-text overflow-auto text-[12.5px] leading-relaxed text-foreground/90 select-text [&_.chat-markdown>*:first-child]:mt-0 [&_.chat-markdown>*:last-child]:mb-0">
              <ChatMarkdown
                text={sollaMessage.body}
                cwd={ctx.markdownCwd}
                threadRef={ctx.threadRef ?? undefined}
                skills={ctx.skills}
              />
            </div>
            {sollaMessage.reply ? (
              <div className="mt-2.5 border-t border-[var(--line)] pt-2">
                <p className="mb-1 text-[10.5px] font-medium tracking-wide text-muted-foreground uppercase">
                  Reply
                </p>
                <div className="max-h-56 cursor-text overflow-auto text-[12px] leading-relaxed text-foreground/85 select-text [&_.chat-markdown>*:first-child]:mt-0 [&_.chat-markdown>*:last-child]:mb-0">
                  <ChatMarkdown
                    text={sollaMessage.reply}
                    cwd={ctx.markdownCwd}
                    threadRef={ctx.threadRef ?? undefined}
                    skills={ctx.skills}
                  />
                </div>
              </div>
            ) : null}
            <div className="mt-1 flex items-center justify-end gap-0.5 max-md:gap-5 pointer-coarse:gap-5">
              <MessageCopyButton
                text={sollaMessage.body}
                size="icon-xs"
                variant="ghost"
                label="Copy message"
              />
              {expandedBody ? (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        aria-label="Open raw tool output"
                        type="button"
                        size="icon-xs"
                        variant="ghost"
                        className="text-muted-foreground hover:text-foreground"
                        onClick={() => setOutputViewerOpen(true)}
                      />
                    }
                  >
                    <Maximize2Icon className="size-3" />
                  </TooltipTrigger>
                  <TooltipPopup>Open raw tool output</TooltipPopup>
                </Tooltip>
              ) : null}
            </div>
          </div>
        ) : expanded && canExpand && (expandedBody || loadingFullContent) ? (
          <div
            className="mt-1 ms-7 cursor-default border-s border-border ps-3 pt-0.5"
            onClick={(event) => {
              event.stopPropagation();
              if (window.getSelection()?.isCollapsed === false) return;
              if (event.target instanceof Element && event.target.closest("button, a, input"))
                return;
              setExpanded(false);
            }}
            onPointerDown={stopRowToggle}
          >
            {loadingFullContent && loadedContent === null ? (
              <div className="mb-1 text-[11px] text-muted-foreground">Loading full output…</div>
            ) : null}
            {expandedBody ? (
              renderOutputAsMarkdown ? (
                <div className="max-h-64 cursor-text overflow-auto text-[12px] leading-relaxed text-foreground/90 select-text [&_.chat-markdown>*:first-child]:mt-0 [&_.chat-markdown>*:last-child]:mb-0">
                  <ChatMarkdown
                    text={expandedBody}
                    cwd={ctx.markdownCwd}
                    threadRef={ctx.threadRef ?? undefined}
                    skills={ctx.skills}
                  />
                </div>
              ) : (
                <pre className="max-h-64 cursor-text overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-muted-foreground select-text">
                  {expandedBody}
                </pre>
              )
            ) : null}
            <div className="mt-0.5 flex items-center justify-end gap-0.5">
              {expandedBody ? (
                <MessageCopyButton
                  text={expandedBody}
                  size="icon-xs"
                  variant="ghost"
                  label="Copy output"
                />
              ) : null}
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      aria-label="Open full output"
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      className="text-muted-foreground hover:text-foreground"
                      onClick={() => setOutputViewerOpen(true)}
                    />
                  }
                >
                  <Maximize2Icon className="size-3" />
                </TooltipTrigger>
                <TooltipPopup>Open full output</TooltipPopup>
              </Tooltip>
            </div>
            {workEntry.tokenOptimizer?.attachments.length ? (
              <TokenOptimizerPages
                attachments={workEntry.tokenOptimizer.attachments}
                revision={workEntry.id}
              />
            ) : null}
          </div>
        ) : null}
      </div>
      {/* Beside the row, not inside it: a click in the viewer must not reach
        the row's own toggle. Mounted only while open. */}
      {outputViewerOpen && (expandedBody || loadingFullContent) ? (
        <ToolOutputViewer
          heading={heading}
          preview={displayPreview}
          output={expandedBody ?? ""}
          loading={loadingFullContent && loadedContent === null}
          truncated={loadedContent?.truncated === true}
          renderAsMarkdown={renderOutputAsMarkdown}
          markdownCwd={ctx.markdownCwd}
          threadRef={ctx.threadRef}
          skills={ctx.skills}
          onClose={() => setOutputViewerOpen(false)}
        />
      ) : null}
    </>
  );
});

const LIVE_OUTPUT_PREVIEW_LINES = 6;

/** The last few lines of a running command's output, or null when there are none. */
function liveOutputPreview(liveOutput: string | undefined): string | null {
  const text = liveOutput?.trimEnd();
  if (!text) return null;
  return text.split("\n").slice(-LIVE_OUTPUT_PREVIEW_LINES).join("\n");
}

/** A tool call's whole output in a window large enough to read it. */
export function ToolOutputViewer(props: {
  readonly heading: string;
  readonly preview: string | null;
  readonly output: string;
  readonly loading?: boolean;
  readonly truncated?: boolean;
  readonly renderAsMarkdown?: boolean;
  readonly markdownCwd?: string | undefined;
  readonly threadRef?: ScopedThreadRef | null | undefined;
  readonly skills?: ReadonlyArray<Pick<ServerProviderSkill, "name" | "displayName">> | undefined;
  readonly onClose: () => void;
}) {
  const showPreview = shouldShowToolOutputPreview(props.preview, props.output);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      <DialogPopup className="max-w-4xl">
        <DialogHeader>
          <DialogTitle className="pe-8 text-base">{props.heading}</DialogTitle>
          {showPreview ? (
            <DialogDescription className="truncate font-mono text-xs">
              {props.preview}
            </DialogDescription>
          ) : null}
        </DialogHeader>
        <DialogPanel>
          {props.loading ? (
            <div className="mb-2 text-xs text-muted-foreground">Loading full output…</div>
          ) : null}
          {props.output ? (
            props.renderAsMarkdown ? (
              <div className="text-[13px] leading-relaxed text-foreground/90 select-text [&_.chat-markdown>*:first-child]:mt-0 [&_.chat-markdown>*:last-child]:mb-0">
                <ChatMarkdown
                  text={props.output}
                  cwd={props.markdownCwd}
                  threadRef={props.threadRef ?? undefined}
                  {...(props.skills !== undefined ? { skills: props.skills } : {})}
                />
              </div>
            ) : (
              <pre className="whitespace-pre-wrap break-words font-mono text-[12px] leading-relaxed text-foreground/90 select-text">
                {props.output}
              </pre>
            )
          ) : null}
        </DialogPanel>
        <DialogFooter className={props.truncated ? "sm:justify-between" : undefined}>
          {props.truncated ? (
            <span className="text-xs text-muted-foreground">Showing first 512 KB of output</span>
          ) : null}
          <MessageCopyButton text={props.output} label="Copy output" />
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

/** Lets the enlarged viewer start from the copy a timeline image already drew. */
function rememberDrawnImage(event: SyntheticEvent<HTMLImageElement>) {
  const src = event.currentTarget.getAttribute("src");
  if (src) markDisplayedImage(src);
}

function TokenOptimizerPages(props: {
  readonly attachments: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  readonly revision: string;
}) {
  return (
    <div className="mt-2 grid max-w-2xl grid-cols-1 gap-2 sm:grid-cols-2">
      {props.attachments.map((attachment) => (
        <TokenOptimizerPage key={attachment.id} attachment={attachment} revision={props.revision} />
      ))}
    </div>
  );
}

function TokenOptimizerPage(props: {
  readonly attachment: { readonly id: string; readonly name: string };
  readonly revision: string;
}) {
  const ctx = use(TimelineRowCtx);
  const asset = useAssetUrlState(ctx.activeThreadEnvironmentId, {
    _tag: "attachment",
    attachmentId: props.attachment.id,
  });
  const previewUrl = asset._tag === "Success" ? withAssetRevision(asset.url, props.revision) : null;
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const failed = asset._tag === "Failure" || (previewUrl !== null && failedUrl === previewUrl);

  useEffect(() => setFailedUrl(null), [previewUrl]);

  // A page whose picture is gone or undecodable leaves the grid.
  if (failed) return null;
  const canOpen = previewUrl !== null;
  return (
    <button
      type="button"
      className="overflow-hidden rounded-md border border-border bg-black/10 text-left disabled:cursor-default"
      aria-label={`Open optimized page: ${props.attachment.name}`}
      onClick={(event) => {
        event.stopPropagation();
        if (!canOpen || previewUrl === null) return;
        ctx.onOpenTimelineImage(workLogImageId.attachment(props.attachment.id), {
          images: [{ src: previewUrl, name: props.attachment.name }],
          index: 0,
        });
      }}
      onPointerDown={stopRowToggle}
      disabled={!canOpen}
    >
      <span className="flex h-32 w-full items-center justify-center text-muted-foreground">
        {canOpen && previewUrl !== null ? (
          <img
            src={displayAssetThumbnailUrl(previewUrl, "bubble")}
            onLoad={rememberDrawnImage}
            alt={props.attachment.name}
            className="block size-full object-contain"
            loading="lazy"
            decoding="async"
            onError={() => setFailedUrl(previewUrl)}
          />
        ) : (
          <LoaderCircleIcon className="size-4 animate-spin" aria-label="Loading optimized page" />
        )}
      </span>
      <span className="block truncate border-t border-border px-2 py-1 text-[10px] text-muted-foreground">
        {props.attachment.name}
      </span>
    </button>
  );
}

/** A snapshot stored as an attachment: fetched only when its row is opened. */
function ToolSnapshotAttachmentPreview(props: {
  readonly attachmentId: string;
  /** Read images: the file name and gallery id, and what to do once the copy has expired. */
  readonly readImage?: {
    readonly name: string;
    readonly imageId: string;
    readonly onFailed: () => void;
  };
}) {
  const ctx = use(TimelineRowCtx);
  const resource = useMemo(
    () => ({ _tag: "attachment" as const, attachmentId: props.attachmentId }),
    [props.attachmentId],
  );
  const asset = useAssetUrlState(ctx.activeThreadEnvironmentId, resource);
  const imageId = props.readImage?.imageId ?? workLogImageId.attachment(props.attachmentId);
  const onFailed = props.readImage?.onFailed;
  const { onMarkImageUnavailable } = ctx;
  const assetFailed = asset._tag === "Failure";
  useEffect(() => {
    if (!assetFailed) return;
    if (onFailed) {
      onFailed();
    } else {
      onMarkImageUnavailable(imageId);
    }
  }, [assetFailed, imageId, onFailed, onMarkImageUnavailable]);
  if (asset._tag === "Success") {
    return (
      <ToolSnapshotImagePreview
        src={asset.url}
        imageId={imageId}
        {...(props.readImage
          ? { name: props.readImage.name, onFailed: props.readImage.onFailed }
          : {})}
      />
    );
  }
  // Its picture is no longer stored: nothing to show.
  if (asset._tag === "Failure" && !onFailed) return null;
  return (
    <div
      className="mt-1 ms-7 flex h-48 max-w-xl items-center justify-center rounded-lg border border-border bg-background/55 px-4 py-3 text-center text-[11px] text-muted-foreground sm:h-64"
      onClick={stopRowToggle}
      onPointerDown={stopRowToggle}
    >
      <LoaderCircleIcon className="size-4 animate-spin" aria-label="Loading snapshot preview" />
    </div>
  );
}

/** The page a browser snapshot captured. */
function ToolSnapshotImagePreview(props: {
  readonly src: string;
  readonly imageId: string;
  readonly name?: string;
  readonly onFailed?: () => void;
}) {
  const ctx = use(TimelineRowCtx);
  const [failed, setFailed] = useState(false);
  const name = props.name ?? "Browser snapshot";
  // A stored picture that can't be decoded shows nothing.
  if (failed) return null;
  return (
    <div
      className="mt-1 ms-7 max-w-xl cursor-default overflow-hidden rounded-lg border border-border bg-background/55"
      aria-label="Browser snapshot preview"
      onClick={stopRowToggle}
      onPointerDown={stopRowToggle}
    >
      <button
        type="button"
        className="block h-48 w-full cursor-zoom-in bg-black/10 sm:h-64"
        aria-label="Open browser snapshot"
        onClick={(event) => {
          event.stopPropagation();
          ctx.onOpenTimelineImage(props.imageId, {
            images: [{ src: props.src, name }],
            index: 0,
          });
        }}
        onPointerDown={stopRowToggle}
      >
        <img
          src={displayAssetThumbnailUrl(props.src, "wide")}
          onLoad={rememberDrawnImage}
          alt={name}
          className="block size-full object-contain"
          loading="lazy"
          decoding="async"
          onError={() => {
            if (props.onFailed) {
              props.onFailed();
            } else {
              setFailed(true);
              ctx.onMarkImageUnavailable(props.imageId);
            }
          }}
        />
      </button>
    </div>
  );
}

function ToolReadImagePreview(props: {
  readonly path: string;
  readonly revision: string;
  readonly sourceActivityId: string;
  readonly inlineSrc: string | undefined;
  readonly attachmentId: string | undefined;
  readonly workspaceRoot: string | undefined;
}) {
  const ctx = use(TimelineRowCtx);
  // The stored copy is the picture the agent saw and needs no file lookup on
  // the host; the file is the fallback once the copy has expired.
  const [storedCopyFailed, setStoredCopyFailed] = useState(false);
  const onStoredCopyFailed = useCallback(() => setStoredCopyFailed(true), []);
  if (props.attachmentId && !storedCopyFailed) {
    return (
      <ToolSnapshotAttachmentPreview
        attachmentId={props.attachmentId}
        readImage={{
          name: props.path.replaceAll("\\", "/").split("/").at(-1) || "Image",
          imageId: workLogImageId.file(props.sourceActivityId, props.path),
          onFailed: onStoredCopyFailed,
        }}
      />
    );
  }
  const threadRef = ctx.threadRef;
  // Bailing out with null made the row silently drop its image: no preview, no
  // spinner, no error, indistinguishable from a tool that produced nothing.
  // Say it plainly instead so an unparseable route key is visible.
  if (!threadRef) {
    return (
      <div className="mt-1 ms-7 max-w-xl rounded-lg border border-border bg-background/55 px-4 py-3 text-[11px] text-muted-foreground">
        Image preview unavailable in this view.
      </div>
    );
  }
  return (
    <ToolReadImagePreviewWithThread
      path={props.path}
      revision={props.revision}
      sourceActivityId={props.sourceActivityId}
      inlineSrc={props.inlineSrc}
      workspaceRoot={props.workspaceRoot}
      threadRef={threadRef}
    />
  );
}

function ToolReadImagePreviewWithThread(props: {
  readonly path: string;
  readonly revision: string;
  readonly sourceActivityId: string;
  readonly inlineSrc: string | undefined;
  readonly workspaceRoot: string | undefined;
  readonly threadRef: ScopedThreadRef;
}) {
  const ctx = use(TimelineRowCtx);
  const serverConfig = useAtomValue(
    serverEnvironment.configValueAtom(ctx.activeThreadEnvironmentId),
  );
  const openInPreferredEditor = useOpenInPreferredEditor(
    ctx.activeThreadEnvironmentId,
    serverConfig?.availableEditors ?? [],
  );
  const environment = useEnvironment(ctx.activeThreadEnvironmentId);
  const panelThreadRef = useRightPanelOwnerRef(props.threadRef);
  const resource = useMemo(
    () => ({
      _tag: "workspace-file" as const,
      threadId: props.threadRef.threadId,
      path: props.path,
      sourceActivityId: EventId.make(props.sourceActivityId),
    }),
    [props.path, props.sourceActivityId, props.threadRef.threadId],
  );
  const asset = useAssetUrlState(ctx.activeThreadEnvironmentId, resource);
  const previewUrl = asset._tag === "Success" ? withAssetRevision(asset.url, props.revision) : null;
  const [failedSrcs, setFailedSrcs] = useState<ReadonlySet<string>>(() => new Set());
  const markSrcFailed = useCallback(
    (src: string) => setFailedSrcs((previous) => new Set(previous).add(src)),
    [],
  );
  const displayPath = formatWorkspaceRelativePath(props.path, props.workspaceRoot);
  const resolvedFilePath = useMemo(
    () => resolveLinkedFileAbsolutePath(props.path, props.workspaceRoot),
    [props.path, props.workspaceRoot],
  );
  const workspaceRelativePath = useMemo(() => {
    if (!props.workspaceRoot || !resolvedFilePath) return null;
    const normalizedPath = resolvedFilePath.replaceAll("\\", "/");
    const normalizedRoot = props.workspaceRoot.replaceAll("\\", "/").replace(/\/+$/, "");
    const pathForCompare = normalizedPath.toLowerCase();
    const rootForCompare = normalizedRoot.toLowerCase();
    return pathForCompare.startsWith(`${rootForCompare}/`)
      ? normalizedPath.slice(normalizedRoot.length + 1)
      : null;
  }, [props.workspaceRoot, resolvedFilePath]);
  const preview = resolveReadImagePreview({
    assetFailed: asset._tag === "Failure",
    assetUrl: previewUrl,
    storedSrc: props.inlineSrc ?? null,
    failedSrcs,
  });
  const previewSrc = preview._tag === "Image" ? preview.src : null;
  const showingStoredCopy = preview._tag === "Image" && preview.stored;
  const failed = preview._tag === "Unavailable";
  const readImageId = workLogImageId.file(props.sourceActivityId, props.path);
  const { onMarkImageUnavailable } = ctx;
  useEffect(() => {
    if (failed) onMarkImageUnavailable(readImageId);
  }, [failed, onMarkImageUnavailable, readImageId]);
  const canRevealOnThisDevice =
    typeof window !== "undefined" &&
    window.desktopBridge !== undefined &&
    environment?.entry.target._tag === "PrimaryConnectionTarget" &&
    resolvedFilePath !== null;

  useEffect(() => {
    setFailedSrcs(new Set());
  }, [previewUrl]);

  const handleOpenFile = useCallback(() => {
    if (workspaceRelativePath) {
      useRightPanelStore.getState().openFile(panelThreadRef, workspaceRelativePath, undefined);
      return;
    }
    void openInPreferredEditor(resolvedFilePath ?? props.path).then((result) => {
      if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Unable to open file",
          description: error instanceof Error ? error.message : "An error occurred.",
        }),
      );
    });
  }, [openInPreferredEditor, panelThreadRef, props.path, resolvedFilePath, workspaceRelativePath]);

  const handleRevealFile = useCallback(() => {
    if (!canRevealOnThisDevice || !window.desktopBridge || !resolvedFilePath) return;
    void window.desktopBridge.revealFile(resolvedFilePath).then(
      (revealed) => {
        if (revealed) return;
        // Reveal answers for THIS computer only. A workspace on a remote host,
        // in WSL, or in a worktree has the file even when this filesystem does
        // not, so the old wording was wrong and the click dead-ended. The panel
        // reads through the environment that owns the file, so try it first.
        if (
          resolveLocalFileFallback({
            hasThreadRef: props.threadRef !== undefined,
            workspaceRelativePath,
          }) === "preview" &&
          props.threadRef &&
          workspaceRelativePath
        ) {
          useRightPanelStore.getState().openFile(panelThreadRef, workspaceRelativePath);
          return;
        }
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Unable to locate file",
            description: "This computer has no file at that path.",
          }),
        );
      },
      (cause) => {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Unable to locate file",
            description: cause instanceof Error ? cause.message : "An error occurred.",
          }),
        );
      },
    );
  }, [
    canRevealOnThisDevice,
    panelThreadRef,
    props.threadRef,
    resolvedFilePath,
    workspaceRelativePath,
  ]);

  const handleCopyPath = useCallback((path: string, label: string) => {
    void navigator.clipboard.writeText(path).then(
      () =>
        toastManager.add({
          type: "success",
          title: `${label} copied`,
          description: path,
        }),
      (cause) =>
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: `Unable to copy ${label.toLowerCase()}`,
            description: cause instanceof Error ? cause.message : "An error occurred.",
          }),
        ),
    );
  }, []);

  const handlePathContextMenu = useCallback(
    async (event: MouseEvent<HTMLAnchorElement>) => {
      event.preventDefault();
      event.stopPropagation();
      const api = readLocalApi();
      if (!api) return;
      const clicked = await api.contextMenu.show(
        [
          ...(workspaceRelativePath ? ([{ id: "preview", label: "Open preview" }] as const) : []),
          { id: "editor", label: "Open in editor" },
          ...(canRevealOnThisDevice
            ? ([
                {
                  id: "reveal",
                  label: revealInFileExplorerLabel(navigator.platform),
                },
              ] as const)
            : []),
          ...(workspaceRelativePath
            ? ([{ id: "copy-relative", label: "Copy relative path" }] as const)
            : []),
          { id: "copy-full", label: "Copy full path" },
        ],
        { x: event.clientX, y: event.clientY },
      );
      if (clicked === "preview" && workspaceRelativePath) {
        useRightPanelStore.getState().openFile(panelThreadRef, workspaceRelativePath, undefined);
      } else if (clicked === "editor") {
        void openInPreferredEditor(resolvedFilePath ?? props.path);
      } else if (clicked === "reveal") {
        handleRevealFile();
      } else if (clicked === "copy-relative" && workspaceRelativePath) {
        handleCopyPath(workspaceRelativePath, "Relative path");
      } else if (clicked === "copy-full") {
        handleCopyPath(props.path, "Full path");
      }
    },
    [
      canRevealOnThisDevice,
      handleCopyPath,
      handleRevealFile,
      openInPreferredEditor,
      props.path,
      panelThreadRef,
      props.threadRef,
      resolvedFilePath,
      workspaceRelativePath,
    ],
  );

  // Nothing readable at the path and no copy kept: show nothing rather than
  // a frame announcing an image that isn't there.
  if (failed) return null;

  return (
    <div
      className="mt-1 ms-7 max-w-xl cursor-default overflow-hidden rounded-lg border border-border bg-background/55"
      aria-label={`Image read preview: ${displayPath}`}
      onClick={stopRowToggle}
      onPointerDown={stopRowToggle}
    >
      {previewSrc !== null ? (
        <button
          type="button"
          className="block h-48 w-full cursor-zoom-in bg-black/10 sm:h-64"
          aria-label={`Open image preview: ${displayPath}`}
          onClick={(event) => {
            event.stopPropagation();
            ctx.onOpenTimelineImage(workLogImageId.file(props.sourceActivityId, props.path), {
              images: [{ src: previewSrc, name: displayPath }],
              index: 0,
            });
          }}
          onPointerDown={stopRowToggle}
        >
          <img
            src={displayAssetThumbnailUrl(previewSrc, "wide")}
            onLoad={rememberDrawnImage}
            alt={displayPath}
            className="block size-full object-contain"
            loading="lazy"
            decoding="async"
            onError={() => markSrcFailed(previewSrc)}
          />
        </button>
      ) : (
        <div className="flex h-48 items-center justify-center text-muted-foreground sm:h-64">
          <LoaderCircleIcon className="size-4 animate-spin" aria-label="Loading image preview" />
        </div>
      )}
      {showingStoredCopy ? (
        <p className="border-t border-border px-2.5 py-1 text-[10px] text-muted-foreground">
          Stored copy — this path holds no readable image now.
        </p>
      ) : null}
      <a
        href={props.path}
        className="block truncate border-t border-border px-2.5 py-1.5 font-mono text-[10px] text-muted-foreground transition-colors hover:bg-accent/20 hover:text-foreground hover:underline"
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          handleOpenFile();
        }}
        onContextMenu={handlePathContextMenu}
      >
        {displayPath}
      </a>
    </div>
  );
}
