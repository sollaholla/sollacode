import { getLiveSharedTurn } from "../../../provider/sharedConversationRegistry.ts";
import {
  ChatAttachment,
  CheckpointRef,
  EventId,
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  OrchestrationCheckpointFile,
  OrchestrationMessageInputOrigin,
  OrchestrationProposedPlanId,
  OrchestrationReadModel,
  OrchestrationThreadSearchSource,
  OrchestrationShellSnapshot,
  ProviderInteractionMode,
  OrchestrationThread,
  type OrchestrationThreadBackgroundTasks,
  type OrchestrationThreadPendingWork,
  OrchestrationThreadSlotWait,
  ProjectScript,
  TurnId,
  VmAgentDelegationId,
  type OrchestrationLatestTurn,
  type OrchestrationMessage,
  type OrchestrationProjectShell,
  type OrchestrationProposedPlan,
  type OrchestrationProject,
  type OrchestrationSession,
  type OrchestrationThreadActivity,
  ModelSelection,
  ProjectId,
  ThreadId,
  ThreadTurnStartRequestedPayload,
} from "@t3tools/contracts";
import { describeSollaToolCall, recognizeSollaToolCall } from "@t3tools/shared/sollaToolCall";
import {
  toolCallIdOfToolActivityPayload,
  trimToolRawOutputInPayload,
} from "../../toolRawOutputTrim.ts";
import {
  activeTurnMessageIdFromSourceTurnId,
  isSyntheticAgentLoopUserMessage,
  isUserScheduledPromptMessageId,
} from "../../agentModeContinuation.ts";
import { HELD_MESSAGE_REMOVED, isHeldMessageId } from "@t3tools/shared/heldMessages";
import { isActionApprovalResponseMessageId } from "@t3tools/shared/actionApproval";
import {
  ACTIVE_TURN_DELIVERY_QUEUED_BEHIND_TURN_REASON,
  STOPPED_BEFORE_SEND_REASON,
} from "../../../persistence/Services/ThreadWorkObligations.ts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import {
  toPersistenceDecodeError,
  toPersistenceSqlError,
  type ProjectionRepositoryError,
} from "../../../persistence/Errors.ts";
import { ProjectionCheckpoint } from "../../../persistence/Services/ProjectionCheckpoints.ts";
import { ProjectionProject } from "../../../persistence/Services/ProjectionProjects.ts";
import { ProjectionState } from "../../../persistence/Services/ProjectionState.ts";
import { ProjectionThreadActivity } from "../../../persistence/Services/ProjectionThreadActivities.ts";
import { ProjectionThreadMessage } from "../../../persistence/Services/ProjectionThreadMessages.ts";
import { ProjectionThreadProposedPlan } from "../../../persistence/Services/ProjectionThreadProposedPlans.ts";
import { ProjectionThreadSession } from "../../../persistence/Services/ProjectionThreadSessions.ts";
import { ProjectionThread } from "../../../persistence/Services/ProjectionThreads.ts";
import { ORCHESTRATION_PROJECTOR_NAMES } from "../ProjectionPipeline.ts";

export const decodeReadModel = Schema.decodeUnknownEffect(OrchestrationReadModel);
export const decodeShellSnapshot = Schema.decodeUnknownEffect(OrchestrationShellSnapshot);
export const decodeThread = Schema.decodeUnknownEffect(OrchestrationThread);

// A thread snapshot is a transport/read-model surface, not provider context.
// Keep only the newest transport window; older UI history is fetched through
// indexed pages. Provider-side reads keep their own, wider windows.
export const THREAD_DETAIL_SNAPSHOT_MESSAGE_LIMIT = 100;
/** Newest messages provider-event ingestion reads; see getThreadIngestionContext. */
export const THREAD_INGESTION_MESSAGE_LIMIT = 400;
// Tool-heavy turns can put tens of megabytes into only a few hundred activity
// rows. Keep the initial window small enough to cross a remote/mobile link
// promptly; the history endpoint supplies older activities in indexed pages.
export const THREAD_DETAIL_SNAPSHOT_ACTIVITY_LIMIT = 200;
// Checkpoints describe historical turn diffs. Only checkpoints that can be
// rendered beside the recent message window belong in the initial payload.
export const THREAD_DETAIL_SNAPSHOT_CHECKPOINT_LIMIT = 100;
export const ProjectionProjectDbRowSchema = ProjectionProject.mapFields(
  Struct.assign({
    defaultModelSelection: Schema.NullOr(Schema.fromJsonString(ModelSelection)),
    scripts: Schema.fromJsonString(Schema.Array(ProjectScript)),
  }),
);
export const ProjectionThreadMessageDbRowSchema = ProjectionThreadMessage.mapFields((fields) =>
  Struct.assign(Struct.omit(fields, ["replyTo"]), {
    isStreaming: Schema.Number,
    attachments: Schema.NullOr(Schema.fromJsonString(Schema.Array(ChatAttachment))),
    inputOrigin: Schema.NullOr(OrchestrationMessageInputOrigin),
    senderThreadId: Schema.NullOr(ThreadId),
    senderThreadTitle: Schema.NullOr(Schema.String),
    delegationId: Schema.NullOr(VmAgentDelegationId),
    voiceTranscript: Schema.Number,
    replyToMessageId: Schema.NullOr(MessageId),
    replyToExcerpt: Schema.NullOr(Schema.String),
  }),
);

/** A stored reply's target, as the message carries it. */
export const replyToOf = (row: {
  readonly replyToMessageId: MessageId | null;
  readonly replyToExcerpt: string | null;
}) =>
  row.replyToMessageId === null
    ? {}
    : { replyTo: { messageId: row.replyToMessageId, excerpt: row.replyToExcerpt ?? "" } };
export const ProjectionThreadProposedPlanDbRowSchema = ProjectionThreadProposedPlan;
export const ProjectionThreadDbRowSchema = ProjectionThread.mapFields(
  Struct.assign({
    previousTitles: Schema.fromJsonString(Schema.Array(Schema.String)),
    isSideChat: Schema.Number,
    modelSelection: Schema.fromJsonString(ModelSelection),
  }),
);
export const ProjectionThreadActivityDbRowSchema = ProjectionThreadActivity.mapFields(
  Struct.assign({
    payload: Schema.fromJsonString(Schema.Unknown),
    sequence: Schema.NullOr(NonNegativeInt),
  }),
);
export const ProjectionThreadSessionDbRowSchema = ProjectionThreadSession;
export const ProjectionCheckpointDbRowSchema = ProjectionCheckpoint.mapFields(
  Struct.assign({
    files: Schema.fromJsonString(Schema.Array(OrchestrationCheckpointFile)),
  }),
);
export const ProjectionLatestTurnDbRowSchema = Schema.Struct({
  threadId: ProjectionThread.fields.threadId,
  turnId: TurnId,
  state: Schema.String,
  requestedAt: IsoDateTime,
  startedAt: Schema.NullOr(IsoDateTime),
  completedAt: Schema.NullOr(IsoDateTime),
  assistantMessageId: Schema.NullOr(MessageId),
  sourceProposedPlanThreadId: Schema.NullOr(ThreadId),
  sourceProposedPlanId: Schema.NullOr(OrchestrationProposedPlanId),
});
export const ProjectionLatestToolDbRowSchema = Schema.Struct({
  threadId: ProjectionThread.fields.threadId,
  summary: Schema.String,
  payloadJson: Schema.String,
  createdAt: IsoDateTime,
  activityId: Schema.String,
});
export const ProjectionStateDbRowSchema = ProjectionState;
export const ProjectionCountsRowSchema = Schema.Struct({
  projectCount: Schema.Number,
  threadCount: Schema.Number,
});
export const ProjectionThreadSearchRequest = Schema.Struct({
  pattern: Schema.String,
  ftsQuery: Schema.NullOr(Schema.String),
  limit: Schema.Int,
});
export const ProjectionThreadSearchRow = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  source: OrchestrationThreadSearchSource,
  matchText: Schema.String,
  messageCreatedAt: Schema.NullOr(IsoDateTime),
  threadTitle: Schema.String,
  archived: Schema.Number,
});
export const WorkspaceRootLookupInput = Schema.Struct({
  workspaceRoot: Schema.String,
});
export const ProjectIdLookupInput = Schema.Struct({
  projectId: ProjectId,
});
export const ThreadIdLookupInput = Schema.Struct({
  threadId: ThreadId,
});
export const ThreadActivityWindowLookupInput = Schema.Struct({
  threadId: ThreadId,
  limit: Schema.Int,
});
export const ThreadMessageWindowLookupInput = Schema.Struct({
  threadId: ThreadId,
  limit: Schema.Int,
  excludeVoiceTranscripts: Schema.optional(Schema.Boolean),
});
export const HeldMessageObligationRow = Schema.Struct({
  sourceTurnId: TurnId,
  state: Schema.String,
  blockedReason: Schema.NullOr(Schema.String),
});
export const ThreadCheckpointWindowLookupInput = Schema.Struct({
  threadId: ThreadId,
  limit: Schema.Int,
});
export const ThreadMessageHistoryLookupInput = Schema.Struct({
  threadId: ThreadId,
  beforeCreatedAt: IsoDateTime,
  beforeId: MessageId,
  limit: Schema.Int,
});
export const ThreadActivityHistoryLookupInput = Schema.Struct({
  threadId: ThreadId,
  beforeCreatedAt: IsoDateTime,
  beforeId: EventId,
  limit: Schema.Int,
});
export const ThreadHistoryCountsRowSchema = Schema.Struct({
  totalMessages: Schema.Number,
  totalActivities: Schema.Number,
});
export const ThreadTaskLookupInput = Schema.Struct({
  threadId: ThreadId,
  taskId: Schema.String,
});
export const ThreadActivityLookupInput = Schema.Struct({
  threadId: ThreadId,
  activityId: EventId,
});
export const ThreadActivityKindLookupInput = Schema.Struct({
  threadId: ThreadId,
  kind: Schema.String,
});
export const ThreadMessageLookupInput = Schema.Struct({
  threadId: ThreadId,
  messageId: MessageId,
});
export const ThreadDeliveredMessagesInput = Schema.Struct({
  threadId: ThreadId,
  since: Schema.String,
});
export const ThreadWithdrawnMessagesInput = Schema.Struct({
  threadId: ThreadId,
  messageIds: Schema.Array(Schema.String),
});
export const ProjectionWithdrawnMessageRowSchema = Schema.Struct({
  messageId: MessageId,
});
export const ThreadTurnLookupInput = Schema.Struct({
  threadId: ThreadId,
  turnId: TurnId,
});
export const ProjectionThreadTurnStartContextRowSchema = Schema.Struct({
  payload: Schema.fromJsonString(ThreadTurnStartRequestedPayload),
  sequence: NonNegativeInt,
  hasLaterRealUserTurn: Schema.Literals([0, 1]),
  providerTurnId: Schema.NullOr(TurnId),
  providerTurnState: Schema.NullOr(
    Schema.Literals(["running", "interrupted", "incomplete", "completed", "error"]),
  ),
});
export const ProjectionDeliveredMessageRowSchema = Schema.Struct({
  kind: Schema.String,
  payload: Schema.fromJsonString(Schema.Unknown),
});
export const ThreadTurnStartContextLookupInput = Schema.Struct({
  threadId: ThreadId,
  messageId: MessageId,
  targetTurnId: Schema.optionalKey(TurnId),
});
export const ProjectionProviderTurnByIdRowSchema = Schema.Struct({
  turnId: TurnId,
  state: Schema.Literals(["running", "interrupted", "incomplete", "completed", "error"]),
  sourceMessageId: Schema.optionalKey(Schema.NullOr(MessageId)),
  inheritedSourceMessageId: Schema.optionalKey(Schema.NullOr(MessageId)),
});
export const ProjectionProviderTurnForMessageRowSchema = Schema.Struct({
  turnId: TurnId,
  state: Schema.Literals(["running", "interrupted", "incomplete", "completed", "error"]),
  sourceMessageId: Schema.optionalKey(Schema.NullOr(MessageId)),
});
export const ProjectionTurnTriggerRowSchema = Schema.Struct({
  turnState: Schema.String,
  requestedAt: Schema.String,
  delegationId: Schema.NullOr(VmAgentDelegationId),
});
export const ProjectionTurnInputRowSchema = Schema.Struct({
  requestedAt: Schema.String,
  messageId: Schema.NullOr(Schema.String),
  inputOrigin: Schema.NullOr(Schema.String),
  /** The input's text when it is short enough to be an app-authored prompt. */
  shortText: Schema.NullOr(Schema.String),
  createdAt: Schema.NullOr(Schema.String),
});
export const ProjectionTurnInputsLookupInput = Schema.Struct({
  threadId: ThreadId,
  requestedAt: Schema.String,
});
export const ProjectionTurnTriggerAsOfLookupInput = Schema.Struct({
  threadId: ThreadId,
  asOf: Schema.String,
});
export const ProjectionTurnSpanRowSchema = Schema.Struct({
  turnState: Schema.String,
  requestedAt: Schema.String,
  completedAt: Schema.NullOr(Schema.String),
});
export const ProjectionWorkOriginCandidateRowSchema = Schema.Struct({
  messageId: Schema.String,
  inputOrigin: Schema.NullOr(Schema.String),
  shortText: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
});
export const ProjectionWorkOriginLookupInput = Schema.Struct({
  threadId: ThreadId,
  createdAt: Schema.String,
});
export const ProjectionOldestTurnRowSchema = Schema.Struct({
  requestedAt: Schema.NullOr(Schema.String),
});
export const ProjectionRequestRaisedLookupInput = Schema.Struct({
  threadId: ThreadId,
  requestId: Schema.String,
  until: Schema.String,
});
export const ProjectionRequestRaisedRowSchema = Schema.Struct({
  createdAt: Schema.String,
});
export const ProjectionWorkSenderRowSchema = Schema.Struct({
  senderThreadId: Schema.NullOr(ThreadId),
  delegationId: Schema.NullOr(VmAgentDelegationId),
  /** When this sender's first message of the work arrived. */
  firstAt: Schema.String,
});
export type ProjectionWorkSender = Pick<
  typeof ProjectionWorkSenderRowSchema.Type,
  "senderThreadId" | "delegationId"
>;
export const ProjectionWorkSendersLookupInput = Schema.Struct({
  threadId: ThreadId,
  since: Schema.String,
  /** Only messages up to this point; null reads to now. */
  until: Schema.NullOr(Schema.String),
});
export const ProjectionSideChatParentRowSchema = Schema.Struct({
  sideChatParentThreadId: Schema.NullOr(ThreadId),
});
export const ProjectionTaskTitleRowSchema = Schema.Struct({
  kind: Schema.String,
  payload: Schema.fromJsonString(Schema.Unknown),
});
export const ProjectionLatestTurnStartContextRowSchema = Schema.Struct({
  interactionMode: ProviderInteractionMode,
});
export const ProjectionProjectLookupRowSchema = ProjectionProjectDbRowSchema;
export const ProjectionThreadIdLookupRowSchema = Schema.Struct({
  threadId: ThreadId,
});
export const ProjectionThreadCheckpointContextThreadRowSchema = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  workspaceRoot: Schema.String,
  worktreePath: Schema.NullOr(Schema.String),
});
export const FullThreadDiffContextLookupInput = Schema.Struct({
  threadId: ThreadId,
  checkpointTurnCount: NonNegativeInt,
});
export const ProjectionFullThreadDiffContextRowSchema = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  workspaceRoot: Schema.String,
  worktreePath: Schema.NullOr(Schema.String),
  latestCheckpointTurnCount: Schema.NullOr(NonNegativeInt),
  toCheckpointRef: Schema.NullOr(CheckpointRef),
});

export const REQUIRED_SNAPSHOT_PROJECTORS = [
  ORCHESTRATION_PROJECTOR_NAMES.projects,
  ORCHESTRATION_PROJECTOR_NAMES.threads,
  ORCHESTRATION_PROJECTOR_NAMES.threadMessages,
  ORCHESTRATION_PROJECTOR_NAMES.threadProposedPlans,
  ORCHESTRATION_PROJECTOR_NAMES.threadActivities,
  ORCHESTRATION_PROJECTOR_NAMES.threadSessions,
  ORCHESTRATION_PROJECTOR_NAMES.checkpoints,
] as const;

export function maxIso(left: string | null, right: string): string {
  if (left === null) {
    return right;
  }
  return left > right ? left : right;
}

export function escapeLikePattern(value: string): string {
  return value.replaceAll("!", "!!").replaceAll("%", "!%").replaceAll("_", "!_");
}

export function foldAsciiCase(value: string): string {
  return value.replace(/[A-Z]/g, (character) => character.toLowerCase());
}

export function buildSearchSnippet(text: string, query: string): string {
  const normalizedText = text.replace(/\s+/g, " ").trim();
  if (normalizedText.length <= 240) {
    return normalizedText;
  }

  const normalizedQuery = foldAsciiCase(query.replace(/\s+/g, " ").trim());
  const matchIndex = foldAsciiCase(normalizedText).indexOf(normalizedQuery);
  const bodyLength = 236;
  const idealStart = Math.max(0, matchIndex - 72);
  const start = Math.min(idealStart, normalizedText.length - bodyLength);
  const end = Math.min(normalizedText.length, start + bodyLength);
  return `${start > 0 ? "…" : ""}${normalizedText.slice(start, end)}${
    end < normalizedText.length ? "…" : ""
  }`;
}

export function computeSnapshotSequence(
  stateRows: ReadonlyArray<Schema.Schema.Type<typeof ProjectionStateDbRowSchema>>,
): number {
  if (stateRows.length === 0) {
    return 0;
  }
  const sequenceByProjector = new Map(
    stateRows.map((row) => [row.projector, row.lastAppliedSequence] as const),
  );

  let minSequence = Number.POSITIVE_INFINITY;
  for (const projector of REQUIRED_SNAPSHOT_PROJECTORS) {
    const sequence = sequenceByProjector.get(projector);
    if (sequence === undefined) {
      return 0;
    }
    if (sequence < minSequence) {
      minSequence = sequence;
    }
  }

  return Number.isFinite(minSequence) ? minSequence : 0;
}

export function mapLatestTurn(
  row: Schema.Schema.Type<typeof ProjectionLatestTurnDbRowSchema>,
): OrchestrationLatestTurn {
  return {
    turnId: row.turnId,
    state:
      row.state === "error"
        ? "error"
        : row.state === "incomplete"
          ? "incomplete"
          : row.state === "interrupted"
            ? "interrupted"
            : row.state === "completed"
              ? "completed"
              : "running",
    requestedAt: row.requestedAt,
    startedAt: row.startedAt,
    completedAt: row.completedAt,
    assistantMessageId: row.assistantMessageId,
    ...(row.sourceProposedPlanThreadId !== null && row.sourceProposedPlanId !== null
      ? {
          sourceProposedPlan: {
            threadId: row.sourceProposedPlanThreadId,
            planId: row.sourceProposedPlanId,
          },
        }
      : {}),
  };
}

export const LATEST_TOOL_SUMMARY_MAX_CHARS = 140;

export const GENERIC_TOOL_HEADINGS = new Set([
  "tool",
  "tool call",
  "tool completed",
  "tool started",
  "tool updated",
]);

export function collapseSingleLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

export function truncateToolSummary(
  value: string,
  maxChars = LATEST_TOOL_SUMMARY_MAX_CHARS,
): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, maxChars - 1).trimEnd()}…`;
}

export function stripTrailingToolExitCode(value: string): string {
  return value.replace(/\s*<exited with exit code \d+>\s*$/i, "").trim();
}

export function readNestedCommand(payload: Record<string, unknown>): string | null {
  const data =
    payload.data && typeof payload.data === "object"
      ? (payload.data as Record<string, unknown>)
      : null;
  const item =
    data?.item && typeof data.item === "object" ? (data.item as Record<string, unknown>) : null;
  const itemInput =
    item?.input && typeof item.input === "object" ? (item.input as Record<string, unknown>) : null;
  for (const candidate of [item?.command, itemInput?.command, data?.command, payload.command]) {
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return candidate.trim();
    }
    if (Array.isArray(candidate)) {
      const parts = candidate.filter(
        (part): part is string => typeof part === "string" && part.trim().length > 0,
      );
      if (parts.length > 0) return parts.join(" ");
    }
  }
  return null;
}

/**
 * Formats a tool activity row into a single-line human-readable label for the
 * sidebar's "most recent tool call" slot, skipping plan-boundary noise.
 */
export function formatLatestToolSummary(summary: string, payloadJson: string): string | null {
  let payload: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = JSON.parse(payloadJson);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      payload = parsed as Record<string, unknown>;
    }
  } catch {
    payload = null;
  }

  const rawDetail = typeof payload?.detail === "string" ? payload.detail.trim() : "";
  if (rawDetail.startsWith("ExitPlanMode:")) {
    return null;
  }

  // Solla's own tools read as what they did ("Messaged another chat: …"), not
  // as "MCP tool call: mcp__t3-code__workspace_consult: {…}".
  const sollaTool = recognizeSollaToolCall({
    title: typeof payload?.title === "string" ? payload.title : null,
    data: payload?.data,
    detail: rawDetail,
  });
  if (sollaTool !== null) {
    const described = describeSollaToolCall(sollaTool);
    return truncateToolSummary(
      described.detail === undefined
        ? described.heading
        : `${described.heading}: ${described.detail}`,
    );
  }

  const title =
    typeof payload?.title === "string" && payload.title.trim().length > 0
      ? collapseSingleLine(payload.title)
      : "";
  const heading = title || collapseSingleLine(summary);
  const command = payload ? readNestedCommand(payload) : null;
  const firstDetailLine = rawDetail
    ? collapseSingleLine(stripTrailingToolExitCode(rawDetail).split(/\r?\n/u)[0] ?? "")
    : "";
  // Claude's "started" frame has no input yet: `Bash: {}`. Show the heading
  // ("Command run") rather than an empty object.
  const primary = command
    ? collapseSingleLine(command)
    : /^[\w.-]+: \{\}$/u.test(firstDetailLine)
      ? ""
      : firstDetailLine;

  if (primary.length > 0) {
    const normalizedHeading = heading.toLowerCase();
    const normalizedPrimary = primary.toLowerCase();
    if (
      heading.length === 0 ||
      GENERIC_TOOL_HEADINGS.has(normalizedHeading) ||
      normalizedPrimary === normalizedHeading ||
      normalizedPrimary.startsWith(`${normalizedHeading}:`) ||
      normalizedPrimary.startsWith(`${normalizedHeading} `)
    ) {
      return truncateToolSummary(primary);
    }
    return truncateToolSummary(`${heading}: ${primary}`);
  }

  if (heading.length > 0 && !GENERIC_TOOL_HEADINGS.has(heading.toLowerCase())) {
    return truncateToolSummary(heading);
  }
  return heading.length > 0 ? truncateToolSummary(heading) : null;
}

export function buildLatestToolSummaryByThread(
  rows: ReadonlyArray<Schema.Schema.Type<typeof ProjectionLatestToolDbRowSchema>>,
): ReadonlyMap<ThreadId, string> {
  const ordered = rows.toSorted((left, right) => {
    const createdCmp = right.createdAt.localeCompare(left.createdAt);
    if (createdCmp !== 0) return createdCmp;
    return right.activityId.localeCompare(left.activityId);
  });
  const byThread = new Map<ThreadId, string>();
  for (const row of ordered) {
    if (byThread.has(row.threadId)) continue;
    const formatted = formatLatestToolSummary(row.summary, row.payloadJson);
    if (formatted !== null) {
      byThread.set(row.threadId, formatted);
    }
  }
  return byThread;
}

const decodeSlotWait = Schema.decodeUnknownOption(
  Schema.fromJsonString(OrchestrationThreadSlotWait),
);

/** The slot wait is extra detail, so one that does not decode is left out. */
export function mapPendingWork(row: {
  readonly pendingWorkKind?: string | null;
  readonly pendingWorkState?: string | null;
  readonly pendingWorkSince?: string | null;
  readonly pendingWorkWaitingFor?: string | null;
  readonly pendingWorkSlotWaitJson?: string | null;
}): OrchestrationThreadPendingWork | null {
  const slotWait =
    row.pendingWorkWaitingFor != null && row.pendingWorkSlotWaitJson != null
      ? Option.getOrUndefined(decodeSlotWait(row.pendingWorkSlotWaitJson))
      : undefined;
  return row.pendingWorkKind != null && row.pendingWorkState != null && row.pendingWorkSince != null
    ? {
        kind: row.pendingWorkKind,
        state: row.pendingWorkState,
        since: row.pendingWorkSince,
        ...(row.pendingWorkWaitingFor != null ? { waitingFor: row.pendingWorkWaitingFor } : {}),
        ...(slotWait !== undefined ? { slotWait } : {}),
      }
    : null;
}

export function mapBackgroundTasks(row: {
  readonly backgroundTaskCount?: number;
  readonly backgroundTasksStartedAt?: string | null;
  readonly backgroundTasksActivityAt?: string | null;
}): OrchestrationThreadBackgroundTasks | null {
  return row.backgroundTaskCount !== undefined &&
    row.backgroundTaskCount > 0 &&
    row.backgroundTasksStartedAt != null &&
    row.backgroundTasksActivityAt != null
    ? {
        count: row.backgroundTaskCount,
        startedAt: row.backgroundTasksStartedAt,
        lastActivityAt: row.backgroundTasksActivityAt,
      }
    : null;
}

export function mapSessionRow(
  row: Schema.Schema.Type<typeof ProjectionThreadSessionDbRowSchema>,
): OrchestrationSession {
  const live = getLiveSharedTurn(row.threadId, row.activeTurnId);
  return {
    ...(live
      ? {
          liveSharedTurn: {
            turnId: live.turnId,
            state: live.state,
            startedAt: IsoDateTime.make(DateTime.formatIso(DateTime.makeUnsafe(live.startedAt))),
          },
        }
      : {}),
    threadId: row.threadId,
    status: row.status,
    providerName: row.providerName,
    ...(row.providerInstanceId !== null ? { providerInstanceId: row.providerInstanceId } : {}),
    runtimeMode: row.runtimeMode,
    activeTurnId: row.activeTurnId,
    lastError: row.lastError,
    ...(row.failureKind != null ? { failureKind: row.failureKind } : {}),
    updatedAt: row.updatedAt,
  };
}

export function mapProjectShellRow(
  row: Schema.Schema.Type<typeof ProjectionProjectDbRowSchema>,
  repositoryIdentity: OrchestrationProject["repositoryIdentity"],
): OrchestrationProjectShell {
  return {
    id: row.projectId,
    title: row.title,
    workspaceRoot: row.workspaceRoot,
    repositoryIdentity,
    defaultModelSelection: row.defaultModelSelection,
    scripts: row.scripts,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function mapProposedPlanRow(
  row: Schema.Schema.Type<typeof ProjectionThreadProposedPlanDbRowSchema>,
): OrchestrationProposedPlan {
  return {
    id: row.planId,
    turnId: row.turnId,
    planMarkdown: row.planMarkdown,
    implementedAt: row.implementedAt,
    implementationThreadId: row.implementationThreadId,
    closedAt: row.closedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function mapMessageRow(
  row: Schema.Schema.Type<typeof ProjectionThreadMessageDbRowSchema>,
): OrchestrationMessage {
  const message = {
    id: row.messageId,
    role: row.role,
    text: row.text,
    ...(row.inputOrigin !== null ? { inputOrigin: row.inputOrigin } : {}),
    ...(row.senderThreadId != null ? { senderThreadId: row.senderThreadId } : {}),
    ...(row.senderThreadTitle != null ? { senderThreadTitle: row.senderThreadTitle } : {}),
    ...(row.delegationId !== null ? { delegationId: row.delegationId } : {}),
    ...(row.voiceTranscript === 1 ? { voiceTranscript: true } : {}),
    ...replyToOf(row),
    turnId: row.turnId,
    streaming: row.isStreaming === 1,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
  return row.attachments === null
    ? message
    : Object.assign(message, { attachments: row.attachments });
}

/**
 * States where each queued message got to, for the messages the map knows.
 *
 * The map's sources only ever name held messages and, for clients, withdrawn
 * scheduled prompts. Everything else is left untouched, so the field never has
 * to mean anything for an ordinary message, and one nothing is on record for
 * leaves the client on its receipt-based fallback rather than on a guess.
 */
export function stampHeldMessageQueueState(
  messages: ReadonlyArray<OrchestrationMessage>,
  queueStateByMessageId: ReadonlyMap<string, "queued" | "delivered" | "removed">,
): ReadonlyArray<OrchestrationMessage> {
  return messages.map((message) => {
    const queueState = queueStateByMessageId.get(message.id);
    return queueState === undefined ? message : { ...message, queueState };
  });
}

export function heldMessageQueueStates(
  rows: ReadonlyArray<{
    readonly sourceTurnId: TurnId;
    readonly state: string;
    readonly blockedReason: string | null;
  }>,
): ReadonlyMap<string, "queued" | "delivered" | "removed"> {
  const states = new Map<string, "queued" | "delivered" | "removed">();
  for (const row of rows) {
    const messageId = activeTurnMessageIdFromSourceTurnId(row.sourceTurnId);
    if (messageId === null) continue;
    // A row Stop parked is cancelled as scheduler work, but the message behind
    // it was never sent and is still the person's to send. Reporting "removed"
    // here would delete their words from the panel on their own Stop, which is
    // the exact loss the park exists to prevent.
    const parkedByStop =
      row.state === "cancelled" && row.blockedReason === STOPPED_BEFORE_SEND_REASON;
    states.set(
      String(messageId),
      parkedByStop
        ? "queued"
        : row.state === "cancelled"
          ? "removed"
          : row.state === "completed"
            ? "delivered"
            : "queued",
    );
  }
  return states;
}

/**
 * {@link heldMessageQueueStates} as clients should see it.
 *
 * The reactor needs an executing row to read "queued" so its release loop can
 * keep driving it. A person cannot act on that row, though: the engine refuses
 * to cancel or edit an executing message unless it is only waiting behind the
 * running turn (OrchestrationEngine `thread.queued-message.remove`). A held
 * message that started the running turn stays executing for the whole turn,
 * and its delivery receipts age out of the 200-activity snapshot within a
 * couple of minutes on a busy provider. Reporting it as queued kept it in the
 * queue panel with Cancel and Edit that could only fail.
 */
export function clientHeldMessageQueueStates(
  rows: Parameters<typeof heldMessageQueueStates>[0],
): Map<string, "queued" | "delivered" | "removed"> {
  const states = new Map(heldMessageQueueStates(rows));
  for (const row of rows) {
    if (
      row.state !== "executing" ||
      row.blockedReason === ACTIVE_TURN_DELIVERY_QUEUED_BEHIND_TURN_REASON
    ) {
      continue;
    }
    const messageId = activeTurnMessageIdFromSourceTurnId(row.sourceTurnId);
    if (messageId !== null) states.set(String(messageId), "delivered");
  }
  return states;
}

/**
 * Where held messages got to, read from their receipt activities.
 *
 * The fallback for a held message whose obligation is gone: terminal rows are
 * pruned after 7 days, and the client cannot settle the message itself because
 * a "load older" page brings 150 messages but only 150 activities, so on a
 * busy thread the receipts sit thousands of activities further back. Without
 * this, scrolling up put every week-old held message back in the queue panel.
 * A delivery receipt wins over a removal: the text reached the provider.
 */
export function heldMessageReceiptStates(
  rows: ReadonlyArray<{ readonly kind: string; readonly payload: unknown }>,
): ReadonlyMap<string, "delivered" | "removed"> {
  const states = new Map<string, "delivered" | "removed">();
  for (const row of rows) {
    if (typeof row.payload !== "object" || row.payload === null) continue;
    const payload = row.payload as { messageId?: unknown; messageIds?: unknown };
    const delivered = row.kind === "message.delivered" || row.kind === "provider.queue.promoted";
    const ids =
      row.kind === "message.delivered" || row.kind === HELD_MESSAGE_REMOVED
        ? [payload.messageId]
        : Array.isArray(payload.messageIds)
          ? payload.messageIds
          : [];
    for (const id of ids) {
      if (typeof id !== "string" || !isHeldMessageId(id)) continue;
      if (delivered) states.set(id, "delivered");
      else if (!states.has(id)) states.set(id, "removed");
    }
  }
  return states;
}

export function mapActivityRow(
  row: Schema.Schema.Type<typeof ProjectionThreadActivityDbRowSchema>,
): OrchestrationThreadActivity {
  const activity = {
    id: row.activityId,
    tone: row.tone,
    kind: row.kind,
    summary: row.summary,
    payload: row.payload,
    turnId: row.turnId,
    createdAt: row.createdAt,
  };
  return row.sequence === null ? activity : Object.assign(activity, { sequence: row.sequence });
}

/**
 * Drops `tool.updated` activities that a `tool.completed` has already replaced.
 *
 * A tool call emits progressive `tool.updated` frames carrying the output so
 * far, then one `tool.completed` carrying the final output. In a *snapshot* —
 * history, not a live turn — every superseded frame is a second copy of text
 * the completed row already holds.
 *
 * Measured on a real 141k-activity thread: of the newest 750 activities, all
 * 257 `tool.updated` rows were superseded, and they were 2125 KB of a 6389 KB
 * snapshot. That payload is schema-decoded on the server, framed over the
 * socket, and schema-decoded again on the client before the thread stops
 * saying "Loading conversation…", which is what made opening a long thread
 * take ten seconds or more.
 *
 * Deliberately conservative: a frame is dropped only when a completion for
 * that exact `toolCallId` is present in the same list. A tool that never
 * completed — an interrupted turn — has no replacement, so its last in-flight
 * frame is the only record of it and is kept.
 */
export function dropSupersededToolUpdates<
  A extends { readonly kind: string; readonly payload: unknown },
>(activities: ReadonlyArray<A>): ReadonlyArray<A> {
  const completedToolCallIds = new Set<string>();
  for (const activity of activities) {
    if (activity.kind !== "tool.completed") continue;
    const toolCallId = toolCallIdOfToolActivityPayload(activity.payload);
    if (toolCallId !== null) completedToolCallIds.add(toolCallId);
  }
  if (completedToolCallIds.size === 0) return activities;

  return activities.filter((activity) => {
    if (activity.kind !== "tool.updated") return true;
    const toolCallId = toolCallIdOfToolActivityPayload(activity.payload);
    return toolCallId === null || !completedToolCallIds.has(toolCallId);
  });
}

/**
 * Characters of `rawOutput` text kept in a snapshot.
 *
 * The client reduces this field to one line of at most 84 characters
 * (`summarizeToolRawOutput` → `summarizeToolTextOutput` → `truncateInlinePreview`
 * in `apps/web/src/session-logic.ts`), skipping blank lines and a leading code
 * fence to find it. 2 KB is far more than enough to land on the same line
 * while discarding the megabytes behind it.
 */
export const SNAPSHOT_RAW_OUTPUT_MAX_CHARS = 2_048;

/** Turns read back from the active one looking for the input that began its work. */
export const TURN_PROVENANCE_TURN_LIMIT = 64;
/** Turns read back past that look-back, for their inputs, when it found no beginning. */
export const TURN_PROVENANCE_MESSAGE_SCAN_LIMIT = 512;
/** Of those, the newest few that are not Agent-loop prompts, checked one by one. */
export const TURN_PROVENANCE_ORIGIN_CANDIDATES = 8;
/** Approval answers followed back to the work that asked, one inside another. */
export const TURN_PROVENANCE_APPROVAL_HOPS = 4;
/** User-input requests read back, newest first, for the one an approval answer answers. */
export const TURN_PROVENANCE_REQUEST_SCAN_LIMIT = 256;
/** Distinct senders reported for one stretch of work. */
export const TURN_PROVENANCE_SENDER_LIMIT = 32;
/** Side-chat family members whose own work a sender may be resolved through. */
export const TURN_PROVENANCE_FAMILY_HOPS = 4;
/** App-authored prompts are short; longer inputs are never read in full here. */
export const TURN_INPUT_SHORT_TEXT_CHARS = 512;

/**
 * Whether a turn's input carries on the work before it instead of starting
 * work of its own: Agent-mode continuations, resumes, blocker notices and tab
 * cleanup are app-authored, the person's answer to an action approval goes
 * back to the work that asked, and a turn with no input message is the
 * provider carrying on. A scheduled task run is new work the person set up.
 */
export function continuesEarlierWork(input: {
  readonly messageId: string | null;
  readonly inputOrigin: string | null;
  readonly shortText: string | null;
}): boolean {
  if (input.messageId === null) return true;
  if (isUserScheduledPromptMessageId(input.messageId)) return false;
  if (isActionApprovalResponseMessageId(input.messageId)) return true;
  return (
    input.inputOrigin === "agent-loop" ||
    isSyntheticAgentLoopUserMessage({
      role: "user",
      id: input.messageId,
      text: input.shortText ?? "",
      inputOrigin: input.inputOrigin,
    })
  );
}

/**
 * Trims long text anywhere inside a tool's `rawOutput` for snapshot readers.
 *
 * After {@link dropSupersededToolUpdates}, `rawOutput` is still 2879 KB of a
 * 4263 KB snapshot on the thread this was measured against — and no client
 * renders it. The web timeline derives a single 84-character line from
 * `rawOutput.content`/`.stdout`; nothing else reads the field.
 *
 * The walk is recursive rather than keyed on those two fields because the
 * shape varies per tool: a `ReadFile` result carries the whole file under
 * `rawOutput.FileContent.content`, and capping only the top level missed 2.4 MB
 * of exactly that. Since no client reads the nested strings, capping every one
 * of them is both safer and immune to the next tool shape.
 *
 * Only the client-facing snapshot is trimmed. `getThreadDetailById` without
 * this option is what server-side consumers read, so nothing that rebuilds
 * provider context loses output.
 */
export function trimSnapshotToolRawOutput<A extends { readonly payload: unknown }>(
  activities: ReadonlyArray<A>,
): ReadonlyArray<A> {
  return activities.map((activity) => {
    const trimmed = trimToolRawOutputInPayload(activity.payload, SNAPSHOT_RAW_OUTPUT_MAX_CHARS);
    return trimmed.changed ? { ...activity, payload: trimmed.payload } : activity;
  });
}

export function taskTitleFromRow(
  row: Schema.Schema.Type<typeof ProjectionTaskTitleRowSchema>,
): string | null {
  const payload =
    row.payload && typeof row.payload === "object"
      ? (row.payload as { readonly title?: unknown; readonly detail?: unknown })
      : null;
  const title =
    typeof payload?.title === "string"
      ? payload.title
      : row.kind === "task.started" && typeof payload?.detail === "string"
        ? payload.detail
        : null;
  const normalizedTitle = title?.trim() ?? "";
  return normalizedTitle.length > 0 ? normalizedTitle : null;
}

export function toPersistenceSqlOrDecodeError(sqlOperation: string, decodeOperation: string) {
  return (cause: unknown): ProjectionRepositoryError =>
    Schema.isSchemaError(cause)
      ? toPersistenceDecodeError(decodeOperation)(cause)
      : toPersistenceSqlError(sqlOperation)(cause);
}
