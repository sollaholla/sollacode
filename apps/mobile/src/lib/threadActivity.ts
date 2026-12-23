import {
  sharedTimelineStatus,
  sharedAgentStatus,
} from "@t3tools/client-runtime/state/queued-turn-promotion";
import { slotWaitLabel } from "@t3tools/client-runtime/state/slot-wait";
import { formatAssignmentProviderName } from "@t3tools/client-runtime/state/thread-provider-assignments";
import { redactSensitiveTextInline } from "@t3tools/shared/sensitiveTextRedaction";
import { resolveSettingsUpdates } from "@t3tools/client-runtime/state/settings-updates";
import {
  buildPendingUserInputAnswers,
  derivePendingApprovals,
  derivePendingUserInputs,
  describeRunningBackgroundTasks,
  setPendingUserInputCustomAnswer,
  type PendingApproval,
  type PendingUserInput,
  type PendingUserInputDraftAnswer,
} from "@t3tools/client-runtime/state/thread-activity";
import {
  deriveTimelineEntries,
  deriveTurnFolds,
  deriveUnsettledTurnId,
  isWorkLogMarkerActivityKind,
  mergeAdjacentTurnFolds,
  partitionWorkLogOverflow,
  type TurnFold,
} from "@t3tools/client-runtime/state/thread-timeline";
import { deriveWorkLogEntries } from "@t3tools/client-runtime/state/work-log-derivation";
import { collectWorkLogImages } from "@t3tools/client-runtime/state/work-log-images";
import type { OrchestrationThread, TurnId } from "@t3tools/contracts";

import { formatWorkLogEntryForMobileFeed } from "./threadActivity/formatWorkEntry";
import type {
  RawThreadFeedEntry,
  ThreadFeedActivity,
  ThreadFeedEntry,
  ThreadFeedFilePreview,
  ThreadFeedLatestTurn,
} from "./threadActivity/types";

export {
  buildPendingUserInputAnswers,
  derivePendingApprovals,
  derivePendingUserInputs,
  setPendingUserInputCustomAnswer,
  type PendingApproval,
  type PendingUserInput,
  type PendingUserInputDraftAnswer,
  type ThreadFeedActivity,
  type ThreadFeedEntry,
  type ThreadFeedFilePreview,
  type ThreadFeedLatestTurn,
};

function isEmptyMessage(entry: RawThreadFeedEntry): boolean {
  if (entry.type !== "message") {
    return false;
  }
  const hasText = entry.message.text.trim().length > 0;
  const hasAttachments = (entry.message.attachments ?? []).length > 0;
  return !hasText && !hasAttachments;
}

function groupAdjacentActivities(entries: ReadonlyArray<RawThreadFeedEntry>): ThreadFeedEntry[] {
  const grouped: ThreadFeedEntry[] = [];

  for (const entry of entries) {
    if (isEmptyMessage(entry)) {
      continue;
    }

    if (entry.type !== "activity") {
      grouped.push(entry);
      continue;
    }

    const previous = grouped.at(-1);
    if (previous?.type === "activity-group" && previous.turnId === entry.turnId) {
      grouped[grouped.length - 1] = {
        ...previous,
        activities: [...previous.activities, entry.activity],
      };
      continue;
    }

    grouped.push({
      type: "activity-group",
      id: entry.id,
      createdAt: entry.createdAt,
      turnId: entry.turnId,
      activities: [entry.activity],
    });
  }

  return grouped;
}

function deriveThreadFeedTurnFolds(
  feed: ReadonlyArray<ThreadFeedEntry>,
  latestTurn: ThreadFeedLatestTurn | null,
  threadIsWorking: boolean,
): ReadonlyMap<string, TurnFold> {
  const terminalAssistantMessageIdByTurn = new Map<TurnId, string>();
  for (const entry of feed) {
    if (entry.type === "message" && entry.message.role === "assistant" && entry.message.turnId) {
      terminalAssistantMessageIdByTurn.set(entry.message.turnId, entry.id);
    }
  }

  return deriveTurnFolds({
    entries: feed,
    latestTurn,
    unsettledTurnId: deriveUnsettledTurnId(latestTurn),
    threadIsWorking,
    minHiddenEntries: 1,
    isUserMessage: (entry) => entry.type === "message" && entry.message.role === "user",
    getTurnId: (entry) =>
      entry.type === "message" && entry.message.role === "assistant"
        ? (entry.message.turnId ?? null)
        : entry.type === "activity-group" || entry.type === "thought"
          ? entry.turnId
          : null,
    isTerminalEntry: (entry, turnId) => entry.id === terminalAssistantMessageIdByTurn.get(turnId),
    isStreamingMessage: (entry) => entry.type === "message" && entry.message.streaming,
    getEntryEndTimestamp: (entry) =>
      entry.type === "message" ? entry.message.updatedAt : entry.createdAt,
    getTerminalUpdatedAt: (entry) => (entry.type === "message" ? entry.message.updatedAt : null),
    hasActivityKind: (entry, kind) =>
      entry.type === "activity-group" &&
      entry.activities.some((activity) => activity.sourceActivityKind === kind),
  });
}

function isTurnFoldFeedEntry(
  entry: ThreadFeedEntry,
): entry is Extract<ThreadFeedEntry, { readonly type: "turn-fold" }> {
  return entry.type === "turn-fold";
}

function appendPresentedFeedEntry(
  result: ThreadFeedEntry[],
  entry: Exclude<ThreadFeedEntry, { readonly type: "turn-fold" | "work-toggle" | "working" }>,
  expandedWorkGroupIds: ReadonlySet<string>,
): void {
  if (entry.type !== "activity-group") {
    result.push(entry);
    return;
  }

  const activities = entry.activities.filter(
    (activity) =>
      !(activity.toolLike && activity.status === "neutral") &&
      !isWorkLogMarkerActivityKind(activity.sourceActivityKind),
  );
  if (activities.length === 0) {
    return;
  }

  const groupId = entry.id;
  const expanded = expandedWorkGroupIds.has(groupId);
  const partition = partitionWorkLogOverflow(activities, expanded);
  if (!partition.overflowed) {
    result.push({
      ...entry,
      activities,
    });
    return;
  }

  for (const activity of partition.rendered) {
    result.push({
      type: "activity-group",
      id: activity.id,
      createdAt: activity.createdAt,
      turnId: activity.turnId,
      activities: [activity],
    });
  }
  result.push({
    type: "work-toggle",
    id: `work-toggle:${groupId}`,
    createdAt: entry.createdAt,
    turnId: entry.turnId,
    groupId,
    hiddenCount: partition.hiddenCount,
    images: collectWorkLogImages(partition.hidden),
    expanded,
    onlyToolActivities: activities.every((activity) => activity.toolLike),
  });
}

export function deriveThreadFeedPresentation(
  feed: ReadonlyArray<ThreadFeedEntry>,
  latestTurn: ThreadFeedLatestTurn | null,
  expandedTurnIds: ReadonlySet<TurnId>,
  expandedWorkGroupIds: ReadonlySet<string> = new Set(),
  activeWorkStartedAt: string | null = null,
  backgroundWork: { readonly count: number; readonly startedAt: string } | null = null,
): ThreadFeedEntry[] {
  const sourceFeed = feed.filter(
    (entry) =>
      entry.type !== "turn-fold" && entry.type !== "work-toggle" && entry.type !== "working",
  );
  const foldsByAnchorId = deriveThreadFeedTurnFolds(
    sourceFeed,
    latestTurn,
    activeWorkStartedAt !== null,
  );
  const collapsedEntryIds = new Set<string>();
  const foldOwnerByEntryId = new Map<string, TurnId>();
  for (const fold of foldsByAnchorId.values()) {
    for (const entryId of fold.hiddenEntryIds) {
      foldOwnerByEntryId.set(entryId, fold.turnId);
      if (!expandedTurnIds.has(fold.turnId)) {
        collapsedEntryIds.add(entryId);
      }
    }
  }

  const rows: ThreadFeedEntry[] = [];
  const foldOwnersByRowId = new Map<string, ReadonlySet<TurnId>>();
  for (const entry of sourceFeed) {
    const fold = foldsByAnchorId.get(entry.id);
    if (fold) {
      rows.push({
        type: "turn-fold",
        id: `turn-fold:${fold.turnId}`,
        createdAt: fold.createdAt,
        turnId: fold.turnId,
        turnIds: [fold.turnId],
        label: fold.label,
        expanded: expandedTurnIds.has(fold.turnId),
        elapsedMs: fold.elapsedMs,
        mergeable: fold.plain,
      });
    }
    if (!collapsedEntryIds.has(entry.id)) {
      const beforeLength = rows.length;
      appendPresentedFeedEntry(rows, entry, expandedWorkGroupIds);
      const owner = foldOwnerByEntryId.get(entry.id);
      if (owner !== undefined) {
        const ownerSet = new Set([owner]);
        for (let index = beforeLength; index < rows.length; index += 1) {
          foldOwnersByRowId.set(rows[index]!.id, ownerSet);
        }
      }
    }
  }

  const result = mergeAdjacentTurnFolds({
    rows,
    foldOwnersByRowId,
    isTurnFoldRow: isTurnFoldFeedEntry,
  });

  const progress = feed.at(-1);
  if (progress?.type === "working" && progress.label) {
    result.push(progress);
  } else if (activeWorkStartedAt !== null) {
    result.push({
      type: "working",
      id: "working-indicator-row",
      createdAt: activeWorkStartedAt,
    });
  } else if (backgroundWork !== null) {
    result.push({
      type: "working",
      id: "working-indicator-row",
      createdAt: backgroundWork.startedAt,
      label: describeRunningBackgroundTasks(backgroundWork.count),
    });
  }
  return result;
}

export function buildThreadFeed(
  thread: OrchestrationThread,
  options?: {
    readonly loadedMessages?: ReadonlyArray<OrchestrationThread["messages"][number]>;
    /** Tasks the chat's finished turn left running; only the shell reports them. */
    readonly hasRunningBackgroundTask?: boolean;
  },
): ThreadFeedEntry[] {
  const loadedMessages = options?.loadedMessages ?? thread.messages;
  const oldestLoadedMessageCreatedAt =
    options?.loadedMessages !== undefined ? (loadedMessages[0]?.createdAt ?? null) : null;
  const settingsUpdates = resolveSettingsUpdates(loadedMessages, thread.activities);
  const workLogEntries = deriveWorkLogEntries(thread.activities).filter(
    (entry) =>
      !settingsUpdates.matchedActivityIds.has(entry.id) &&
      (options?.loadedMessages === undefined ||
        oldestLoadedMessageCreatedAt === null ||
        entry.createdAt >= oldestLoadedMessageCreatedAt),
  );
  const timelineEntries = deriveTimelineEntries(loadedMessages, [], workLogEntries);
  const rawEntries: RawThreadFeedEntry[] = [];
  for (const timelineEntry of timelineEntries) {
    if (timelineEntry.kind === "message") {
      rawEntries.push({
        type: "message",
        id: timelineEntry.message.id,
        createdAt: timelineEntry.message.createdAt,
        message: timelineEntry.message,
        ...(settingsUpdates.updates.has(timelineEntry.message.id)
          ? { settingsUpdate: settingsUpdates.updates.get(timelineEntry.message.id)! }
          : {}),
      });
    } else if (timelineEntry.kind === "work") {
      rawEntries.push(formatWorkLogEntryForMobileFeed(timelineEntry.entry));
    }
  }

  const feed = groupAdjacentActivities(rawEntries);
  const activeId = thread.session?.status === "running" ? thread.session.activeTurnId : null;
  if (!activeId && !thread.pendingWork && !thread.session?.liveSharedTurn) return feed;
  const newest = loadedMessages.findLast(
    (message) => message.role === "user" && !message.voiceTranscript,
  );
  const {
    progress,
    capacityWait,
    slotHold,
    waitingForSlot,
    handoff: sharedState,
    startedAt,
  } = sharedTimelineStatus({
    session: thread.session,
    activities: thread.activities,
    newestUserMessageId: newest?.id,
    authenticationPaused: thread.pendingWork?.state === "blocked-authentication",
    isWorking: thread.session?.status === "running",
    startupPending: thread.pendingWork?.kind === "startup-resume",
    pendingWork: thread.pendingWork,
    hasRunningBackgroundTask: options?.hasRunningBackgroundTask === true,
  });
  const effectiveProgress = waitingForSlot ? "waiting" : progress;
  if (newest && (effectiveProgress || sharedState)) {
    const providerKey =
      capacityWait?.providerInstanceId ??
      slotHold?.wait?.providerInstanceId ??
      (activeId || startedAt
        ? (thread.session?.providerName ?? thread.modelSelection.instanceId)
        : thread.modelSelection.instanceId);
    const name = redactSensitiveTextInline(formatAssignmentProviderName(providerKey));
    const positionSuffix =
      capacityWait?.queuePosition != null && capacityWait.queueTotal != null
        ? ` (#${capacityWait.queuePosition} of ${capacityWait.queueTotal})`
        : "";
    const busyDetail =
      capacityWait?.activeCount != null && capacityWait.limit > 0
        ? `${name} is busy (${capacityWait.activeCount}/${capacityWait.limit} slots)`
        : `${name} is busy in another chat`;
    feed.push({
      type: "working",
      id: "working-indicator-row",
      createdAt: startedAt ?? newest.createdAt,
      ...(sharedState ? { sharedState } : {}),
      ...(slotHold ? { slotHold } : {}),
      label:
        sharedAgentStatus(sharedState, name) ??
        (slotHold
          ? slotWaitLabel(name, slotHold.wait)
          : effectiveProgress === "waiting"
            ? `Queued${positionSuffix} · ${busyDetail}`
            : effectiveProgress === "received"
              ? `Received by ${name} · Working`
              : "Working"),
    });
  }
  return feed;
}
