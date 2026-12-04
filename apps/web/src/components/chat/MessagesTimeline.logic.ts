import {
  collectWorkLogImages,
  type WorkLogImage,
} from "@t3tools/client-runtime/state/work-log-images";
import { resolveSettingsUpdates } from "@t3tools/client-runtime/state/settings-updates";
import type { TurnFileReference } from "@t3tools/client-runtime/state/turn-file-references";
import { extractTrailingInterruptedTasksNotice } from "@t3tools/shared/interruptedTasksNotice";
import { parseEditedMessage } from "@t3tools/shared/messageEdit";
import { withoutShownProposedPlanBlocks } from "@t3tools/shared/proposedPlans";
import { SOLLA_TOOLS_UPDATED_ACTIVITY_KIND } from "@t3tools/shared/sollaToolUpdate";
import * as Equal from "effect/Equal";
import {
  formatDuration,
  workEntryIndicatesToolNeutralStatus,
  workLogEntryIsThought,
  workLogEntryIsToolLike,
  type TimelineEntry,
  type WorkLogEntry,
} from "../../session-logic";
import { type ChatMessage, type ProposedPlan, type TurnDiffSummary } from "../../types";
import { findConversationBoundaries } from "../../orchestrator/conversationBoundary";
import {
  type MessageId,
  type OrchestrationLatestTurn,
  type OrchestrationSession,
  type TurnId,
} from "@t3tools/contracts";

export const MAX_VISIBLE_WORK_LOG_ENTRIES = 1;
export const TIMELINE_MINIMAP_ITEM_SPACING = 8;
export const TIMELINE_MINIMAP_MIN_ITEMS = 2;
/**
 * Hover room above the first tick and below the last. The ticks span the rail
 * end to end, so without it the first and last chapters each owned only the
 * half slot inside the rail, as little as 2px on a long thread, and the pointer
 * was off the rail just above or below them.
 */
export const TIMELINE_MINIMAP_EDGE_PADDING = 8;
export const TIMELINE_MINIMAP_MAX_HEIGHT_CSS = "min(240px, max(32px, calc(100dvh - 18rem)))";
export const TIMELINE_CONTENT_MAX_WIDTH = 768;
export const TIMELINE_MINIMAP_PERSISTENT_GUTTER = 48;
export const LOCAL_TIMELINE_DRAW_DISTANCE = 6_000;
// Wider than the 2 000 it shipped at: iOS Safari has no native scroll
// anchoring and ignores programmatic corrections mid-momentum, so every row
// that enters the viewport still unmeasured (estimated at 90px, often really
// hundreds) reads as the view "jumping" while scrolling up. A wider measured
// band trades a few more early image mounts for far fewer in-view
// measurements; still under the desktop distance for the original reason —
// remote threads fetch history over the network.
export const REMOTE_TIMELINE_DRAW_DISTANCE = 4_000;

export function resolveTimelineDrawDistance(hasDesktopBridge: boolean): number {
  return hasDesktopBridge ? LOCAL_TIMELINE_DRAW_DISTANCE : REMOTE_TIMELINE_DRAW_DISTANCE;
}

export interface TimelineEndState {
  readonly isAtEnd?: boolean;
  readonly isNearEnd?: boolean;
}

export function resolveTimelineIsAtEnd(state: TimelineEndState | undefined): boolean | undefined {
  return state?.isNearEnd ?? state?.isAtEnd;
}

/**
 * LegendList's `isNearEnd` is intentionally generous (roughly half a
 * viewport), which is useful for presentation but cannot decide ownership of
 * the scroll position. Returning to live-follow requires the exact signal so
 * an upward gesture that is still inside the near-end band is not mistaken for
 * a deliberate return to the bottom.
 */
export function resolveTimelineIsExactlyAtEnd(
  state: TimelineEndState | undefined,
): boolean | undefined {
  return state?.isAtEnd ?? state?.isNearEnd;
}

export function shouldMaintainTimelineScrollAtEnd(input: {
  readonly hasAnchoredEndSpace: boolean;
  readonly followEnd: boolean;
}): boolean {
  return !input.hasAnchoredEndSpace && input.followEnd;
}

export function resolveTimelineMinimapHeightStyle(itemCount: number): string {
  const naturalHeight = Math.max(1, (itemCount - 1) * TIMELINE_MINIMAP_ITEM_SPACING);
  return `min(${naturalHeight}px, ${TIMELINE_MINIMAP_MAX_HEIGHT_CSS})`;
}

export function resolveTimelineMinimapTopPercent(index: number, itemCount: number): number {
  if (itemCount <= 1) {
    return 0;
  }
  return (Math.max(0, Math.min(index, itemCount - 1)) / (itemCount - 1)) * 100;
}

export function resolveTimelineMinimapIndexFromPointer(input: {
  readonly itemCount: number;
  readonly railTop: number;
  readonly railHeight: number;
  readonly pointerY: number;
}): number | null {
  if (input.itemCount <= 0 || input.railHeight <= 0) {
    return null;
  }
  if (input.itemCount === 1) {
    return 0;
  }

  const progress = Math.max(0, Math.min(1, (input.pointerY - input.railTop) / input.railHeight));
  return Math.max(0, Math.min(input.itemCount - 1, Math.round(progress * (input.itemCount - 1))));
}

export function resolveTimelineMinimapHasPersistentGutter(viewportWidth: number): boolean {
  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0) {
    return false;
  }

  const contentWidth = Math.min(viewportWidth, TIMELINE_CONTENT_MAX_WIDTH);
  const sideGutter = Math.max(0, (viewportWidth - contentWidth) / 2);
  return sideGutter >= TIMELINE_MINIMAP_PERSISTENT_GUTTER;
}

export const TIMELINE_MINIMAP_HIT_STRIP_LEFT = 12;
export const TIMELINE_MINIMAP_HIT_STRIP_MAX_WIDTH = 40;
export const TIMELINE_MINIMAP_EXPANDED_HIT_STRIP_WIDTH = "22rem";

/**
 * The minimap overlays the viewport's left edge while the content column is
 * centered, so the side gutter between them shrinks under browser zoom or a
 * narrow pane. A fixed-width hover strip would then sit on top of the message
 * text and swallow its pointer events. Cap the strip's width so it never
 * extends past the gutter into the content column; 0 disables the strip.
 */
export function resolveTimelineMinimapHitStripWidth(viewportWidth: number): number {
  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0) {
    return 0;
  }

  const contentWidth = Math.min(viewportWidth, TIMELINE_CONTENT_MAX_WIDTH);
  const sideGutter = Math.max(0, (viewportWidth - contentWidth) / 2);
  return Math.max(
    0,
    Math.min(
      TIMELINE_MINIMAP_HIT_STRIP_MAX_WIDTH,
      Math.floor(sideGutter) - TIMELINE_MINIMAP_HIT_STRIP_LEFT,
    ),
  );
}

/**
 * The minimap's hit area, which never grows.
 *
 * This used to widen to {@link TIMELINE_MINIMAP_EXPANDED_HIT_STRIP_WIDTH} while
 * a preview was open, so the pointer could travel into the card and select its
 * text. The cost was severe and outweighed the benefit: the hover region became
 * a 22rem block sitting over the conversation, so it swallowed clicks meant for
 * the transcript, and `onMouseLeave` — the only thing that closes the preview —
 * could not fire until the pointer left that entire block. Moving off the tick
 * row left the card up, covering the chat, until the pointer travelled far
 * enough right to escape.
 *
 * The preview is now non-interactive instead, so leaving the strip closes it
 * immediately and nothing overlays the conversation.
 */
export function resolveTimelineMinimapInteractiveWidth(collapsedWidth: number): number {
  return collapsedWidth;
}

function computeElapsedMs(startIso: string, endIso: string): number | null {
  const start = Date.parse(startIso);
  const end = Date.parse(endIso);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return Math.max(0, end - start);
}

function maxIsoTimestamp(a: string | null, b: string | null): string | null {
  if (a === null) return b;
  if (b === null) return a;
  const aMs = Date.parse(a);
  const bMs = Date.parse(b);
  if (!Number.isFinite(aMs)) return b;
  if (!Number.isFinite(bMs)) return a;
  return bMs > aMs ? b : a;
}

export interface TimelineDurationMessage {
  id: string;
  role: "user" | "assistant" | "system";
  createdAt: string;
  updatedAt: string;
  streaming: boolean;
}

export type TimelineLatestTurn = Pick<
  OrchestrationLatestTurn,
  "turnId" | "state" | "startedAt" | "completedAt"
>;

type MessagesTimelineRowContent =
  | {
      kind: "work";
      id: string;
      createdAt: string;
      groupedEntries: WorkLogEntry[];
    }
  /**
   * The model thinking out loud, drawn in the timeline rather than inside the
   * work group. A thought explains the calls around it, so it has to be
   * readable without opening the disclosure that hides them — and it ends the
   * run of calls it was reasoning about, the way every other provider's
   * reasoning splits a tool-call chain.
   */
  | {
      kind: "thought";
      id: string;
      createdAt: string;
      text: string;
      /** The model's own working, drawn as one line until opened. */
      folded: boolean;
      /** Whether a folded thought is open. */
      expanded: boolean;
    }
  | {
      kind: "work-toggle";
      id: string;
      createdAt: string;
      groupId: string;
      hiddenCount: number;
      images: readonly WorkLogImage[];
      expanded: boolean;
      onlyToolEntries: boolean;
    }
  | {
      kind: "turn-fold";
      id: string;
      createdAt: string;
      /** The turn the row is keyed by: the first of `turnIds`. */
      turnId: TurnId;
      /**
       * Every turn the row stands for. More than one when folded turns with
       * nothing drawn between them were merged; opening the row opens them all.
       */
      turnIds: readonly TurnId[];
      label: string;
      expanded: boolean;
      /** How long the row's turns worked, when known. */
      elapsedMs: number | null;
      /** A plain "Worked for…" fold, which may merge with its neighbours. */
      mergeable: boolean;
    }
  | {
      kind: "message";
      id: string;
      createdAt: string;
      message: ChatMessage;
      durationStart: string;
      showAssistantMeta: boolean;
      showAssistantCopyButton: boolean;
      assistantCopyStreaming: boolean;
      settingsUpdateCompleted?: boolean;
      assistantTurnDiffSummary?: TurnDiffSummary | undefined;
      revertTurnCount?: number | undefined;
    }
  | {
      kind: "proposed-plan";
      id: string;
      createdAt: string;
      proposedPlan: ProposedPlan;
    }
  | {
      kind: "provider-transition";
      id: string;
      createdAt: string;
      label: string;
      detail: string | null;
    }
  | {
      kind: "solla-tool-update";
      id: string;
      createdAt: string;
      label: string;
      toolNames: ReadonlyArray<string>;
      prompt: string;
    }
  /**
   * A long silence, then the user came back. Drawn like a provider transition
   * because it means the same sort of thing: what follows is a fresh start,
   * not a continuation of the line above it.
   */
  | { kind: "conversation-boundary"; id: string; createdAt: string }
  | { kind: "working"; id: string; createdAt: string | null };

/**
 * Every row also carries which edges of its assistant-turn box it draws (see
 * {@link applyWorkCardEdges}); undefined means the row sits outside any box.
 */
export type MessagesTimelineRow = MessagesTimelineRowContent & {
  readonly cardEdge?: WorkCardEdge | undefined;
};

function isProviderTransitionWorkEntry(entry: WorkLogEntry): boolean {
  return (
    entry.sourceActivityKind === "provider.handoff.completed" ||
    entry.sourceActivityKind === "thread.settings.applied"
  );
}

function isSollaToolUpdateWorkEntry(entry: WorkLogEntry): boolean {
  return (
    entry.sourceActivityKind === SOLLA_TOOLS_UPDATED_ACTIVITY_KIND &&
    entry.sollaToolUpdate !== undefined
  );
}

export interface StableMessagesTimelineRowsState {
  byId: Map<string, MessagesTimelineRow>;
  result: MessagesTimelineRow[];
}

export function computeMessageDurationStart(
  messages: ReadonlyArray<TimelineDurationMessage>,
): Map<string, string> {
  const result = new Map<string, string>();
  let lastBoundary: string | null = null;

  for (const message of messages) {
    if (message.role === "user") {
      lastBoundary = message.createdAt;
    }
    result.set(message.id, lastBoundary ?? message.createdAt);
    if (message.role === "assistant" && !message.streaming) {
      lastBoundary = message.updatedAt;
    }
  }

  return result;
}

export function normalizeCompactToolLabel(value: string): string {
  return value.replace(/\s+(?:complete|completed)\s*$/i, "").trim();
}

export function resolveAssistantMessageCopyState({
  text,
  showCopyButton,
  streaming,
  shownPlanMarkdowns,
}: {
  text: string | null;
  showCopyButton: boolean;
  streaming: boolean;
  shownPlanMarkdowns?: ReadonlySet<string>;
}) {
  const visibleText = visibleAssistantMessageText(text, shownPlanMarkdowns);
  const hasText = visibleText.length > 0;
  return {
    text: hasText ? visibleText : null,
    visible: showCopyButton && hasText && !streaming,
  };
}

const NO_SHOWN_PLAN_MARKDOWNS: ReadonlySet<string> = new Set();

/**
 * Grok often opens a turn with `"\\n"` chunks. Those must not draw a card. Nor
 * may a `<proposed_plan>` block whose plan card already shows it.
 */
export function visibleAssistantMessageText(
  text: string | null | undefined,
  shownPlanMarkdowns: ReadonlySet<string> = NO_SHOWN_PLAN_MARKDOWNS,
): string {
  return withoutShownProposedPlanBlocks(text ?? "", shownPlanMarkdowns)
    .replace(/^\s+|\s+$/g, "")
    .replace(/\n{3,}/g, "\n\n");
}

export function assistantMessageHasVisibleBody(
  message: Pick<ChatMessage, "text" | "attachments">,
  shownPlanMarkdowns: ReadonlySet<string> = NO_SHOWN_PLAN_MARKDOWNS,
): boolean {
  if ((message.attachments?.length ?? 0) > 0) return true;
  // Trimming leaves something exactly when a non-space character exists, so
  // test for one instead of building the visible text of every reply.
  return /\S/.test(withoutShownProposedPlanBlocks(message.text ?? "", shownPlanMarkdowns));
}

/**
 * Identify the one assistant message that can safely offer a same-thread
 * resume. The server projection owns this decision: a stopped provider
 * session settles an actively running turn as `incomplete`, while a clean
 * provider completion is `completed`. Do not infer incompleteness from a stale
 * per-message streaming bit after the turn itself has completed.
 */
export function deriveResumableAssistantMessageId(input: {
  messages: ReadonlyArray<ChatMessage>;
  latestTurn: OrchestrationLatestTurn | null;
  session: Pick<OrchestrationSession, "status" | "activeTurnId"> | null;
}): MessageId | null {
  const { latestTurn, session } = input;
  if (!latestTurn || !session || latestTurn.state === "running" || latestTurn.state === "error") {
    return null;
  }
  if (session.status === "running" || session.status === "starting" || session.activeTurnId) {
    return null;
  }
  if (latestTurn.state === "interrupted") {
    return null;
  }

  const candidate =
    (latestTurn.assistantMessageId
      ? input.messages.find(
          (message) =>
            message.id === latestTurn.assistantMessageId &&
            message.role === "assistant" &&
            message.turnId === latestTurn.turnId,
        )
      : undefined) ??
    input.messages.findLast(
      (message) => message.role === "assistant" && message.turnId === latestTurn.turnId,
    );
  if (!candidate) {
    return null;
  }

  const candidateIndex = input.messages.lastIndexOf(candidate);
  if (
    candidateIndex < 0 ||
    input.messages.slice(candidateIndex + 1).some((message) => message.role === "user")
  ) {
    return null;
  }

  return latestTurn.state === "incomplete" ? candidate.id : null;
}

/**
 * Identify a terminal runtime-error row that can safely start a fresh
 * continuation turn. The error must be the final visible timeline entry, and
 * both the projected turn and provider session must agree that no work is
 * still running.
 */
export function deriveResumableRuntimeErrorActivityId(input: {
  timelineEntries: ReadonlyArray<TimelineEntry>;
  latestTurn: OrchestrationLatestTurn | null;
  session: Pick<OrchestrationSession, "status" | "activeTurnId"> | null;
}): string | null {
  const { latestTurn, session } = input;
  if (!latestTurn || latestTurn.state !== "error") {
    return null;
  }
  if (session?.status === "running" || session?.status === "starting" || session?.activeTurnId) {
    return null;
  }

  const lastEntry = input.timelineEntries.at(-1);
  if (
    lastEntry?.kind !== "work" ||
    lastEntry.entry.sourceActivityKind !== "runtime.error" ||
    (lastEntry.entry.turnId !== null &&
      lastEntry.entry.turnId !== undefined &&
      lastEntry.entry.turnId !== latestTurn.turnId)
  ) {
    return null;
  }

  return lastEntry.entry.id;
}

function deriveTerminalAssistantMessageIds(timelineEntries: ReadonlyArray<TimelineEntry>) {
  const lastAssistantMessageIdByResponseKey = new Map<string, string>();
  let nullTurnResponseIndex = 0;

  for (const timelineEntry of timelineEntries) {
    if (timelineEntry.kind !== "message") {
      continue;
    }
    const { message } = timelineEntry;
    if (message.role === "user") {
      nullTurnResponseIndex += 1;
      continue;
    }
    if (message.role !== "assistant") {
      continue;
    }

    const responseKey = message.turnId
      ? `turn:${message.turnId}`
      : `unkeyed:${nullTurnResponseIndex}`;
    lastAssistantMessageIdByResponseKey.set(responseKey, message.id);
  }

  return new Set(lastAssistantMessageIdByResponseKey.values());
}

interface TurnFold {
  turnId: TurnId;
  anchorEntryId: string;
  createdAt: string;
  hiddenEntryIds: ReadonlySet<string>;
  label: string;
  elapsedMs: number | null;
  /** Its label is the plain "Worked for…", not one that says how the turn ended. */
  plain: boolean;
}

const workedLabel = (elapsedMs: number | null) =>
  elapsedMs !== null ? `Worked for ${formatDuration(elapsedMs)}` : "Worked";

/**
 * Folded turns with nothing drawn between them read as one row: three turns
 * that each left only a "Worked for…" line are one stretch of work to the
 * person reading, not three — both when folded and when expanded together.
 * Only plain folds merge; one that says the person stopped it, or that it
 * ended unexpectedly, keeps its own line. The merged row keeps the first
 * turn's id, so it stays the same row as turns join it.
 */
function mergeAdjacentTurnFolds(
  rows: MessagesTimelineRow[],
  foldOwnersByRowId: ReadonlyMap<string, ReadonlySet<TurnId>>,
): MessagesTimelineRow[] {
  const merged: MessagesTimelineRow[] = [];
  let activeExpandedFoldIndex: number | null = null;
  let activeExpandedTurnIds = new Set<TurnId>();
  for (const row of rows) {
    const previous = merged.at(-1);
    if (
      row.kind === "turn-fold" &&
      previous?.kind === "turn-fold" &&
      row.mergeable &&
      previous.mergeable &&
      !row.expanded &&
      !previous.expanded
    ) {
      const elapsedMs =
        previous.elapsedMs !== null && row.elapsedMs !== null
          ? previous.elapsedMs + row.elapsedMs
          : null;
      merged[merged.length - 1] = {
        ...previous,
        turnIds: [...previous.turnIds, ...row.turnIds],
        elapsedMs,
        label: workedLabel(elapsedMs),
      };
      activeExpandedFoldIndex = null;
      activeExpandedTurnIds.clear();
      continue;
    }
    if (row.kind === "turn-fold" && row.mergeable && row.expanded) {
      if (activeExpandedFoldIndex !== null) {
        const anchor = merged[activeExpandedFoldIndex];
        if (anchor?.kind === "turn-fold" && anchor.mergeable && anchor.expanded) {
          const elapsedMs =
            anchor.elapsedMs !== null && row.elapsedMs !== null
              ? anchor.elapsedMs + row.elapsedMs
              : null;
          for (const turnId of row.turnIds) {
            activeExpandedTurnIds.add(turnId);
          }
          merged[activeExpandedFoldIndex] = {
            ...anchor,
            turnIds: [...anchor.turnIds, ...row.turnIds],
            elapsedMs,
            label: workedLabel(elapsedMs),
          };
          continue;
        }
      }
      activeExpandedFoldIndex = merged.length;
      activeExpandedTurnIds = new Set(row.turnIds);
      merged.push(row);
      continue;
    }
    if (activeExpandedFoldIndex !== null) {
      const owners = foldOwnersByRowId.get(row.id);
      const ownedByActiveExpandedFold =
        owners !== undefined &&
        owners.size > 0 &&
        [...owners].every((turnId) => activeExpandedTurnIds.has(turnId));
      if (!ownedByActiveExpandedFold) {
        activeExpandedFoldIndex = null;
        activeExpandedTurnIds.clear();
      }
    }
    merged.push(row);
  }
  return merged;
}

/**
 * The session's running turn is authoritative when latestTurn briefly lags or
 * regresses behind it. Otherwise, the latest turn counts as unsettled while it
 * is still running (or has not recorded a completion). This is primarily
 * keyed on turn lifecycle rather than transient working state: right after the
 * user sends a message, the previous turn is still the "active" one until the
 * server creates the new turn, and folding must not flicker through that window.
 *
 * Lifecycle alone is not sufficient, though: agent-mode continuations settle
 * each provider turn before the server issues the auto-resume turn. While a
 * continuation is pending, a settled latest turn must keep its fold open —
 * otherwise the timeline collapses into "Worked for …" and re-expands on every
 * continuation boundary. Generic isWorking must NOT be used here: right after
 * a user follow-up send, isWorking is true while the previous turn is settled,
 * and that fold has to stay closed.
 */
function deriveUnsettledTurnId(
  latestTurn: TimelineLatestTurn | null,
  runningTurnId: TurnId | null,
  pendingContinuation: boolean,
): TurnId | null {
  if (runningTurnId !== null) {
    return runningTurnId;
  }
  if (!latestTurn) {
    return null;
  }
  const isSettled = latestTurn.completedAt !== null && latestTurn.state !== "running";
  if (!isSettled) {
    return latestTurn.turnId;
  }
  return pendingContinuation ? latestTurn.turnId : null;
}

/**
 * Markers that record what the person did to the queue or the turn. They
 * decide a fold's label and whether it stays open, but draw no row: the
 * label, and the person's own message right below, already say it, and a
 * line per send or cancel was reported as clutter (2026-11-19).
 */
const WORK_LOG_MARKER_KINDS: ReadonlySet<string> = new Set([
  "turn.follow-up",
  "queue.message-send-now",
  "queue.message-removed",
]);

/** Whether a turn ended because the person's own message took its place. */
function endedForThePersonsMessage(entries: ReadonlyArray<TimelineEntry>): boolean {
  return entries.some(
    (entry) =>
      entry.kind === "work" &&
      (entry.entry.sourceActivityKind === "turn.follow-up" ||
        entry.entry.sourceActivityKind === "queue.message-send-now"),
  );
}

/**
 * Settled turns fold their commentary and tool activity behind a
 * "Worked for ..." row anchored at the turn's first foldable entry; the
 * terminal assistant message or terminal runtime error stays visible below
 * the fold.
 */
function deriveTurnFolds(input: {
  timelineEntries: ReadonlyArray<TimelineEntry>;
  terminalAssistantMessageIds: ReadonlySet<string>;
  latestTurn: TimelineLatestTurn | null;
  unsettledTurnId: TurnId | null;
  /** The thread is working, or about to: a turn is running or a send is being started. */
  threadIsWorking: boolean;
}): ReadonlyMap<string, TurnFold> {
  interface TurnGroup {
    entries: Array<TimelineEntry>;
    terminalEntry: Extract<TimelineEntry, { kind: "message" }> | null;
    terminalRuntimeErrorEntry: Extract<TimelineEntry, { kind: "work" }> | null;
    hasStreamingMessage: boolean;
    /**
     * The user message that kicked the turn off. Entry timestamps alone
     * undercount the duration (the first entry appears only once the
     * provider starts producing output), and a turn cut short by a steer may
     * hold a single instantaneous commentary message.
     */
    startBoundary: string | null;
  }
  const groupsByTurnId = new Map<TurnId, TurnGroup>();

  let pendingUserBoundary: string | null = null;
  for (const entry of input.timelineEntries) {
    if (entry.kind === "message" && entry.message.role === "user") {
      pendingUserBoundary = entry.message.createdAt;
      continue;
    }
    const turnId =
      entry.kind === "message" && entry.message.role === "assistant"
        ? (entry.message.turnId ?? null)
        : entry.kind === "work"
          ? isProviderTransitionWorkEntry(entry.entry) || isSollaToolUpdateWorkEntry(entry.entry)
            ? null
            : (entry.entry.turnId ?? null)
          : null;
    if (!turnId) {
      continue;
    }
    let group = groupsByTurnId.get(turnId);
    if (!group) {
      group = {
        entries: [],
        terminalEntry: null,
        terminalRuntimeErrorEntry: null,
        hasStreamingMessage: false,
        // Each user boundary starts at most one turn; a second turn after the
        // same user message (e.g. a steer-superseded continuation) falls back
        // to its own first entry.
        startBoundary: pendingUserBoundary,
      };
      pendingUserBoundary = null;
      groupsByTurnId.set(turnId, group);
    }
    group.entries.push(entry);
    if (entry.kind === "message") {
      if (input.terminalAssistantMessageIds.has(entry.message.id)) {
        group.terminalEntry = entry;
      }
      if (entry.message.streaming) {
        group.hasStreamingMessage = true;
      }
    } else if (entry.kind === "work" && entry.entry.sourceActivityKind === "runtime.error") {
      group.terminalRuntimeErrorEntry = entry;
    }
  }

  // A turn the person cut short to say something (a follow-up to a provider
  // that can't be steered, or Send now) is still the work they are watching:
  // the next turn carries straight on from it. Folding it the moment the
  // message goes out hid everything on screen behind "Continued with your
  // follow-up" (reported 2026-11-19). It stays open until the work that
  // replaced it settles, and then folds like any other turn. Derived from the
  // timeline rather than remembered, so a reload or a second device agrees.
  const openForReplacementTurnIds = new Set<TurnId>();
  if (input.threadIsWorking || input.unsettledTurnId !== null) {
    const turnIds = [...groupsByTurnId.keys()];
    for (let index = turnIds.length - 1; index >= 0; index -= 1) {
      const turnId = turnIds[index]!;
      if (turnId === input.unsettledTurnId) {
        continue;
      }
      if (!endedForThePersonsMessage(groupsByTurnId.get(turnId)!.entries)) {
        break;
      }
      openForReplacementTurnIds.add(turnId);
    }
  }

  const foldsByAnchorEntryId = new Map<string, TurnFold>();
  for (const [turnId, group] of groupsByTurnId) {
    if (turnId === input.unsettledTurnId || openForReplacementTurnIds.has(turnId)) {
      continue;
    }
    if (group.hasStreamingMessage) {
      continue;
    }
    const hiddenEntryIds = new Set<string>();
    for (const entry of group.entries) {
      if (
        entry.id !== group.terminalEntry?.id &&
        entry.id !== group.terminalRuntimeErrorEntry?.id
      ) {
        hiddenEntryIds.add(entry.id);
      }
    }
    // A fold exists to compress a run of work; a single entry is shorter than
    // the "Worked for 1ms" row that would hide it, so it stays inline.
    if (hiddenEntryIds.size <= 1) {
      continue;
    }

    const firstEntry = group.entries[0];
    const lastEntry = group.entries.at(-1);
    if (!firstEntry || !lastEntry) {
      continue;
    }

    const isLatestInterruptedTurn =
      input.latestTurn?.turnId === turnId && input.latestTurn.state === "interrupted";
    const isLatestIncompleteTurn =
      input.latestTurn?.turnId === turnId && input.latestTurn.state === "incomplete";
    // A turn cut short by a steer leaves trailing work entries behind its
    // terminal message — take whichever ended last.
    const lastEntryEnd =
      lastEntry.kind === "message" ? lastEntry.message.updatedAt : lastEntry.createdAt;
    const elapsedMs =
      input.latestTurn?.turnId === turnId &&
      input.latestTurn.startedAt &&
      input.latestTurn.completedAt
        ? computeElapsedMs(input.latestTurn.startedAt, input.latestTurn.completedAt)
        : computeElapsedMs(
            group.startBoundary ?? firstEntry.createdAt,
            maxIsoTimestamp(group.terminalEntry?.message.updatedAt ?? null, lastEntryEnd) ??
              lastEntryEnd,
          );
    const duration = elapsedMs !== null ? formatDuration(elapsedMs) : null;
    const continuedWithFollowUp = group.entries.some(
      (entry) => entry.kind === "work" && entry.entry.sourceActivityKind === "turn.follow-up",
    );
    const pausedForQueuedMessage = group.entries.some(
      (entry) =>
        entry.kind === "work" && entry.entry.sourceActivityKind === "queue.message-send-now",
    );
    const label = continuedWithFollowUp
      ? duration
        ? `Continued with your follow-up after ${duration}`
        : "Continued with your follow-up"
      : pausedForQueuedMessage
        ? duration
          ? `Paused for your queued message after ${duration}`
          : "Paused for your queued message"
        : isLatestInterruptedTurn
          ? duration
            ? `You stopped after ${duration}`
            : "You stopped this response"
          : isLatestIncompleteTurn
            ? duration
              ? `Response ended unexpectedly after ${duration}`
              : "Response ended unexpectedly"
            : workedLabel(elapsedMs);

    foldsByAnchorEntryId.set(firstEntry.id, {
      turnId,
      anchorEntryId: firstEntry.id,
      createdAt: firstEntry.createdAt,
      hiddenEntryIds,
      label,
      elapsedMs,
      plain:
        !continuedWithFollowUp &&
        !pausedForQueuedMessage &&
        !isLatestInterruptedTurn &&
        !isLatestIncompleteTurn,
    });
  }
  return foldsByAnchorEntryId;
}

const EMPTY_BOUNDARIES: ReadonlySet<number> = new Set();

export function deriveMessagesTimelineRows(input: {
  timelineEntries: ReadonlyArray<TimelineEntry>;
  latestTurn?: TimelineLatestTurn | null;
  runningTurnId?: TurnId | null;
  expandedTurnIds?: ReadonlySet<TurnId>;
  expandedWorkGroupIds?: ReadonlySet<string>;
  /** Folded thoughts the person opened, by row id. */
  expandedThoughtIds?: ReadonlySet<string>;
  isWorking: boolean;
  /** Agent/startup auto-resume gap: turn settled but a continuation will start. */
  pendingContinuation?: boolean;
  activeTurnStartedAt: string | null;
  turnDiffSummaryByAssistantMessageId: ReadonlyMap<MessageId, TurnDiffSummary>;
  revertTurnCountByUserMessageId: ReadonlyMap<MessageId, number>;
  /**
   * Draw a separator where a new conversation begins. Off by default, and only
   * ever on for the orchestrator.
   *
   * The orchestrator has one permanent thread that every conversation the user
   * has ever had with it shares, so without a separator its transcript reads as
   * one endless exchange. An ordinary thread is already scoped to one piece of
   * work — a half-hour pause in it is someone coming back to the same task, not
   * starting a new conversation, and marking it is noise.
   */
  showConversationBoundaries?: boolean;
}): MessagesTimelineRow[] {
  const nextRows: MessagesTimelineRow[] = [];
  // A message that only carried a plan the plan card now shows draws nothing.
  const shownPlanMarkdowns = new Set(
    input.timelineEntries.flatMap((entry) =>
      entry.kind === "proposed-plan" ? [entry.proposedPlan.planMarkdown.trim()] : [],
    ),
  );
  const settingsUpdates = resolveSettingsUpdates(
    input.timelineEntries.flatMap((entry) => (entry.kind === "message" ? [entry.message] : [])),
    input.timelineEntries.flatMap((entry) =>
      entry.kind === "work"
        ? [
            {
              id: entry.entry.id,
              kind: entry.entry.sourceActivityKind,
              createdAt: entry.createdAt,
              turnId: entry.entry.turnId,
            },
          ]
        : [],
    ),
  );
  const durationStartByMessageId = computeMessageDurationStart(
    input.timelineEntries.flatMap((entry) => (entry.kind === "message" ? [entry.message] : [])),
  );
  const terminalAssistantMessageIds = deriveTerminalAssistantMessageIds(input.timelineEntries);
  const unsettledTurnId = deriveUnsettledTurnId(
    input.latestTurn ?? null,
    input.runningTurnId ?? null,
    input.pendingContinuation ?? false,
  );
  const foldsByAnchorEntryId = deriveTurnFolds({
    timelineEntries: input.timelineEntries,
    terminalAssistantMessageIds,
    latestTurn: input.latestTurn ?? null,
    unsettledTurnId,
    threadIsWorking: input.isWorking,
  });
  const collapsedEntryIds = new Set<string>();
  const foldOwnerByEntryId = new Map<string, TurnId>();
  for (const fold of foldsByAnchorEntryId.values()) {
    for (const entryId of fold.hiddenEntryIds) {
      foldOwnerByEntryId.set(entryId, fold.turnId);
      if (!input.expandedTurnIds?.has(fold.turnId)) {
        collapsedEntryIds.add(entryId);
      }
    }
  }
  const foldOwnersByRowId = new Map<string, ReadonlySet<TurnId>>();
  const collectWorkFoldOwners = (
    entries: ReadonlyArray<Extract<TimelineEntry, { kind: "work" }>>,
  ): ReadonlySet<TurnId> | null => {
    const owners = new Set<TurnId>();
    for (const item of entries) {
      const owner = foldOwnerByEntryId.get(item.id);
      if (!owner) {
        return null;
      }
      owners.add(owner);
    }
    return owners.size > 0 ? owners : null;
  };

  // Only a user's message may open a conversation. Keying off any entry would
  // split a turn in half whenever an agent worked quietly for longer than the
  // gap, which is ordinary behaviour here rather than a new sitting.
  const conversationBoundaryIndexes =
    input.showConversationBoundaries === true
      ? findConversationBoundaries(input.timelineEntries, {
          opensConversation: (entry) => entry.kind === "message" && entry.message.role === "user",
        })
      : EMPTY_BOUNDARIES;

  for (let index = 0; index < input.timelineEntries.length; index += 1) {
    const timelineEntry = input.timelineEntries[index];
    if (!timelineEntry) {
      continue;
    }

    // Above the fold header, so the separator stays outside the turn it opens.
    // Suppressed for a collapsed entry that is not itself a fold anchor: the
    // separator would be pointing at something the user cannot see.
    if (
      conversationBoundaryIndexes.has(index) &&
      (foldsByAnchorEntryId.has(timelineEntry.id) || !collapsedEntryIds.has(timelineEntry.id))
    ) {
      nextRows.push({
        kind: "conversation-boundary",
        id: `conversation-boundary:${timelineEntry.id}`,
        createdAt: timelineEntry.createdAt,
      });
    }

    const turnFold = foldsByAnchorEntryId.get(timelineEntry.id);
    if (turnFold) {
      nextRows.push({
        kind: "turn-fold",
        id: `turn-fold:${turnFold.turnId}`,
        createdAt: turnFold.createdAt,
        turnId: turnFold.turnId,
        turnIds: [turnFold.turnId],
        label: turnFold.label,
        expanded: input.expandedTurnIds?.has(turnFold.turnId) ?? false,
        elapsedMs: turnFold.elapsedMs,
        mergeable: turnFold.plain,
      });
    }

    if (collapsedEntryIds.has(timelineEntry.id)) {
      continue;
    }

    if (timelineEntry.kind === "work") {
      if (settingsUpdates.matchedActivityIds.has(timelineEntry.entry.id)) continue;
      if (isProviderTransitionWorkEntry(timelineEntry.entry)) {
        nextRows.push({
          kind: "provider-transition",
          id: timelineEntry.id,
          createdAt: timelineEntry.createdAt,
          label: timelineEntry.entry.label,
          detail: timelineEntry.entry.detail ?? null,
        });
        continue;
      }
      if (isSollaToolUpdateWorkEntry(timelineEntry.entry)) {
        const update = timelineEntry.entry.sollaToolUpdate!;
        nextRows.push({
          kind: "solla-tool-update",
          id: timelineEntry.id,
          createdAt: timelineEntry.createdAt,
          label: update.label,
          toolNames: update.toolNames,
          prompt: update.prompt,
        });
        continue;
      }
      if (workLogEntryIsThought(timelineEntry.entry)) {
        const thoughtText = (timelineEntry.entry.detail ?? "").trim();
        if (thoughtText.length === 0) {
          continue;
        }
        const folded = timelineEntry.entry.folded === true;
        const thoughtOwner = foldOwnerByEntryId.get(timelineEntry.id);
        if (thoughtOwner) {
          foldOwnersByRowId.set(timelineEntry.id, new Set([thoughtOwner]));
        }
        nextRows.push({
          kind: "thought",
          id: timelineEntry.id,
          createdAt: timelineEntry.createdAt,
          text: thoughtText,
          folded,
          expanded: folded && (input.expandedThoughtIds?.has(timelineEntry.id) ?? false),
        });
        continue;
      }
      const groupedTimelineEntries: Array<Extract<TimelineEntry, { kind: "work" }>> = [
        timelineEntry,
      ];
      let cursor = index + 1;
      while (cursor < input.timelineEntries.length) {
        const nextEntry = input.timelineEntries[cursor];
        if (
          !nextEntry ||
          nextEntry.kind !== "work" ||
          isProviderTransitionWorkEntry(nextEntry.entry) ||
          isSollaToolUpdateWorkEntry(nextEntry.entry) ||
          workLogEntryIsThought(nextEntry.entry) ||
          collapsedEntryIds.has(nextEntry.id) ||
          foldsByAnchorEntryId.has(nextEntry.id)
        ) {
          break;
        }
        if (!settingsUpdates.matchedActivityIds.has(nextEntry.entry.id)) {
          groupedTimelineEntries.push(nextEntry);
        }
        cursor += 1;
      }
      const visibleGroupedTimelineEntries = groupedTimelineEntries.filter(
        (item) =>
          !workEntryIndicatesToolNeutralStatus(item.entry) &&
          !(
            item.entry.sourceActivityKind !== undefined &&
            WORK_LOG_MARKER_KINDS.has(item.entry.sourceActivityKind)
          ),
      );
      if (visibleGroupedTimelineEntries.length > 0) {
        const visibleGroupedEntries = visibleGroupedTimelineEntries.map((item) => item.entry);
        if (visibleGroupedTimelineEntries.length <= MAX_VISIBLE_WORK_LOG_ENTRIES) {
          const groupOwners = collectWorkFoldOwners(visibleGroupedTimelineEntries);
          if (groupOwners) {
            foldOwnersByRowId.set(timelineEntry.id, groupOwners);
          }
          nextRows.push({
            kind: "work",
            id: timelineEntry.id,
            createdAt: timelineEntry.createdAt,
            groupedEntries: visibleGroupedEntries,
          });
        } else {
          const groupId = `work-group:${timelineEntry.id}`;
          const expanded = input.expandedWorkGroupIds?.has(groupId) ?? false;
          const hiddenTimelineEntries = visibleGroupedTimelineEntries.slice(
            0,
            -MAX_VISIBLE_WORK_LOG_ENTRIES,
          );
          const visibleTimelineEntries = visibleGroupedTimelineEntries.slice(
            -MAX_VISIBLE_WORK_LOG_ENTRIES,
          );
          const renderedTimelineEntries = expanded
            ? [...hiddenTimelineEntries, ...visibleTimelineEntries]
            : visibleTimelineEntries;
          const hiddenEntries = hiddenTimelineEntries.map((item) => item.entry);
          const groupIsAllTools = visibleGroupedEntries.every((entry) =>
            workLogEntryIsToolLike(entry),
          );

          // The earlier calls come first, so the group reads in order: what
          // was hidden (and the images it viewed), then the newest calls.
          const toggleId = `work-toggle:${timelineEntry.id}`;
          const groupOwners = collectWorkFoldOwners(visibleGroupedTimelineEntries);
          if (groupOwners) {
            foldOwnersByRowId.set(toggleId, groupOwners);
          }
          nextRows.push({
            kind: "work-toggle",
            id: toggleId,
            createdAt: timelineEntry.createdAt,
            groupId,
            hiddenCount: hiddenEntries.length,
            images: collectWorkLogImages(hiddenEntries),
            expanded,
            onlyToolEntries: groupIsAllTools,
          });

          for (const item of renderedTimelineEntries) {
            const owner = foldOwnerByEntryId.get(item.id);
            if (owner) {
              foldOwnersByRowId.set(item.entry.id, new Set([owner]));
            }
            nextRows.push({
              kind: "work",
              id: item.entry.id,
              createdAt: item.entry.createdAt,
              groupedEntries: [item.entry],
            });
          }
        }
      }
      index = cursor - 1;
      continue;
    }

    if (timelineEntry.kind === "proposed-plan") {
      nextRows.push({
        kind: "proposed-plan",
        id: timelineEntry.id,
        createdAt: timelineEntry.createdAt,
        proposedPlan: timelineEntry.proposedPlan,
      });
      continue;
    }

    if (
      timelineEntry.message.role === "assistant" &&
      !assistantMessageHasVisibleBody(timelineEntry.message, shownPlanMarkdowns)
    ) {
      continue;
    }

    const assistantTurnStillInProgress =
      timelineEntry.message.role === "assistant" &&
      unsettledTurnId !== null &&
      timelineEntry.message.turnId === unsettledTurnId;

    const durationStart =
      durationStartByMessageId.get(timelineEntry.message.id) ?? timelineEntry.message.createdAt;

    // While the turn is still running, the latest assistant message is only
    // provisionally terminal — withhold the metadata row until the turn
    // settles so commentary doesn't flash timestamps mid-work.
    const showAssistantMeta =
      timelineEntry.message.role === "assistant" &&
      terminalAssistantMessageIds.has(timelineEntry.message.id) &&
      !assistantTurnStillInProgress;

    const messageOwner = foldOwnerByEntryId.get(timelineEntry.id);
    if (messageOwner) {
      foldOwnersByRowId.set(timelineEntry.id, new Set([messageOwner]));
    }

    nextRows.push({
      kind: "message",
      id: timelineEntry.id,
      createdAt: timelineEntry.createdAt,
      message: timelineEntry.message,
      ...(settingsUpdates.updates.has(timelineEntry.message.id)
        ? {
            settingsUpdateCompleted: settingsUpdates.updates.get(timelineEntry.message.id)!
              .completed,
          }
        : {}),
      durationStart,
      showAssistantMeta,
      showAssistantCopyButton: showAssistantMeta,
      assistantCopyStreaming: timelineEntry.message.streaming || assistantTurnStillInProgress,
      assistantTurnDiffSummary:
        timelineEntry.message.role === "assistant" && !assistantTurnStillInProgress
          ? input.turnDiffSummaryByAssistantMessageId.get(timelineEntry.message.id)
          : undefined,
      revertTurnCount:
        timelineEntry.message.role === "user"
          ? input.revertTurnCountByUserMessageId.get(timelineEntry.message.id)
          : undefined,
    });
  }

  if (input.isWorking) {
    nextRows.push({
      kind: "working",
      id: "working-indicator-row",
      createdAt: input.activeTurnStartedAt,
    });
  }

  return mergeAdjacentTurnFolds(nextRows, foldOwnersByRowId);
}

/** Whether two sets hold the same values in the same order. */
export function sameSetContents<T>(a: ReadonlySet<T>, b: ReadonlySet<T>): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  const others = b.values();
  for (const value of a) {
    if (others.next().value !== value) return false;
  }
  return true;
}

/** Whether two turn file reference maps list the same files, in the same order. */
export function sameTurnFileReferences(
  a: ReadonlyMap<string, ReadonlyArray<TurnFileReference>>,
  b: ReadonlyMap<string, ReadonlyArray<TurnFileReference>>,
): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  const others = b.entries();
  for (const [turnId, references] of a) {
    const other = others.next();
    if (other.done === true) return false;
    const [otherTurnId, otherReferences] = other.value;
    if (otherTurnId !== turnId || otherReferences.length !== references.length) return false;
    for (let index = 0; index < references.length; index += 1) {
      const reference = references[index]!;
      const otherReference = otherReferences[index]!;
      if (
        reference !== otherReference &&
        (reference.path !== otherReference.path ||
          reference.name !== otherReference.name ||
          reference.kind !== otherReference.kind ||
          reference.sourceMessageId !== otherReference.sourceMessageId ||
          reference.sourceActivityId !== otherReference.sourceActivityId)
      ) {
        return false;
      }
    }
  }
  return true;
}

export interface TimelineMinimapItem {
  readonly id: string;
  readonly rowIndex: number;
  readonly userText: string | null;
  readonly assistantText: string | null;
}

// Messages are immutable and the minimap is rebuilt on every streamed update;
// each message's preview is computed once rather than once per update.
const minimapUserPreviewByMessage = new WeakMap<ChatMessage, string | null>();
const minimapAssistantPreviewByMessage = new WeakMap<ChatMessage, string | null>();

/** One minimap item per user message, previewing it and the turn's final reply. */
export function deriveTimelineMinimapItems(
  rows: ReadonlyArray<MessagesTimelineRow>,
): TimelineMinimapItem[] {
  const items: TimelineMinimapItem[] = [];
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    if (row?.kind !== "message" || row.message.role !== "user") {
      continue;
    }
    const finalAssistantMessage = resolveFinalAssistantMessageForTurn(rows, index);
    items.push({
      id: row.id,
      rowIndex: index,
      userText: minimapUserPreview(row.message),
      assistantText:
        finalAssistantMessage === null ? null : minimapAssistantPreview(finalAssistantMessage),
    });
  }
  return items;
}

function minimapUserPreview(message: ChatMessage): string | null {
  let preview = minimapUserPreviewByMessage.get(message);
  if (preview === undefined) {
    const parsedEdit = parseEditedMessage(message);
    preview = compactMinimapPreview(
      parsedEdit !== null
        ? `Edited: ${parsedEdit.editedText}`
        : extractTrailingInterruptedTasksNotice(message.text).promptText,
    );
    minimapUserPreviewByMessage.set(message, preview);
  }
  return preview;
}

function minimapAssistantPreview(message: ChatMessage): string | null {
  let preview = minimapAssistantPreviewByMessage.get(message);
  if (preview === undefined) {
    preview = compactMinimapPreview(message.text ?? null);
    minimapAssistantPreviewByMessage.set(message, preview);
  }
  return preview;
}

function resolveFinalAssistantMessageForTurn(
  rows: ReadonlyArray<MessagesTimelineRow>,
  userRowIndex: number,
): ChatMessage | null {
  let finalAssistantMessage: ChatMessage | null = null;
  for (let index = userRowIndex + 1; index < rows.length; index += 1) {
    const row = rows[index];
    if (row?.kind !== "message") {
      continue;
    }
    if (row.message.role === "user") {
      break;
    }
    if (row.message.role === "assistant") {
      finalAssistantMessage = row.message;
    }
  }
  return finalAssistantMessage;
}

function compactMinimapPreview(text: string | null | undefined) {
  const compact = text?.replace(/\s+/g, " ").trim() ?? "";
  return compact.length > 0 ? compact : null;
}

export function computeStableMessagesTimelineRows(
  rows: MessagesTimelineRow[],
  previous: StableMessagesTimelineRowsState,
): StableMessagesTimelineRowsState {
  const next = new Map<string, MessagesTimelineRow>();
  let anyChanged = rows.length !== previous.byId.size;

  const result = rows.map((row, index) => {
    const prevRow = previous.byId.get(row.id);
    const nextRow = prevRow && isRowUnchanged(prevRow, row) ? prevRow : row;
    next.set(row.id, nextRow);
    if (!anyChanged && previous.result[index] !== nextRow) {
      anyChanged = true;
    }
    return nextRow;
  });

  return anyChanged ? { byId: next, result } : previous;
}

/**
 * Work entries keep their identity across derivations while their activities
 * do, so the element-wise identity check settles almost every row before the
 * structural comparison has to walk the entries.
 */
function sameEntriesOrEqual(
  a: ReadonlyArray<WorkLogEntry>,
  b: ReadonlyArray<WorkLogEntry>,
): boolean {
  if (a.length === b.length && a.every((entry, index) => entry === b[index])) return true;
  return Equal.equals(a, b);
}

/** Shallow field comparison per row variant — avoids deep equality cost. */
function isRowUnchanged(a: MessagesTimelineRow, b: MessagesTimelineRow): boolean {
  if (a.kind !== b.kind || a.id !== b.id) return false;

  switch (a.kind) {
    case "working":
      return a.createdAt === (b as typeof a).createdAt;

    case "turn-fold": {
      const bf = b as typeof a;
      return (
        a.createdAt === bf.createdAt &&
        a.label === bf.label &&
        a.expanded === bf.expanded &&
        a.turnIds.length === bf.turnIds.length &&
        a.turnIds.every((turnId, index) => turnId === bf.turnIds[index])
      );
    }

    case "proposed-plan":
      return a.proposedPlan === (b as typeof a).proposedPlan;

    case "work":
      return sameEntriesOrEqual(a.groupedEntries, (b as typeof a).groupedEntries);

    case "provider-transition": {
      const bp = b as typeof a;
      return a.createdAt === bp.createdAt && a.label === bp.label && a.detail === bp.detail;
    }

    case "solla-tool-update": {
      const bs = b as typeof a;
      return (
        a.createdAt === bs.createdAt &&
        a.label === bs.label &&
        a.prompt === bs.prompt &&
        a.toolNames.length === bs.toolNames.length &&
        a.toolNames.every((name, index) => name === bs.toolNames[index])
      );
    }

    case "conversation-boundary":
      return a.createdAt === (b as typeof a).createdAt;

    case "thought": {
      const bt = b as typeof a;
      return (
        a.createdAt === bt.createdAt &&
        a.text === bt.text &&
        a.folded === bt.folded &&
        a.expanded === bt.expanded
      );
    }

    case "work-toggle": {
      const bw = b as typeof a;
      return (
        a.createdAt === bw.createdAt &&
        a.groupId === bw.groupId &&
        a.hiddenCount === bw.hiddenCount &&
        a.expanded === bw.expanded &&
        a.onlyToolEntries === bw.onlyToolEntries &&
        Equal.equals(a.images, bw.images)
      );
    }

    case "message": {
      const bm = b as typeof a;
      return (
        a.message === bm.message &&
        a.settingsUpdateCompleted === bm.settingsUpdateCompleted &&
        a.durationStart === bm.durationStart &&
        a.showAssistantMeta === bm.showAssistantMeta &&
        a.showAssistantCopyButton === bm.showAssistantCopyButton &&
        a.assistantCopyStreaming === bm.assistantCopyStreaming &&
        a.assistantTurnDiffSummary === bm.assistantTurnDiffSummary &&
        a.revertTurnCount === bm.revertTurnCount
      );
    }
  }
}

/**
 * Which edges a row draws of the bordered card it shares with its neighbours.
 * The timeline is a virtualized list of independent rows, so one visual box
 * per assistant turn has to be painted row by row: the first row draws the
 * top edge, the last the bottom, everything between only the sides.
 */
export type WorkCardEdge = "solo" | "start" | "middle" | "end";

/**
 * The agent's side of the conversation lives in a box: its commentary and
 * replies, its thinking, its tool work, the show-more/fewer toggle, and the
 * live working indicator. User messages, transitions, folds, and plans sit
 * outside it and therefore split one box from the next.
 *
 * A thought belongs to the box for the same reason the commentary around it
 * does: it is the agent talking. Left out, every thought punched a hole in the
 * card - the paragraph drew full-bleed with no border, and the tool calls on
 * either side of it became two separate boxes - so a turn that thought between
 * each call rendered as a stack of loose cards instead of one (seen live
 * 2026-09-10, Deep Code).
 */
export function isWorkCardRow(row: MessagesTimelineRow): boolean {
  switch (row.kind) {
    case "work":
    case "work-toggle":
    case "working":
    case "thought":
      return true;
    case "message":
      return row.message.role === "assistant";
    case "turn-fold":
    case "proposed-plan":
    case "provider-transition":
    case "solla-tool-update":
    case "conversation-boundary":
      return false;
    default:
      // Every row kind is listed above on purpose - no `default: return false`.
      // That default is how the thought row ended up outside the card: a kind
      // added later inherited "not the agent's" without anyone deciding, and
      // the miss is invisible in code review because the symptom only shows up
      // as a hole in a box on screen. Adding a kind now fails to typecheck
      // here until it is put on one side or the other.
      return assertNeverRowKind(row);
  }
}

function assertNeverRowKind(row: never): false {
  void row;
  return false;
}

export function deriveWorkCardEdges(
  rows: ReadonlyArray<MessagesTimelineRow>,
): ReadonlyMap<string, WorkCardEdge> {
  const edges = new Map<string, WorkCardEdge>();
  let segmentStart = -1;
  let segmentEnd = -1;

  const close = () => {
    if (segmentStart < 0) return;
    const first = rows[segmentStart];
    const last = rows[segmentEnd];
    if (first === undefined || last === undefined) {
      segmentStart = -1;
      return;
    }
    if (segmentEnd === segmentStart) {
      edges.set(first.id, "solo");
    } else {
      edges.set(first.id, "start");
      for (let index = segmentStart + 1; index < segmentEnd; index += 1) {
        const middle = rows[index];
        if (middle !== undefined) edges.set(middle.id, "middle");
      }
      edges.set(last.id, "end");
    }
    segmentStart = -1;
  };

  // A settings separator connects surrounding work. Leave it outside the
  // card until both sides have work rows, so it cannot open an empty card.
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    if (row !== undefined && isWorkCardRow(row)) {
      if (segmentStart < 0) segmentStart = index;
      segmentEnd = index;
    } else if (row?.kind !== "message" || row.settingsUpdateCompleted === undefined) {
      close();
    }
  }
  close();
  return edges;
}

const decoratedRowCache = new WeakMap<MessagesTimelineRow, MessagesTimelineRow>();

/**
 * Stamps each row with its box edge. The virtualized list re-renders a row
 * only when the row object changes, so the edge has to live on the row: a
 * side map would leave already-mounted rows drawing stale edges. Rows whose
 * edge is unchanged keep their identity (cached per source object), so the
 * structural sharing from {@link computeStableMessagesTimelineRows} survives.
 */
export function applyWorkCardEdges(
  rows: ReadonlyArray<MessagesTimelineRow>,
): MessagesTimelineRow[] {
  const edges = deriveWorkCardEdges(rows);
  return rows.map((row) => {
    const edge = edges.get(row.id);
    if (row.cardEdge === edge) return row;
    const cached = decoratedRowCache.get(row);
    if (cached !== undefined && cached.cardEdge === edge) return cached;
    const decorated: MessagesTimelineRow = { ...row, cardEdge: edge };
    decoratedRowCache.set(row, decorated);
    return decorated;
  });
}
