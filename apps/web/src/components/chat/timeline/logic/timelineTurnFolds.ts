import {
  deriveTurnFolds as deriveSharedTurnFolds,
  deriveUnsettledTurnId,
  isAutomaticAnswerWorkEntry,
  isProviderTransitionWorkEntry,
  isSollaToolUpdateWorkEntry,
  isWorkLogMarkerActivityKind,
  mergeAdjacentTurnFolds as mergeSharedAdjacentTurnFolds,
  WORK_LOG_MARKER_KINDS,
  type TurnFold,
} from "@t3tools/client-runtime/state/thread-timeline";
import { type TurnId } from "@t3tools/contracts";
import { type TimelineEntry } from "../../../../session-logic";
import { type MessagesTimelineRow, type TimelineLatestTurn } from "./timelineTypes";

export {
  deriveUnsettledTurnId,
  isAutomaticAnswerWorkEntry,
  isProviderTransitionWorkEntry,
  isSollaToolUpdateWorkEntry,
  isWorkLogMarkerActivityKind,
  WORK_LOG_MARKER_KINDS,
  type TurnFold,
};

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

function isTurnFoldTimelineRow(
  row: MessagesTimelineRow,
): row is Extract<MessagesTimelineRow, { kind: "turn-fold" }> {
  return row.kind === "turn-fold";
}

export function mergeAdjacentTurnFolds(
  rows: MessagesTimelineRow[],
  foldOwnersByRowId: ReadonlyMap<string, ReadonlySet<TurnId>>,
): MessagesTimelineRow[] {
  return mergeSharedAdjacentTurnFolds({
    rows,
    foldOwnersByRowId,
    isTurnFoldRow: isTurnFoldTimelineRow,
  });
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
  const terminalRuntimeErrorIdByTurn = new Map<TurnId, string>();
  for (const entry of input.timelineEntries) {
    if (
      entry.kind === "work" &&
      entry.entry.sourceActivityKind === "runtime.error" &&
      entry.entry.turnId
    ) {
      terminalRuntimeErrorIdByTurn.set(entry.entry.turnId, entry.id);
    }
  }

  return deriveSharedTurnFolds({
    entries: input.timelineEntries,
    latestTurn: input.latestTurn,
    unsettledTurnId: input.unsettledTurnId,
    threadIsWorking: input.threadIsWorking,
    // A fold exists to compress a run of work; a single entry is shorter than
    // the "Worked for 1ms" row that would hide it, so it stays inline.
    minHiddenEntries: 2,
    labelIncompleteTurn: true,
    isUserMessage: (entry) => entry.kind === "message" && entry.message.role === "user",
    getTurnId: (entry) =>
      entry.kind === "message" && entry.message.role === "assistant"
        ? (entry.message.turnId ?? null)
        : entry.kind === "work"
          ? isProviderTransitionWorkEntry(entry.entry) || isSollaToolUpdateWorkEntry(entry.entry)
            ? null
            : (entry.entry.turnId ?? null)
          : null,
    isTerminalEntry: (entry, turnId) =>
      (entry.kind === "message" && input.terminalAssistantMessageIds.has(entry.message.id)) ||
      entry.id === terminalRuntimeErrorIdByTurn.get(turnId),
    isStreamingMessage: (entry) => entry.kind === "message" && entry.message.streaming,
    getEntryEndTimestamp: (entry) =>
      entry.kind === "message" ? entry.message.updatedAt : entry.createdAt,
    getTerminalUpdatedAt: (entry) => (entry.kind === "message" ? entry.message.updatedAt : null),
    hasActivityKind: (entry, kind) =>
      entry.kind === "work" && entry.entry.sourceActivityKind === kind,
  });
}
