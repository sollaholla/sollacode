import { type OrchestrationLatestTurn, type TurnId } from "@t3tools/contracts";
import { formatDuration } from "@t3tools/shared/orchestrationTiming";
import { isClaudeNoResponseLine } from "@t3tools/shared/resumePrompt";
import { SOLLA_TOOLS_UPDATED_ACTIVITY_KIND } from "@t3tools/shared/sollaToolUpdate";

import { type WorkLogEntry } from "./workLogDerivation.ts";

export const MAX_VISIBLE_WORK_LOG_ENTRIES = 1;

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

export function isWorkLogMarkerActivityKind(kind: string | undefined): boolean {
  return kind !== undefined && WORK_LOG_MARKER_KINDS.has(kind);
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

export function isAutomaticAnswerWorkEntry(entry: WorkLogEntry): boolean {
  return entry.automaticAnswer !== undefined;
}

export interface TimelineMessageLike {
  readonly id: string;
  readonly role: "user" | "assistant" | "system";
  readonly text: string;
  readonly createdAt: string;
}

export interface TimelineProposedPlanLike {
  readonly id: string;
  readonly createdAt: string;
}

export type ThreadTimelineEntry<
  TMessage extends TimelineMessageLike = TimelineMessageLike,
  TProposedPlan extends TimelineProposedPlanLike = TimelineProposedPlanLike,
> =
  | {
      id: string;
      kind: "message";
      createdAt: string;
      message: TMessage;
    }
  | {
      id: string;
      kind: "proposed-plan";
      createdAt: string;
      proposedPlan: TProposedPlan;
    }
  | {
      id: string;
      kind: "work";
      createdAt: string;
      entry: WorkLogEntry;
    };

export function compareIsoTimestamps(left: string, right: string): number {
  const leftMs = Date.parse(left);
  const rightMs = Date.parse(right);
  if (Number.isFinite(leftMs) && Number.isFinite(rightMs)) {
    return leftMs - rightMs;
  }
  return left.localeCompare(right);
}

/**
 * Chronologically merges visible messages, proposed plans, and work-log
 * entries into one timeline stream while preserving relative order on ties.
 */
export function deriveTimelineEntries<
  TMessage extends TimelineMessageLike,
  TProposedPlan extends TimelineProposedPlanLike,
>(
  messages: ReadonlyArray<TMessage>,
  proposedPlans: ReadonlyArray<TProposedPlan>,
  workEntries: ReadonlyArray<WorkLogEntry>,
): ThreadTimelineEntry<TMessage, TProposedPlan>[] {
  const messageRows: ThreadTimelineEntry<TMessage, TProposedPlan>[] = messages
    .filter((message) => !isClaudeNoResponseLine(message))
    .map((message) => ({
      id: message.id,
      kind: "message",
      createdAt: message.createdAt,
      message,
    }));
  const proposedPlanRows: ThreadTimelineEntry<TMessage, TProposedPlan>[] = proposedPlans.map(
    (proposedPlan) => ({
      id: proposedPlan.id,
      kind: "proposed-plan",
      createdAt: proposedPlan.createdAt,
      proposedPlan,
    }),
  );
  const workRows: ThreadTimelineEntry<TMessage, TProposedPlan>[] = workEntries.map((entry) => ({
    id: entry.id,
    kind: "work",
    createdAt: entry.createdAt,
    entry,
  }));
  return [...messageRows, ...proposedPlanRows, ...workRows].toSorted((left, right) =>
    compareIsoTimestamps(left.createdAt, right.createdAt),
  );
}

export type TimelineLatestTurn = Pick<
  OrchestrationLatestTurn,
  "turnId" | "state" | "startedAt" | "completedAt"
>;

export function computeElapsedMs(startIso: string, endIso: string): number | null {
  const start = Date.parse(startIso);
  const end = Date.parse(endIso);
  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    return null;
  }
  return Math.max(0, end - start);
}

export function maxIsoTimestamp(a: string | null, b: string | null): string | null {
  if (a === null) return b;
  if (b === null) return a;
  const aMs = Date.parse(a);
  const bMs = Date.parse(b);
  if (!Number.isFinite(aMs)) return b;
  if (!Number.isFinite(bMs)) return a;
  return bMs > aMs ? b : a;
}

export function formatWorkedLabel(elapsedMs: number | null): string {
  return elapsedMs !== null ? `Worked for ${formatDuration(elapsedMs)}` : "Worked";
}

/**
 * The session's running turn is authoritative when latestTurn briefly lags or
 * regresses behind it. Otherwise, the latest turn counts as unsettled while it
 * is still running (or has not recorded a completion), or while a continuation
 * auto-resume is pending.
 */
export function deriveUnsettledTurnId(
  latestTurn: TimelineLatestTurn | null,
  runningTurnId: TurnId | null = null,
  pendingContinuation = false,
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

export type TurnReplacementActivityKind = "turn.follow-up" | "queue.message-send-now";

export interface DeriveTurnFoldsInput<
  TEntry extends { readonly id: string; readonly createdAt: string },
> {
  readonly entries: ReadonlyArray<TEntry>;
  readonly latestTurn: TimelineLatestTurn | null;
  readonly unsettledTurnId: TurnId | null;
  /** The thread is working, or about to: a turn is running or a send is being started. */
  readonly threadIsWorking: boolean;
  /** Minimum hidden entry count required to emit a fold (web: 2, mobile grouped feed: 1). */
  readonly minHiddenEntries: number;
  /** Whether `latestTurn.state === "incomplete"` uses the "Response ended unexpectedly" label. */
  readonly labelIncompleteTurn?: boolean;
  readonly isUserMessage: (entry: TEntry) => boolean;
  readonly getTurnId: (entry: TEntry) => TurnId | null;
  readonly isTerminalEntry: (entry: TEntry, turnId: TurnId) => boolean;
  readonly isStreamingMessage: (entry: TEntry) => boolean;
  readonly getEntryEndTimestamp: (entry: TEntry) => string;
  readonly getTerminalUpdatedAt: (entry: TEntry) => string | null;
  readonly hasActivityKind: (entry: TEntry, kind: TurnReplacementActivityKind) => boolean;
}

/**
 * Settled turns fold their commentary and tool activity behind a
 * "Worked for ..." row anchored at the turn's first foldable entry; terminal
 * entries stay visible below the fold.
 */
export function deriveTurnFolds<TEntry extends { readonly id: string; readonly createdAt: string }>(
  input: DeriveTurnFoldsInput<TEntry>,
): ReadonlyMap<string, TurnFold> {
  interface TurnGroup {
    readonly entries: TEntry[];
    terminalUpdatedAt: string | null;
    hasStreamingMessage: boolean;
    startBoundary: string | null;
  }

  const groupsByTurnId = new Map<TurnId, TurnGroup>();
  let pendingUserBoundary: string | null = null;

  for (const entry of input.entries) {
    if (input.isUserMessage(entry)) {
      pendingUserBoundary = entry.createdAt;
      continue;
    }
    const turnId = input.getTurnId(entry);
    if (!turnId) {
      continue;
    }
    let group = groupsByTurnId.get(turnId);
    if (!group) {
      group = {
        entries: [],
        terminalUpdatedAt: null,
        hasStreamingMessage: false,
        startBoundary: pendingUserBoundary,
      };
      pendingUserBoundary = null;
      groupsByTurnId.set(turnId, group);
    }
    group.entries.push(entry);
    if (input.isStreamingMessage(entry)) {
      group.hasStreamingMessage = true;
    }
    if (input.isTerminalEntry(entry, turnId)) {
      const updatedAt = input.getTerminalUpdatedAt(entry);
      if (updatedAt !== null) {
        group.terminalUpdatedAt = updatedAt;
      }
    }
  }

  // A turn the person cut short to say something (a follow-up to a provider
  // that can't be steered, or Send now) stays open until the work that
  // replaced it settles, and then folds like any other turn.
  const openForReplacementTurnIds = new Set<TurnId>();
  if (input.threadIsWorking || input.unsettledTurnId !== null) {
    const turnIds = [...groupsByTurnId.keys()];
    for (let index = turnIds.length - 1; index >= 0; index -= 1) {
      const turnId = turnIds[index]!;
      if (turnId === input.unsettledTurnId) {
        continue;
      }
      const groupEntries = groupsByTurnId.get(turnId)!.entries;
      const endedForPersonsMessage = groupEntries.some(
        (entry) =>
          input.hasActivityKind(entry, "turn.follow-up") ||
          input.hasActivityKind(entry, "queue.message-send-now"),
      );
      if (!endedForPersonsMessage) {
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
      if (!input.isTerminalEntry(entry, turnId)) {
        hiddenEntryIds.add(entry.id);
      }
    }
    if (hiddenEntryIds.size < input.minHiddenEntries) {
      continue;
    }

    const firstEntry = group.entries[0];
    const lastEntry = group.entries.at(-1);
    if (!firstEntry || !lastEntry) {
      continue;
    }

    const latestTurnMatches = input.latestTurn?.turnId === turnId;
    const isLatestInterruptedTurn = latestTurnMatches && input.latestTurn?.state === "interrupted";
    const isLatestIncompleteTurn =
      input.labelIncompleteTurn === true &&
      latestTurnMatches &&
      input.latestTurn?.state === "incomplete";
    const lastEntryEnd = input.getEntryEndTimestamp(lastEntry);
    const elapsedMs =
      latestTurnMatches && input.latestTurn?.startedAt && input.latestTurn?.completedAt
        ? computeElapsedMs(input.latestTurn.startedAt, input.latestTurn.completedAt)
        : computeElapsedMs(
            group.startBoundary ?? firstEntry.createdAt,
            maxIsoTimestamp(group.terminalUpdatedAt, lastEntryEnd) ?? lastEntryEnd,
          );
    const duration = elapsedMs !== null ? formatDuration(elapsedMs) : null;
    const continuedWithFollowUp = group.entries.some((entry) =>
      input.hasActivityKind(entry, "turn.follow-up"),
    );
    const pausedForQueuedMessage = group.entries.some((entry) =>
      input.hasActivityKind(entry, "queue.message-send-now"),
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
            : formatWorkedLabel(elapsedMs);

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

export interface MergeableTurnFoldFields {
  readonly id: string;
  readonly turnIds: readonly TurnId[];
  readonly label: string;
  readonly expanded: boolean;
  readonly elapsedMs: number | null;
  readonly mergeable: boolean;
}

/**
 * Folded turns with nothing drawn between them read as one row, both when
 * collapsed and when expanded together. Only plain folds merge; the merged row
 * keeps the first turn's id so it stays stable as turns join it.
 */
export function mergeAdjacentTurnFolds<
  TRow extends { readonly id: string },
  TFoldRow extends TRow & MergeableTurnFoldFields,
>(input: {
  readonly rows: ReadonlyArray<TRow>;
  readonly foldOwnersByRowId: ReadonlyMap<string, ReadonlySet<TurnId>>;
  readonly isTurnFoldRow: (row: TRow) => row is TFoldRow;
}): TRow[] {
  const merged: TRow[] = [];
  let activeExpandedFoldIndex: number | null = null;
  let activeExpandedTurnIds = new Set<TurnId>();

  for (const row of input.rows) {
    const previous = merged.at(-1);
    if (
      input.isTurnFoldRow(row) &&
      previous !== undefined &&
      input.isTurnFoldRow(previous) &&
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
        label: formatWorkedLabel(elapsedMs),
      };
      activeExpandedFoldIndex = null;
      activeExpandedTurnIds.clear();
      continue;
    }

    if (input.isTurnFoldRow(row) && row.mergeable && row.expanded) {
      if (activeExpandedFoldIndex !== null) {
        const anchor = merged[activeExpandedFoldIndex];
        if (
          anchor !== undefined &&
          input.isTurnFoldRow(anchor) &&
          anchor.mergeable &&
          anchor.expanded
        ) {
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
            label: formatWorkedLabel(elapsedMs),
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
      const owners = input.foldOwnersByRowId.get(row.id);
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

export type WorkLogOverflowPartition<T> =
  | {
      readonly overflowed: false;
      readonly rendered: ReadonlyArray<T>;
    }
  | {
      readonly overflowed: true;
      readonly hidden: ReadonlyArray<T>;
      readonly hiddenCount: number;
      readonly rendered: ReadonlyArray<T>;
    };

/**
 * Splits a run of work entries into its hidden tail and rendered entries when
 * it exceeds the collapsed visible cap.
 */
export function partitionWorkLogOverflow<T>(
  entries: ReadonlyArray<T>,
  expanded: boolean,
  maxVisible: number = MAX_VISIBLE_WORK_LOG_ENTRIES,
): WorkLogOverflowPartition<T> {
  if (entries.length <= maxVisible) {
    return { overflowed: false, rendered: entries };
  }
  const hiddenCount = entries.length - maxVisible;
  const hidden = entries.slice(0, hiddenCount);
  const visible = entries.slice(hiddenCount);
  return {
    overflowed: true,
    hidden,
    hiddenCount,
    rendered: expanded ? entries : visible,
  };
}
