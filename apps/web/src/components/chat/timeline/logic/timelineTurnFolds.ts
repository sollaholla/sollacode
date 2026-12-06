import { type TurnId } from "@t3tools/contracts";
import { SOLLA_TOOLS_UPDATED_ACTIVITY_KIND } from "@t3tools/shared/sollaToolUpdate";
import { formatDuration, type TimelineEntry, type WorkLogEntry } from "../../../../session-logic";
import { type MessagesTimelineRow, type TimelineLatestTurn } from "./timelineTypes";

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

export function isProviderTransitionWorkEntry(entry: WorkLogEntry): boolean {
  return (
    entry.sourceActivityKind === "provider.handoff.completed" ||
    entry.sourceActivityKind === "thread.settings.applied"
  );
}

export function isSollaToolUpdateWorkEntry(entry: WorkLogEntry): boolean {
  return (
    entry.sourceActivityKind === SOLLA_TOOLS_UPDATED_ACTIVITY_KIND &&
    entry.sollaToolUpdate !== undefined
  );
}

export function deriveTerminalAssistantMessageIds(
  timelineEntries: ReadonlyArray<TimelineEntry>,
): Set<string> {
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

export interface TurnFold {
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
export function mergeAdjacentTurnFolds(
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
export function deriveUnsettledTurnId(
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
export const WORK_LOG_MARKER_KINDS: ReadonlySet<string> = new Set([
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
export function deriveTurnFolds(input: {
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
