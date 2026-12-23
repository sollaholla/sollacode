import { resolveSettingsUpdates } from "@t3tools/client-runtime/state/settings-updates";
import { partitionWorkLogOverflow } from "@t3tools/client-runtime/state/thread-timeline";
import { collectWorkLogImages } from "@t3tools/client-runtime/state/work-log-images";
import { type MessageId, type TurnId } from "@t3tools/contracts";
import { findConversationBoundaries } from "../../../../orchestrator/conversationBoundary";
import {
  workEntryIndicatesToolNeutralStatus,
  workLogEntryIsThought,
  workLogEntryIsToolLike,
  workLogEntryThoughtText,
  type TimelineEntry,
} from "../../../../session-logic";
import { type TurnDiffSummary } from "../../../../types";
import {
  assistantMessageHasVisibleBody,
  computeMessageDurationStart,
} from "./timelineMessageHelpers";
import {
  deriveTerminalAssistantMessageIds,
  deriveTurnFolds,
  deriveUnsettledTurnId,
  isAutomaticAnswerWorkEntry,
  isProviderTransitionWorkEntry,
  isSollaToolUpdateWorkEntry,
  isWorkLogMarkerActivityKind,
  mergeAdjacentTurnFolds,
} from "./timelineTurnFolds";
import { type MessagesTimelineRow, type TimelineLatestTurn } from "./timelineTypes";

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
      if (isAutomaticAnswerWorkEntry(timelineEntry.entry)) {
        nextRows.push({
          kind: "automatic-answer",
          id: timelineEntry.id,
          createdAt: timelineEntry.createdAt,
          answer: timelineEntry.entry.automaticAnswer!,
        });
        continue;
      }
      const thoughtText = workLogEntryThoughtText(timelineEntry.entry);
      if (thoughtText !== null) {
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
          isAutomaticAnswerWorkEntry(nextEntry.entry) ||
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
          !isWorkLogMarkerActivityKind(item.entry.sourceActivityKind),
      );
      if (visibleGroupedTimelineEntries.length > 0) {
        const visibleGroupedEntries = visibleGroupedTimelineEntries.map((item) => item.entry);
        const groupId = formatWorkGroupId(timelineEntry.id);
        const expanded = input.expandedWorkGroupIds?.has(groupId) ?? false;
        const partition = partitionWorkLogOverflow(visibleGroupedTimelineEntries, expanded);
        if (!partition.overflowed) {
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
          const hiddenEntries = partition.hidden.map((item) => item.entry);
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
            hiddenCount: partition.hiddenCount,
            images: collectWorkLogImages(hiddenEntries),
            expanded,
            onlyToolEntries: groupIsAllTools,
          });

          for (const item of partition.rendered) {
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

/** Builds the canonical work-group expansion key checked by `deriveMessagesTimelineRows`. */
export function formatWorkGroupId(entryId: string): string {
  return `work-group:${entryId}`;
}

/**
 * Computes the next `expandedWorkGroupIds` set when search expands all collapsed
 * turns and tool-call work groups in one atomic click.
 */
export function collectExpandedWorkGroupIdsForSearch(
  existing: ReadonlySet<string>,
  collapsedWorkGroupIds: ReadonlyArray<string>,
  hasCollapsedTurns: boolean,
  timelineEntries: ReadonlyArray<TimelineEntry>,
): ReadonlySet<string> {
  let next: Set<string> | null = null;
  const ensureMutable = () => {
    if (next === null) next = new Set(existing);
    return next;
  };
  for (const groupId of collapsedWorkGroupIds) {
    if (!existing.has(groupId)) {
      ensureMutable().add(groupId);
    }
  }
  if (hasCollapsedTurns) {
    for (const entry of timelineEntries) {
      if (entry.kind === "work") {
        const groupId = formatWorkGroupId(entry.id);
        if (!existing.has(groupId)) {
          ensureMutable().add(groupId);
        }
      }
    }
  }
  return next ?? existing;
}
