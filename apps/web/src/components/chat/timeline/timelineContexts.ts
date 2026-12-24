import type { ProviderMessageCapacityWait } from "@t3tools/client-runtime/state/queued-turn-promotion";
import type { SlotHold } from "@t3tools/client-runtime/state/slot-wait";
import { type TurnFileReference } from "@t3tools/client-runtime/state/turn-file-references";
import {
  type EnvironmentId,
  type MessageId,
  type ScopedThreadRef,
  type ServerProviderSkill,
  type ServerProviderSlashCommand,
  type TurnId,
} from "@t3tools/contracts";
import { createContext, useMemo, useRef, useState, type SyntheticEvent } from "react";
import { type AutomaticMessageKind } from "@t3tools/shared/automaticMessages";
import { deriveTimelineEntries } from "../../../session-logic";
import { type DiffThemeName } from "../../../lib/diffRendering";
import {
  CalendarClockIcon,
  CheckIcon,
  CircleCheckIcon,
  CircleAlertIcon,
  EyeIcon,
  FastForwardIcon,
  GlobeIcon,
  HardDriveIcon,
  HandIcon,
  KeyRoundIcon,
  MessageCircleIcon,
  MessageCircleOffIcon,
  MousePointerClickIcon,
  PackageIcon,
  PlayIcon,
  WrenchIcon,
} from "lucide-react";
import { ExpandedImagePreview } from "../ExpandedImagePreview";
import { type ProposedPlanImplementTarget } from "../ProposedPlanCard";
import type { ProposedPlanStatus } from "@t3tools/shared/proposedPlans";
import {
  applyWorkCardEdges,
  computeStableMessagesTimelineRows,
  type StableMessagesTimelineRowsState,
  type MessagesTimelineRow,
} from "../MessagesTimeline.logic";
import { type UnsentMessage } from "../../../messageDelivery";
import { type TimestampFormat } from "@t3tools/contracts/settings";
import { markDisplayedImage } from "../../../assets/assetUrls";

export type TimelineEntry = ReturnType<typeof deriveTimelineEntries>[number];
export type TimelineMessage = Extract<TimelineEntry, { kind: "message" }>["message"];
export type TimelineWorkEntry = Extract<
  MessagesTimelineRow,
  { kind: "work" }
>["groupedEntries"][number];
export type TimelineRow = MessagesTimelineRow;

export interface TimelineRowSharedState {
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
  /** Scheduled prompts taken back out of the queue; they show no delivery state. */
  withdrawnPromptIds: ReadonlySet<string>;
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
  /** The server holds the newest queued send until its provider has a free slot. */
  deliveryWaitingForCapacity: boolean;
  /** Live queue position and active-slot count while waiting for a free provider slot. */
  deliveryCapacityWait: ProviderMessageCapacityWait | null;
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

export interface TimelineRowActivityState {
  isWorking: boolean;
  sharedModeActive?: boolean;
  compactWorkingStatusLabel?: string | null;
  workingStatusLabel: string | null;
  receivedBy?: string | null;
  slotHold?: SlotHold | null;
  canPromoteCapacityQueue?: boolean;
  isPromotingCapacityQueue?: boolean;
  /** The chat waits to save usage, so asking for it first starts it. */
  capacityQueuePaused?: boolean;
  onPromoteCapacityQueue?: (() => void) | undefined;
  environmentUnreachable: boolean;
  isRevertingCheckpoint: boolean;
  activeTurnInProgress: boolean;
  latestTurnId: TurnId | null;
}

export const TimelineRowCtx = createContext<TimelineRowSharedState>(null!);
export const NO_REPLIES: ReadonlyArray<TimelineMessage> = [];
export const NO_EDITS: ReadonlyArray<TimelineMessage> = [];
export const TimelineRowActivityCtx = createContext<TimelineRowActivityState>(null!);
export const TimelineHighlightedMessageCtx = createContext<MessageId | null>(null);

/** The icon each kind of message Solla wrote for the person carries on its chip. */
export const AUTOMATIC_MESSAGE_CHIP_ICON: Record<AutomaticMessageKind, typeof FastForwardIcon> = {
  "agent-continue": FastForwardIcon,
  resume: FastForwardIcon,
  "artifact-request": PackageIcon,
  "artifact-revision": PackageIcon,
  "browser-tab-cleanup": GlobeIcon,
  "no-slop": EyeIcon,
  perfect: EyeIcon,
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
  "texting-enabled": MessageCircleIcon,
  "texting-disabled": MessageCircleOffIcon,
  "chat-ended": CircleCheckIcon,
  "chat-waiting": MessageCircleIcon,
  "chat-blocked": CircleAlertIcon,
  "response-request-nudge": MessageCircleIcon,
  "solla-tool-update": WrenchIcon,
};
export const EMPTY_TURN_REFERENCES: ReadonlyMap<
  string,
  ReadonlyArray<TurnFileReference>
> = new Map();
export const EMPTY_TIMELINE_SKILLS: ReadonlyArray<
  Pick<ServerProviderSkill, "name" | "displayName">
> = [];
export const EMPTY_TIMELINE_SLASH_COMMANDS: ReadonlyArray<ServerProviderSlashCommand> = [];
// Stable identity: a fresh Set here would rebuild the row context every render.
export const EMPTY_DELIVERED_MESSAGE_IDS: ReadonlySet<string> = new Set<string>();
export const noopSendAgain = (_messageId: MessageId) => {};
export const EMPTY_PROPOSED_PLAN_STATUSES: ReadonlyMap<string, ProposedPlanStatus> = new Map();
export const EMPTY_PROPOSED_PLAN_MARKDOWNS: ReadonlySet<string> = new Set();

export function keyExtractor(item: MessagesTimelineRow) {
  return item.id;
}

export function getItemType(item: MessagesTimelineRow) {
  return item.kind === "message" ? `message:${item.message.role}` : item.kind;
}

export interface TimelinePositionState {
  readonly contentLength?: number;
  readonly scroll?: number;
  readonly scrollLength?: number;
  readonly positionAtIndex?: (index: number) => number | undefined;
  readonly sizeAtIndex?: (index: number) => number | undefined;
}

export function resolveTimelineRowTop(state: TimelinePositionState, rowIndex: number) {
  const top = state.positionAtIndex?.(rowIndex);
  return typeof top === "number" && Number.isFinite(top) ? top : null;
}

export function resolveTimelineRowHeight(state: TimelinePositionState, rowIndex: number) {
  const height = state.sizeAtIndex?.(rowIndex);
  return typeof height === "number" && Number.isFinite(height) ? height : null;
}

/** The previous value for as long as `next` has the same contents. */
export function useSameContents<T>(next: T, same: (previous: T, next: T) => boolean): T {
  const [retained, setRetained] = useState(next);
  if (retained !== next && !same(retained, next)) {
    setRetained(next);
    return next;
  }
  return retained;
}

/** Returns a structurally-shared copy of `rows`: for each row whose content
 *  hasn't changed since last call, the previous object reference is reused. */
export function useStableRows(rows: MessagesTimelineRow[]): MessagesTimelineRow[] {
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

export function formatWorkingTimer(startIso: string, endIso: string): string | null {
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

export function formatWorkingTimerNow(startIso: string): string {
  return formatWorkingTimer(startIso, new Date().toISOString()) ?? "0s";
}

/** Lets the enlarged viewer start from the copy a timeline image already drew. */
export function rememberDrawnImage(event: SyntheticEvent<HTMLImageElement>) {
  const src = event.currentTarget.getAttribute("src");
  if (src) markDisplayedImage(src);
}
