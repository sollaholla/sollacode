import { isClaudeNoResponseLine } from "@t3tools/shared/resumePrompt";
import {
  collectWorkLogImages,
  type WorkLogImage,
} from "@t3tools/client-runtime/state/work-log-images";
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
  deriveWorkLogEntries,
  normalizeCompactToolLabel,
  workEntryIndicatesToolFailure,
  workEntryIndicatesToolSuccess,
  workLogEntryIsToolLike,
  type WorkLogEntry,
} from "@t3tools/client-runtime/state/work-log-derivation";
import type { OrchestrationLatestTurn, OrchestrationThread, TurnId } from "@t3tools/contracts";
import { formatDuration } from "@t3tools/shared/orchestrationTiming";
import { splitDisplayFilePath, type ToolChangeDiffSummary } from "@t3tools/shared/toolChangeDiff";
import { SOLLA_TOOLS_UPDATED_ACTIVITY_KIND } from "@t3tools/shared/sollaToolUpdate";
import {
  previewComputerControlAction,
  previewComputerControlHeading,
} from "@t3tools/shared/previewComputerControl";
import {
  describeSollaToolCall,
  type SollaToolCall,
  type SollaToolIcon,
  type SollaToolSentMessage,
} from "@t3tools/shared/sollaToolCall";

import * as Arr from "effect/Array";
import * as Order from "effect/Order";

export {
  buildPendingUserInputAnswers,
  derivePendingApprovals,
  derivePendingUserInputs,
  setPendingUserInputCustomAnswer,
  type PendingApproval,
  type PendingUserInput,
  type PendingUserInputDraftAnswer,
};

export interface ThreadFeedFilePreview {
  readonly fileName: string;
  readonly directory: string | null;
  readonly extraFileCount: number;
}

export interface ThreadFeedActivity {
  readonly sourceActivityKind?: string;
  readonly id: string;
  readonly createdAt: string;
  readonly turnId: TurnId | null;
  readonly summary: string;
  readonly detail: string | null;
  readonly filePreview?: ThreadFeedFilePreview;
  readonly fileChangeDiff?: ToolChangeDiffSummary;
  readonly fileChangePaths?: ReadonlyArray<string>;
  readonly isFileChange?: boolean;
  readonly readImagePath?: string;
  readonly readImageSourceActivityId?: string;
  /** The image the tool returned, kept for when the file behind the path is gone. */
  readonly readImageInlineSrc?: string;
  /** The image the tool returned, stored by the host as an attachment. */
  readonly readImageAttachmentId?: string;
  /** The page a `preview_snapshot` call captured, as a `data:` URL (rows saved before 0.1.708). */
  readonly snapshotImageSrc?: string;
  /** The attachment the server stored a `preview_snapshot` call's page in. */
  readonly snapshotAttachmentId?: string;
  /** True when fuller activity output can be fetched on demand from the server. */
  readonly hasFullOutput?: boolean;
  readonly fullOutputSourceActivityId?: string;
  readonly outputFormat?: "markdown" | "plain";
  readonly canExpand: boolean;
  readonly getFullDetail: () => string | null;
  readonly getCopyText: () => string;
  readonly icon:
    | "agent"
    | "alert"
    | "check"
    | "command"
    | "edit"
    | "eye"
    | "globe"
    | "hammer"
    | "message"
    | "mouse"
    | "warning"
    | "wrench"
    | "zap";
  readonly toolLike: boolean;
  readonly status: "success" | "failure" | "neutral" | null;
  /** A call to one of Solla's own MCP tools: its icon, and the call to name its chat. */
  readonly sollaIcon?: SollaToolIcon;
  readonly sollaTool?: SollaToolCall;
  readonly sollaMessage?: SollaToolSentMessage;
}

const MAX_VISIBLE_WORK_LOG_ENTRIES = 1;

type RawThreadFeedEntry =
  /**
   * The model thinking out loud, carried outside the activity group so it is
   * readable without opening the work disclosure — and so it ends the run of
   * calls it was reasoning about, the way a provider's reasoning splits a
   * tool-call chain everywhere else.
   */
  | {
      readonly type: "thought";
      readonly id: string;
      readonly createdAt: string;
      readonly turnId: TurnId | null;
      readonly text: string;
      /** The model's own working (Gemini, DeepSeek): one line until opened. */
      readonly folded: boolean;
    }
  | {
      readonly type: "message";
      readonly id: string;
      readonly createdAt: string;
      readonly message: OrchestrationThread["messages"][number];
      readonly settingsUpdate?: { readonly description: string; readonly completed: boolean };
    }
  | {
      readonly type: "solla-tool-update";
      readonly id: string;
      readonly createdAt: string;
      readonly label: string;
      readonly toolNames: ReadonlyArray<string>;
      readonly prompt: string;
    }
  | {
      readonly type: "activity";
      readonly id: string;
      readonly createdAt: string;
      readonly turnId: TurnId | null;
      readonly activity: ThreadFeedActivity;
    };

export type ThreadFeedEntry =
  | Extract<RawThreadFeedEntry, { type: "message" | "thought" | "solla-tool-update" }>
  | {
      readonly type: "working";
      readonly id: string;
      readonly createdAt: string;
      /** Names the work when it is not the turn itself, e.g. background tasks. */
      readonly label?: string;
    }
  | {
      readonly type: "activity-group";
      readonly id: string;
      readonly createdAt: string;
      readonly turnId: TurnId | null;
      readonly activities: ReadonlyArray<ThreadFeedActivity>;
    }
  | {
      readonly type: "work-toggle";
      readonly id: string;
      readonly createdAt: string;
      readonly turnId: TurnId | null;
      readonly groupId: string;
      readonly hiddenCount: number;
      readonly images: readonly WorkLogImage[];
      readonly expanded: boolean;
      readonly onlyToolActivities: boolean;
    }
  | {
      readonly type: "turn-fold";
      readonly id: string;
      readonly createdAt: string;
      /** The turn the row is keyed by: the first of `turnIds`. */
      readonly turnId: TurnId;
      /**
       * Every turn the row stands for. More than one when folded turns with
       * nothing drawn between them were merged; opening the row opens them all.
       */
      readonly turnIds: readonly TurnId[];
      readonly label: string;
      readonly expanded: boolean;
      /** How long the row's turns worked, when known. */
      readonly elapsedMs: number | null;
      /** A plain "Worked for…" fold, which may merge with its neighbours. */
      readonly mergeable: boolean;
    };

export type ThreadFeedLatestTurn = Pick<
  OrchestrationLatestTurn,
  "turnId" | "state" | "startedAt" | "completedAt"
>;

/**
 * The thought text of an untitled reasoning row, or null when the entry is
 * something else.
 */
function workLogEntryThoughtText(entry: WorkLogEntry): string | null {
  if (entry.sourceActivityKind !== "reasoning.updated") {
    return null;
  }
  if (entry.toolTitle !== undefined) {
    return null;
  }
  const text = entry.detail?.trim() ?? "";
  return text.length > 0 ? text : null;
}

function workEntryStatus(entry: WorkLogEntry): ThreadFeedActivity["status"] {
  if (!workLogEntryIsToolLike(entry)) {
    return null;
  }
  if (workEntryIndicatesToolFailure(entry)) {
    return "failure";
  }
  if (workEntryIndicatesToolSuccess(entry)) {
    return "success";
  }
  return "neutral";
}

function workEntryIcon(entry: WorkLogEntry): ThreadFeedActivity["icon"] {
  if (
    entry.sourceActivityKind === "user-input.requested" ||
    entry.sourceActivityKind === "user-input.resolved" ||
    entry.sourceActivityKind === "user-input.auto-answered"
  ) {
    return "message";
  }
  if (entry.sourceActivityKind === "runtime.warning") return "warning";
  if (entry.requestKind === "command") return "command";
  if (entry.requestKind === "file-read") return "eye";
  if (entry.requestKind === "file-change") return "edit";
  if (entry.itemType === "command_execution" || entry.command) return "command";
  if (entry.itemType === "file_change" || (entry.changedFiles?.length ?? 0) > 0) return "edit";
  if (entry.itemType === "web_search") return "globe";
  if (entry.itemType === "image_view") return "eye";
  if (
    previewComputerControlAction({
      ...(entry.toolTitle !== undefined ? { toolTitle: entry.toolTitle } : {}),
      toolData: entry.toolData,
    }) !== null
  ) {
    return "mouse";
  }
  if (entry.itemType === "mcp_tool_call") return "wrench";
  if (entry.itemType === "dynamic_tool_call" || entry.itemType === "collab_agent_tool_call") {
    return "hammer";
  }
  if (entry.tone === "error") return "alert";
  if (entry.tone === "thinking") return "agent";
  if (entry.tone === "info") return "check";
  return "zap";
}

function buildWorkEntryExpandedBody(entry: WorkLogEntry): string | null {
  const blocks: string[] = [];
  const appendUniqueBlock = (value: string | null | undefined) => {
    const trimmed = value?.trim();
    if (trimmed && !blocks.includes(trimmed)) {
      blocks.push(trimmed);
    }
  };

  if (entry.itemType === "mcp_tool_call" && entry.toolData !== undefined) {
    appendUniqueBlock(`MCP call\n${JSON.stringify(entry.toolData, null, 2)}`);
  } else if (entry.sollaTool) {
    const { tool, args } = entry.sollaTool;
    appendUniqueBlock(args === null ? tool : `${tool}\n${JSON.stringify(args, null, 2)}`);
  }
  appendUniqueBlock(entry.rawCommand ?? entry.command);
  appendUniqueBlock(entry.detail ?? entry.readImagePath);
  if ((entry.changedFiles?.length ?? 0) > 0) {
    appendUniqueBlock(entry.changedFiles!.join("\n"));
  }

  return blocks.length > 0 ? blocks.join("\n\n") : null;
}

function isFileChangeWorkLogEntry(entry: WorkLogEntry): boolean {
  return entry.itemType === "file_change" || entry.requestKind === "file-change";
}

function workEntryHasExpandedBody(entry: WorkLogEntry): boolean {
  return (
    entry.hasFullOutput === true ||
    entry.fileChangeDiff !== undefined ||
    isFileChangeWorkLogEntry(entry) ||
    (entry.itemType === "mcp_tool_call" && entry.toolData !== undefined) ||
    entry.sollaTool !== undefined ||
    Boolean((entry.rawCommand ?? entry.command)?.trim()) ||
    Boolean((entry.detail ?? entry.readImagePath)?.trim()) ||
    (entry.changedFiles?.some((path) => path.trim().length > 0) ?? false)
  );
}

function memoizeValue<T>(build: () => T): () => T {
  let value: T;
  let initialized = false;
  return () => {
    if (!initialized) {
      value = build();
      initialized = true;
    }
    return value;
  };
}

const FILE_TOOL_HEADING_PATTERN = /^(?:read|view|edit|write|create|delete)\s+file$/i;

function workEntryFilePreview(workEntry: WorkLogEntry): ThreadFeedFilePreview | undefined {
  if (workEntry.command) return undefined;
  if ((workEntry.changedFiles?.length ?? 0) > 0) {
    const [firstPath] = workEntry.changedFiles ?? [];
    if (!firstPath) return undefined;
    const split = splitDisplayFilePath(firstPath);
    if (!split.fileName) return undefined;
    return {
      fileName: split.fileName,
      directory: split.directory,
      extraFileCount: Math.max(0, (workEntry.changedFiles?.length ?? 1) - 1),
    };
  }
  const detail = (workEntry.detail ?? workEntry.readImagePath)?.trim();
  if (!detail || detail.includes("\n")) return undefined;
  const heading = normalizeCompactToolLabel(workEntry.toolTitle ?? workEntry.label);
  const looksLikeFileTool =
    workEntry.itemType === "file_change" ||
    workEntry.requestKind === "file-change" ||
    workEntry.requestKind === "file-read" ||
    FILE_TOOL_HEADING_PATTERN.test(heading);
  if (!looksLikeFileTool || (!detail.includes("/") && !detail.includes("\\"))) {
    return undefined;
  }
  const split = splitDisplayFilePath(detail);
  if (!split.fileName) return undefined;
  return {
    fileName: split.fileName,
    directory: split.directory,
    extraFileCount: 0,
  };
}

function workEntryPreview(
  workEntry: Pick<WorkLogEntry, "detail" | "command" | "changedFiles" | "readImagePath">,
): string | null {
  if (workEntry.command) return workEntry.command;
  if ((workEntry.changedFiles?.length ?? 0) === 0) {
    return workEntry.detail ?? workEntry.readImagePath ?? null;
  }
  const [firstPath] = workEntry.changedFiles ?? [];
  if (!firstPath) return null;
  return workEntry.changedFiles!.length === 1
    ? firstPath
    : `${firstPath} +${workEntry.changedFiles!.length - 1} more`;
}

function capitalizePhrase(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return value;
  }
  return `${trimmed.charAt(0).toUpperCase()}${trimmed.slice(1)}`;
}

function workEntryHeading(workEntry: WorkLogEntry): string {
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

function computeElapsedMs(startIso: string, endIso: string): number | null {
  const start = Date.parse(startIso);
  const end = Date.parse(endIso);
  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    return null;
  }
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

function deriveUnsettledTurnId(latestTurn: ThreadFeedLatestTurn | null): TurnId | null {
  if (!latestTurn) {
    return null;
  }
  const settled = latestTurn.completedAt !== null && latestTurn.state !== "running";
  return settled ? null : latestTurn.turnId;
}

interface ThreadFeedTurnFold {
  readonly turnId: TurnId;
  readonly createdAt: string;
  readonly hiddenEntryIds: ReadonlySet<string>;
  readonly label: string;
  readonly elapsedMs: number | null;
  readonly plain: boolean;
}

const workedLabel = (elapsedMs: number | null) =>
  elapsedMs !== null ? `Worked for ${formatDuration(elapsedMs)}` : "Worked";

const WORK_LOG_MARKER_KINDS: ReadonlySet<string> = new Set([
  "turn.follow-up",
  "queue.message-send-now",
  "queue.message-removed",
]);

function endedForThePersonsMessage(entries: ReadonlyArray<ThreadFeedEntry>): boolean {
  return entries.some(
    (entry) =>
      entry.type === "activity-group" &&
      entry.activities.some(
        (activity) =>
          activity.sourceActivityKind === "turn.follow-up" ||
          activity.sourceActivityKind === "queue.message-send-now",
      ),
  );
}

function deriveThreadFeedTurnFolds(
  feed: ReadonlyArray<ThreadFeedEntry>,
  latestTurn: ThreadFeedLatestTurn | null,
  threadIsWorking: boolean,
): ReadonlyMap<string, ThreadFeedTurnFold> {
  const terminalAssistantMessageIdByTurn = new Map<TurnId, string>();
  for (const entry of feed) {
    if (entry.type === "message" && entry.message.role === "assistant" && entry.message.turnId) {
      terminalAssistantMessageIdByTurn.set(entry.message.turnId, entry.id);
    }
  }

  interface TurnGroup {
    readonly entries: ThreadFeedEntry[];
    readonly startBoundary: string | null;
  }
  const groupsByTurnId = new Map<TurnId, TurnGroup>();
  let pendingUserBoundary: string | null = null;
  for (const entry of feed) {
    if (entry.type === "message" && entry.message.role === "user") {
      pendingUserBoundary = entry.message.createdAt;
      continue;
    }
    const turnId =
      entry.type === "message" && entry.message.role === "assistant"
        ? entry.message.turnId
        : entry.type === "activity-group" || entry.type === "thought"
          ? entry.turnId
          : null;
    if (!turnId) {
      continue;
    }
    let group = groupsByTurnId.get(turnId);
    if (!group) {
      group = {
        entries: [],
        startBoundary: pendingUserBoundary,
      };
      pendingUserBoundary = null;
      groupsByTurnId.set(turnId, group);
    }
    group.entries.push(entry);
  }

  const unsettledTurnId = deriveUnsettledTurnId(latestTurn);
  const openForReplacementTurnIds = new Set<TurnId>();
  if (threadIsWorking || unsettledTurnId !== null) {
    const turnIds = [...groupsByTurnId.keys()];
    for (let index = turnIds.length - 1; index >= 0; index -= 1) {
      const turnId = turnIds[index]!;
      if (turnId === unsettledTurnId) {
        continue;
      }
      if (!endedForThePersonsMessage(groupsByTurnId.get(turnId)!.entries)) {
        break;
      }
      openForReplacementTurnIds.add(turnId);
    }
  }
  const foldsByAnchorId = new Map<string, ThreadFeedTurnFold>();
  for (const [turnId, group] of groupsByTurnId) {
    const { entries } = group;
    if (turnId === unsettledTurnId || openForReplacementTurnIds.has(turnId)) {
      continue;
    }
    if (entries.some((entry) => entry.type === "message" && entry.message.streaming)) {
      continue;
    }

    const terminalAssistantMessageId = terminalAssistantMessageIdByTurn.get(turnId);
    const hiddenEntryIds = new Set(
      entries.filter((entry) => entry.id !== terminalAssistantMessageId).map((entry) => entry.id),
    );
    if (hiddenEntryIds.size === 0) {
      continue;
    }

    const firstEntry = entries[0];
    const lastEntry = entries.at(-1);
    if (!firstEntry || !lastEntry) {
      continue;
    }
    const terminalEntry = terminalAssistantMessageId
      ? entries.find((entry) => entry.id === terminalAssistantMessageId)
      : null;
    const latestTurnMatches = latestTurn?.turnId === turnId;
    const lastEntryEnd =
      lastEntry.type === "message" ? lastEntry.message.updatedAt : lastEntry.createdAt;
    const elapsedMs =
      latestTurnMatches && latestTurn.startedAt && latestTurn.completedAt
        ? computeElapsedMs(latestTurn.startedAt, latestTurn.completedAt)
        : computeElapsedMs(
            group.startBoundary ?? firstEntry.createdAt,
            maxIsoTimestamp(
              terminalEntry?.type === "message" ? terminalEntry.message.updatedAt : null,
              lastEntryEnd,
            ) ?? lastEntryEnd,
          );
    const duration = elapsedMs === null ? null : formatDuration(elapsedMs);
    const interrupted = latestTurnMatches && latestTurn.state === "interrupted";
    const followedUp = group.entries.some(
      (entry) =>
        entry.type === "activity-group" &&
        entry.activities.some((activity) => activity.sourceActivityKind === "turn.follow-up"),
    );
    const pausedForQueuedMessage = group.entries.some(
      (entry) =>
        entry.type === "activity-group" &&
        entry.activities.some(
          (activity) => activity.sourceActivityKind === "queue.message-send-now",
        ),
    );
    const label = followedUp
      ? duration
        ? `Continued with your follow-up after ${duration}`
        : "Continued with your follow-up"
      : pausedForQueuedMessage
        ? duration
          ? `Paused for your queued message after ${duration}`
          : "Paused for your queued message"
        : interrupted
          ? duration
            ? `You stopped after ${duration}`
            : "You stopped this response"
          : workedLabel(elapsedMs);

    foldsByAnchorId.set(firstEntry.id, {
      turnId,
      createdAt: firstEntry.createdAt,
      hiddenEntryIds,
      label,
      elapsedMs,
      plain: !followedUp && !pausedForQueuedMessage && !interrupted,
    });
  }
  return foldsByAnchorId;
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

  const result: ThreadFeedEntry[] = [];
  let activeExpandedFoldIndex: number | null = null;
  let activeExpandedTurnIds = new Set<TurnId>();
  for (const entry of sourceFeed) {
    const fold = foldsByAnchorId.get(entry.id);
    if (fold) {
      const expanded = expandedTurnIds.has(fold.turnId);
      const previous = result.at(-1);
      const activeAnchor =
        activeExpandedFoldIndex !== null ? result[activeExpandedFoldIndex] : undefined;
      if (
        previous?.type === "turn-fold" &&
        previous.mergeable &&
        fold.plain &&
        !previous.expanded &&
        !expanded
      ) {
        const elapsedMs =
          previous.elapsedMs !== null && fold.elapsedMs !== null
            ? previous.elapsedMs + fold.elapsedMs
            : null;
        result[result.length - 1] = {
          ...previous,
          turnIds: [...previous.turnIds, fold.turnId],
          elapsedMs,
          label: workedLabel(elapsedMs),
        };
        activeExpandedFoldIndex = null;
        activeExpandedTurnIds.clear();
      } else if (
        fold.plain &&
        expanded &&
        activeExpandedFoldIndex !== null &&
        activeAnchor?.type === "turn-fold" &&
        activeAnchor.mergeable &&
        activeAnchor.expanded
      ) {
        const elapsedMs =
          activeAnchor.elapsedMs !== null && fold.elapsedMs !== null
            ? activeAnchor.elapsedMs + fold.elapsedMs
            : null;
        activeExpandedTurnIds.add(fold.turnId);
        result[activeExpandedFoldIndex] = {
          ...activeAnchor,
          turnIds: [...activeAnchor.turnIds, fold.turnId],
          elapsedMs,
          label: workedLabel(elapsedMs),
        };
      } else {
        if (fold.plain && expanded) {
          activeExpandedFoldIndex = result.length;
          activeExpandedTurnIds = new Set([fold.turnId]);
        } else {
          activeExpandedFoldIndex = null;
          activeExpandedTurnIds.clear();
        }
        result.push({
          type: "turn-fold",
          id: `turn-fold:${fold.turnId}`,
          createdAt: fold.createdAt,
          turnId: fold.turnId,
          turnIds: [fold.turnId],
          label: fold.label,
          expanded,
          elapsedMs: fold.elapsedMs,
          mergeable: fold.plain,
        });
      }
    }
    if (!collapsedEntryIds.has(entry.id)) {
      const beforeLength = result.length;
      appendPresentedFeedEntry(result, entry, expandedWorkGroupIds);
      if (result.length > beforeLength && activeExpandedFoldIndex !== null) {
        const owner = foldOwnerByEntryId.get(entry.id);
        if (!owner || !activeExpandedTurnIds.has(owner)) {
          activeExpandedFoldIndex = null;
          activeExpandedTurnIds.clear();
        }
      }
    }
  }
  if (activeWorkStartedAt !== null) {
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
      !(
        activity.sourceActivityKind !== undefined &&
        WORK_LOG_MARKER_KINDS.has(activity.sourceActivityKind)
      ),
  );
  if (activities.length === 0) {
    return;
  }
  if (activities.length <= MAX_VISIBLE_WORK_LOG_ENTRIES) {
    result.push({
      ...entry,
      activities,
    });
    return;
  }

  const groupId = entry.id;
  const expanded = expandedWorkGroupIds.has(groupId);
  const hiddenCount = activities.length - MAX_VISIBLE_WORK_LOG_ENTRIES;
  const visibleActivities = expanded ? activities : activities.slice(-MAX_VISIBLE_WORK_LOG_ENTRIES);

  for (const activity of visibleActivities) {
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
    hiddenCount,
    images: collectWorkLogImages(activities.slice(0, hiddenCount)),
    expanded,
    onlyToolActivities: activities.every((activity) => activity.toolLike),
  });
}

export function buildThreadFeed(
  thread: OrchestrationThread,
  options?: {
    readonly loadedMessages?: ReadonlyArray<OrchestrationThread["messages"][number]>;
  },
): ThreadFeedEntry[] {
  const loadedMessages = options?.loadedMessages ?? thread.messages;
  const oldestLoadedMessageCreatedAt =
    options?.loadedMessages !== undefined ? (loadedMessages[0]?.createdAt ?? null) : null;
  const settingsUpdates = resolveSettingsUpdates(loadedMessages, thread.activities);
  const workLogEntries = deriveWorkLogEntries(thread.activities).filter(
    (entry) => !settingsUpdates.matchedActivityIds.has(entry.id),
  );
  const entries = Arr.sortWith(
    [
      ...loadedMessages
        .filter((message) => !isClaudeNoResponseLine(message))
        .map<RawThreadFeedEntry>((message) => ({
          type: "message",
          id: message.id,
          createdAt: message.createdAt,
          message,
          ...(settingsUpdates.updates.has(message.id)
            ? { settingsUpdate: settingsUpdates.updates.get(message.id)! }
            : {}),
        })),
      ...workLogEntries
        .filter((entry) => {
          if (options?.loadedMessages === undefined) {
            return true;
          }
          return (
            oldestLoadedMessageCreatedAt === null || entry.createdAt >= oldestLoadedMessageCreatedAt
          );
        })
        .map<RawThreadFeedEntry>((entry) => {
          const entryTurnId = entry.turnId ?? null;
          if (
            entry.sourceActivityKind === SOLLA_TOOLS_UPDATED_ACTIVITY_KIND &&
            entry.sollaToolUpdate !== undefined
          ) {
            return {
              type: "solla-tool-update",
              id: entry.id,
              createdAt: entry.createdAt,
              label: entry.sollaToolUpdate.label,
              toolNames: entry.sollaToolUpdate.toolNames,
              prompt: entry.sollaToolUpdate.prompt,
            };
          }
          const thought = workLogEntryThoughtText(entry);
          if (thought !== null) {
            return {
              type: "thought",
              id: entry.id,
              createdAt: entry.createdAt,
              turnId: entryTurnId,
              text: thought,
              folded: entry.folded === true,
            };
          }
          const solla = entry.sollaTool
            ? describeSollaToolCall(entry.sollaTool, {
                chatTitle: entry.sollaMessage?.fallbackTargetTitle,
              })
            : null;
          const summary = solla?.heading ?? workEntryHeading(entry);
          const detail =
            entry.sollaMessage !== undefined
              ? null
              : solla !== null
                ? (solla.detail ?? null)
                : workEntryPreview(entry);
          const filePreview = solla !== null ? null : workEntryFilePreview(entry);
          const baseIcon = workEntryIcon(entry);
          const sollaIcon =
            solla !== null && baseIcon !== "warning" && entry.toolLifecycleStatus !== "stopped"
              ? solla.icon
              : null;
          const isFileChange = isFileChangeWorkLogEntry(entry);
          const getFullDetail = memoizeValue(() => buildWorkEntryExpandedBody(entry));
          const getCopyText = memoizeValue(() =>
            [
              summary,
              detail,
              entry.fileChangeDiff?.patch ? entry.fileChangeDiff.patch : getFullDetail(),
            ]
              .filter((value, index, values): value is string => {
                return Boolean(value) && values.indexOf(value) === index;
              })
              .join("\n"),
          );
          return {
            type: "activity",
            id: entry.id,
            createdAt: entry.createdAt,
            turnId: entryTurnId,
            activity: {
              ...(entry.sourceActivityKind !== undefined
                ? { sourceActivityKind: entry.sourceActivityKind }
                : {}),
              id: entry.id,
              createdAt: entry.createdAt,
              turnId: entryTurnId,
              summary,
              detail,
              ...(filePreview ? { filePreview } : {}),
              ...(entry.fileChangeDiff ? { fileChangeDiff: entry.fileChangeDiff } : {}),
              ...(entry.changedFiles && entry.changedFiles.length > 0
                ? { fileChangePaths: entry.changedFiles }
                : {}),
              ...(isFileChange ? { isFileChange: true } : {}),
              ...(entry.readImagePath
                ? {
                    readImagePath: entry.readImagePath,
                    ...(entry.readImageSourceActivityId
                      ? { readImageSourceActivityId: entry.readImageSourceActivityId }
                      : {}),
                    ...(entry.readImageInlineSrc
                      ? { readImageInlineSrc: entry.readImageInlineSrc }
                      : {}),
                    ...(entry.readImageAttachmentId
                      ? { readImageAttachmentId: entry.readImageAttachmentId }
                      : {}),
                  }
                : {}),
              ...(entry.snapshotImageSrc ? { snapshotImageSrc: entry.snapshotImageSrc } : {}),
              ...(entry.snapshotAttachmentId
                ? { snapshotAttachmentId: entry.snapshotAttachmentId }
                : {}),
              ...(entry.hasFullOutput
                ? {
                    hasFullOutput: true,
                    fullOutputSourceActivityId: entry.fullOutputSourceActivityId ?? entry.id,
                  }
                : {}),
              ...(entry.outputFormat ? { outputFormat: entry.outputFormat } : {}),
              canExpand: workEntryHasExpandedBody(entry),
              getFullDetail,
              getCopyText,
              icon: baseIcon,
              toolLike: workLogEntryIsToolLike(entry),
              status: workEntryStatus(entry),
              ...(sollaIcon !== null ? { sollaIcon } : {}),
              ...(entry.sollaTool ? { sollaTool: entry.sollaTool } : {}),
              ...(entry.sollaMessage ? { sollaMessage: entry.sollaMessage } : {}),
            },
          };
        }),
    ],
    (s) => new Date(s.createdAt),
    Order.Date,
  );

  return groupAdjacentActivities(entries);
}
