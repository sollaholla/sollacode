import * as Equal from "effect/Equal";
import { type WorkLogEntry } from "../../../../session-logic";
import {
  type MessagesTimelineRow,
  type StableMessagesTimelineRowsState,
  type WorkCardEdge,
} from "./timelineTypes";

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

    // Only `changed` can differ: the record of an answer is never rewritten.
    case "automatic-answer":
      return a.answer.changed === (b as typeof a).answer.changed;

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
    case "automatic-answer":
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
