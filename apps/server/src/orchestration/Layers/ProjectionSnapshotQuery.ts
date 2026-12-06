import { isOrchestratorThreadId } from "@t3tools/shared/orchestratorIds";
import { PROJECT_STORAGE_CLEANUP_MESSAGE_ID_PREFIX } from "@t3tools/shared/automaticMessages";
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
  type OrchestrationThreadActivityContent,
  OrchestrationThreadDetailSnapshot,
  type OrchestrationThreadHistoryPage,
  type OrchestrationThreadBackgroundTasks,
  type OrchestrationThreadPendingWork,
  ProjectScript,
  TurnId,
  VmAgentDelegationId,
  type OrchestrationCheckpointSummary,
  type OrchestrationLatestTurn,
  type OrchestrationMessage,
  type OrchestrationProjectShell,
  type OrchestrationProposedPlan,
  type OrchestrationProject,
  type OrchestrationSession,
  type OrchestrationThreadActivity,
  type OrchestrationThreadShell,
  ModelSelection,
  ProjectId,
  ThreadId,
  ThreadTurnStartRequestedPayload,
} from "@t3tools/contracts";
import { describeSollaToolCall, recognizeSollaToolCall } from "@t3tools/shared/sollaToolCall";
import {
  toolCallIdOfToolActivityPayload,
  trimToolRawOutputInPayload,
} from "../toolRawOutputTrim.ts";
import {
  ACTIVE_TURN_WORK_SOURCE_PREFIX,
  activeTurnMessageIdFromSourceTurnId,
  isSyntheticAgentLoopUserMessage,
  isVmAgentTaskPromptMessageId,
} from "../agentModeContinuation.ts";
import {
  HELD_MESSAGE_PREFIX,
  HELD_MESSAGE_REMOVED,
  isHeldMessageId,
} from "@t3tools/shared/heldMessages";
import {
  ACTION_APPROVAL_RESPONSE_MESSAGE_ID_PREFIX,
  isActionApprovalResponseMessageId,
} from "@t3tools/shared/actionApproval";
import {
  ACTIVE_TURN_DELIVERY_QUEUED_BEHIND_TURN_REASON,
  STOPPED_BEFORE_SEND_REASON,
} from "../../persistence/Services/ThreadWorkObligations.ts";
import { ActivityFullOutputRepository } from "../../persistence/Services/ActivityFullOutputs.ts";
import { ActivityFullOutputRepositoryLive } from "../../persistence/Layers/ActivityFullOutputs.ts";
import { extractUnprojectedActivityContent } from "../activityFullOutput.ts";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import type { SqlError } from "effect/unstable/sql/SqlError";
import * as SqlSchema from "effect/unstable/sql/SqlSchema";

import {
  isPersistenceError,
  toPersistenceDecodeError,
  toPersistenceSqlError,
  type ProjectionRepositoryError,
} from "../../persistence/Errors.ts";
import { ProjectionCheckpoint } from "../../persistence/Services/ProjectionCheckpoints.ts";
import { ProjectionProject } from "../../persistence/Services/ProjectionProjects.ts";
import { ProjectionState } from "../../persistence/Services/ProjectionState.ts";
import { ProjectionThreadActivity } from "../../persistence/Services/ProjectionThreadActivities.ts";
import { ProjectionThreadMessage } from "../../persistence/Services/ProjectionThreadMessages.ts";
import { ProjectionThreadProposedPlan } from "../../persistence/Services/ProjectionThreadProposedPlans.ts";
import { ProjectionThreadSession } from "../../persistence/Services/ProjectionThreadSessions.ts";
import { ProjectionThread } from "../../persistence/Services/ProjectionThreads.ts";
import { listOpenBackgroundTasksBefore } from "../../persistence/BackgroundTaskProjection.ts";
import { openUserInputActivityIds } from "../../persistence/OpenUserInputActivities.ts";
import { TURN_USAGE_ACTIVITY_KIND } from "@t3tools/shared/turnUsage";
import type {
  ProjectStatisticsRows,
  ProjectStatisticsThreadRow,
  ProjectStatisticsUnmeasuredTurnRow,
  ProjectStatisticsUsageRow,
} from "../projectStatistics.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import { ORCHESTRATION_PROJECTOR_NAMES } from "./ProjectionPipeline.ts";
import {
  ProjectionSnapshotQuery,
  type ProjectionFullThreadDiffContext,
  type ProjectionSnapshotCounts,
  type ProjectionThreadIngestionContext,
  type ProjectionThreadAssetSource,
  type ProjectionThreadCheckpointContext,
  type ProjectionSnapshotQueryShape,
  type ProjectionProviderTurnForMessage,
} from "../Services/ProjectionSnapshotQuery.ts";

const decodeReadModel = Schema.decodeUnknownEffect(OrchestrationReadModel);
const decodeShellSnapshot = Schema.decodeUnknownEffect(OrchestrationShellSnapshot);
const decodeThread = Schema.decodeUnknownEffect(OrchestrationThread);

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
const ProjectionProjectDbRowSchema = ProjectionProject.mapFields(
  Struct.assign({
    defaultModelSelection: Schema.NullOr(Schema.fromJsonString(ModelSelection)),
    scripts: Schema.fromJsonString(Schema.Array(ProjectScript)),
  }),
);
const ProjectionThreadMessageDbRowSchema = ProjectionThreadMessage.mapFields((fields) =>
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
const replyToOf = (row: {
  readonly replyToMessageId: MessageId | null;
  readonly replyToExcerpt: string | null;
}) =>
  row.replyToMessageId === null
    ? {}
    : { replyTo: { messageId: row.replyToMessageId, excerpt: row.replyToExcerpt ?? "" } };
const ProjectionThreadProposedPlanDbRowSchema = ProjectionThreadProposedPlan;
const ProjectionThreadDbRowSchema = ProjectionThread.mapFields(
  Struct.assign({
    previousTitles: Schema.fromJsonString(Schema.Array(Schema.String)),
    isSideChat: Schema.Number,
    modelSelection: Schema.fromJsonString(ModelSelection),
  }),
);
const ProjectionThreadActivityDbRowSchema = ProjectionThreadActivity.mapFields(
  Struct.assign({
    payload: Schema.fromJsonString(Schema.Unknown),
    sequence: Schema.NullOr(NonNegativeInt),
  }),
);
const ProjectionThreadSessionDbRowSchema = ProjectionThreadSession;
const ProjectionCheckpointDbRowSchema = ProjectionCheckpoint.mapFields(
  Struct.assign({
    files: Schema.fromJsonString(Schema.Array(OrchestrationCheckpointFile)),
  }),
);
const ProjectionLatestTurnDbRowSchema = Schema.Struct({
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
const ProjectionLatestToolDbRowSchema = Schema.Struct({
  threadId: ProjectionThread.fields.threadId,
  summary: Schema.String,
  payloadJson: Schema.String,
  createdAt: IsoDateTime,
  activityId: Schema.String,
});
const ProjectionStateDbRowSchema = ProjectionState;
const ProjectionCountsRowSchema = Schema.Struct({
  projectCount: Schema.Number,
  threadCount: Schema.Number,
});
const ProjectionThreadSearchRequest = Schema.Struct({
  pattern: Schema.String,
  ftsQuery: Schema.NullOr(Schema.String),
  limit: Schema.Int,
});
const ProjectionThreadSearchRow = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  source: OrchestrationThreadSearchSource,
  matchText: Schema.String,
  messageCreatedAt: Schema.NullOr(IsoDateTime),
  threadTitle: Schema.String,
  archived: Schema.Number,
});
const WorkspaceRootLookupInput = Schema.Struct({
  workspaceRoot: Schema.String,
});
const ProjectIdLookupInput = Schema.Struct({
  projectId: ProjectId,
});
const ThreadIdLookupInput = Schema.Struct({
  threadId: ThreadId,
});
const ThreadActivityWindowLookupInput = Schema.Struct({
  threadId: ThreadId,
  limit: Schema.Int,
});
const ThreadMessageWindowLookupInput = Schema.Struct({
  threadId: ThreadId,
  limit: Schema.Int,
});
const HeldMessageObligationRow = Schema.Struct({
  sourceTurnId: TurnId,
  state: Schema.String,
  blockedReason: Schema.NullOr(Schema.String),
});
const ThreadCheckpointWindowLookupInput = Schema.Struct({
  threadId: ThreadId,
  limit: Schema.Int,
});
const ThreadMessageHistoryLookupInput = Schema.Struct({
  threadId: ThreadId,
  beforeCreatedAt: IsoDateTime,
  beforeId: MessageId,
  limit: Schema.Int,
});
const ThreadActivityHistoryLookupInput = Schema.Struct({
  threadId: ThreadId,
  beforeCreatedAt: IsoDateTime,
  beforeId: EventId,
  limit: Schema.Int,
});
const ThreadHistoryCountsRowSchema = Schema.Struct({
  totalMessages: Schema.Number,
  totalActivities: Schema.Number,
});
const ThreadTaskLookupInput = Schema.Struct({
  threadId: ThreadId,
  taskId: Schema.String,
});
const ThreadActivityLookupInput = Schema.Struct({
  threadId: ThreadId,
  activityId: EventId,
});
const ThreadActivityKindLookupInput = Schema.Struct({
  threadId: ThreadId,
  kind: Schema.String,
});
const ThreadMessageLookupInput = Schema.Struct({
  threadId: ThreadId,
  messageId: MessageId,
});
const ThreadDeliveredMessagesInput = Schema.Struct({
  threadId: ThreadId,
  since: Schema.String,
});
const ThreadTurnLookupInput = Schema.Struct({
  threadId: ThreadId,
  turnId: TurnId,
});
const ProjectionThreadTurnStartContextRowSchema = Schema.Struct({
  payload: Schema.fromJsonString(ThreadTurnStartRequestedPayload),
  sequence: NonNegativeInt,
  hasLaterRealUserTurn: Schema.Literals([0, 1]),
  providerTurnId: Schema.NullOr(TurnId),
  providerTurnState: Schema.NullOr(
    Schema.Literals(["running", "interrupted", "incomplete", "completed", "error"]),
  ),
});
const ProjectionDeliveredMessageRowSchema = Schema.Struct({
  kind: Schema.String,
  payload: Schema.fromJsonString(Schema.Unknown),
});
const ThreadTurnStartContextLookupInput = Schema.Struct({
  threadId: ThreadId,
  messageId: MessageId,
  targetTurnId: Schema.optionalKey(TurnId),
});
const ProjectionProviderTurnByIdRowSchema = Schema.Struct({
  turnId: TurnId,
  state: Schema.Literals(["running", "interrupted", "incomplete", "completed", "error"]),
  sourceMessageId: Schema.optionalKey(Schema.NullOr(MessageId)),
  inheritedSourceMessageId: Schema.optionalKey(Schema.NullOr(MessageId)),
});
const ProjectionProviderTurnForMessageRowSchema = Schema.Struct({
  turnId: TurnId,
  state: Schema.Literals(["running", "interrupted", "incomplete", "completed", "error"]),
  sourceMessageId: Schema.optionalKey(Schema.NullOr(MessageId)),
});
const ProjectionTurnTriggerRowSchema = Schema.Struct({
  turnState: Schema.String,
  requestedAt: Schema.String,
  delegationId: Schema.NullOr(VmAgentDelegationId),
});
const ProjectionTurnInputRowSchema = Schema.Struct({
  requestedAt: Schema.String,
  messageId: Schema.NullOr(Schema.String),
  inputOrigin: Schema.NullOr(Schema.String),
  /** The input's text when it is short enough to be an app-authored prompt. */
  shortText: Schema.NullOr(Schema.String),
  createdAt: Schema.NullOr(Schema.String),
});
const ProjectionTurnInputsLookupInput = Schema.Struct({
  threadId: ThreadId,
  requestedAt: Schema.String,
});
const ProjectionTurnTriggerAsOfLookupInput = Schema.Struct({
  threadId: ThreadId,
  asOf: Schema.String,
});
const ProjectionTurnSpanRowSchema = Schema.Struct({
  turnState: Schema.String,
  requestedAt: Schema.String,
  completedAt: Schema.NullOr(Schema.String),
});
const ProjectionWorkOriginCandidateRowSchema = Schema.Struct({
  messageId: Schema.String,
  inputOrigin: Schema.NullOr(Schema.String),
  shortText: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
});
const ProjectionWorkOriginLookupInput = Schema.Struct({
  threadId: ThreadId,
  createdAt: Schema.String,
});
const ProjectionOldestTurnRowSchema = Schema.Struct({
  requestedAt: Schema.NullOr(Schema.String),
});
const ProjectionRequestRaisedLookupInput = Schema.Struct({
  threadId: ThreadId,
  requestId: Schema.String,
  until: Schema.String,
});
const ProjectionRequestRaisedRowSchema = Schema.Struct({
  createdAt: Schema.String,
});
const ProjectionWorkSenderRowSchema = Schema.Struct({
  senderThreadId: Schema.NullOr(ThreadId),
  delegationId: Schema.NullOr(VmAgentDelegationId),
  /** When this sender's first message of the work arrived. */
  firstAt: Schema.String,
});
type ProjectionWorkSender = Pick<
  typeof ProjectionWorkSenderRowSchema.Type,
  "senderThreadId" | "delegationId"
>;
const ProjectionWorkSendersLookupInput = Schema.Struct({
  threadId: ThreadId,
  since: Schema.String,
  /** Only messages up to this point; null reads to now. */
  until: Schema.NullOr(Schema.String),
});
const ProjectionSideChatParentRowSchema = Schema.Struct({
  sideChatParentThreadId: Schema.NullOr(ThreadId),
});
const ProjectionTaskTitleRowSchema = Schema.Struct({
  kind: Schema.String,
  payload: Schema.fromJsonString(Schema.Unknown),
});
const ProjectionLatestTurnStartContextRowSchema = Schema.Struct({
  interactionMode: ProviderInteractionMode,
});
const ProjectionProjectLookupRowSchema = ProjectionProjectDbRowSchema;
const ProjectionThreadIdLookupRowSchema = Schema.Struct({
  threadId: ThreadId,
});
const ProjectionThreadCheckpointContextThreadRowSchema = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  workspaceRoot: Schema.String,
  worktreePath: Schema.NullOr(Schema.String),
});
const FullThreadDiffContextLookupInput = Schema.Struct({
  threadId: ThreadId,
  checkpointTurnCount: NonNegativeInt,
});
const ProjectionFullThreadDiffContextRowSchema = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  workspaceRoot: Schema.String,
  worktreePath: Schema.NullOr(Schema.String),
  latestCheckpointTurnCount: Schema.NullOr(NonNegativeInt),
  toCheckpointRef: Schema.NullOr(CheckpointRef),
});

const REQUIRED_SNAPSHOT_PROJECTORS = [
  ORCHESTRATION_PROJECTOR_NAMES.projects,
  ORCHESTRATION_PROJECTOR_NAMES.threads,
  ORCHESTRATION_PROJECTOR_NAMES.threadMessages,
  ORCHESTRATION_PROJECTOR_NAMES.threadProposedPlans,
  ORCHESTRATION_PROJECTOR_NAMES.threadActivities,
  ORCHESTRATION_PROJECTOR_NAMES.threadSessions,
  ORCHESTRATION_PROJECTOR_NAMES.checkpoints,
] as const;

function maxIso(left: string | null, right: string): string {
  if (left === null) {
    return right;
  }
  return left > right ? left : right;
}

function escapeLikePattern(value: string): string {
  return value.replaceAll("!", "!!").replaceAll("%", "!%").replaceAll("_", "!_");
}

function foldAsciiCase(value: string): string {
  return value.replace(/[A-Z]/g, (character) => character.toLowerCase());
}

function buildSearchSnippet(text: string, query: string): string {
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

function computeSnapshotSequence(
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

function mapLatestTurn(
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

const LATEST_TOOL_SUMMARY_MAX_CHARS = 140;

const GENERIC_TOOL_HEADINGS = new Set([
  "tool",
  "tool call",
  "tool completed",
  "tool started",
  "tool updated",
]);

function collapseSingleLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function truncateToolSummary(value: string, maxChars = LATEST_TOOL_SUMMARY_MAX_CHARS): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, maxChars - 1).trimEnd()}…`;
}

function stripTrailingToolExitCode(value: string): string {
  return value.replace(/\s*<exited with exit code \d+>\s*$/i, "").trim();
}

function readNestedCommand(payload: Record<string, unknown>): string | null {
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

function buildLatestToolSummaryByThread(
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

function mapPendingWork(row: {
  readonly pendingWorkKind?: string | null;
  readonly pendingWorkState?: string | null;
  readonly pendingWorkSince?: string | null;
}): OrchestrationThreadPendingWork | null {
  return row.pendingWorkKind != null && row.pendingWorkState != null && row.pendingWorkSince != null
    ? {
        kind: row.pendingWorkKind,
        state: row.pendingWorkState,
        since: row.pendingWorkSince,
      }
    : null;
}

function mapBackgroundTasks(row: {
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

function mapSessionRow(
  row: Schema.Schema.Type<typeof ProjectionThreadSessionDbRowSchema>,
): OrchestrationSession {
  return {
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

function mapProjectShellRow(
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

function mapProposedPlanRow(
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

function mapMessageRow(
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
 * States each held message's queue status from the durable obligations.
 *
 * Only held ids are stamped, and only when an obligation actually says
 * something: everything else is left untouched, so the field never has to mean
 * anything for an ordinary message and an obligation pruned after its
 * retention window leaves the client on its existing receipt-based fallback
 * rather than on a guess.
 */
function stampHeldMessageQueueState(
  messages: ReadonlyArray<OrchestrationMessage>,
  queueStateByMessageId: ReadonlyMap<string, "queued" | "delivered" | "removed">,
): ReadonlyArray<OrchestrationMessage> {
  return messages.map((message) => {
    if (!isHeldMessageId(message.id)) return message;
    const queueState = queueStateByMessageId.get(message.id);
    return queueState === undefined ? message : { ...message, queueState };
  });
}

function heldMessageQueueStates(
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
function clientHeldMessageQueueStates(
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
function heldMessageReceiptStates(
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

function mapActivityRow(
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
const SNAPSHOT_RAW_OUTPUT_MAX_CHARS = 2_048;

/** Turns read back from the active one looking for the input that began its work. */
const TURN_PROVENANCE_TURN_LIMIT = 64;
/** Turns read back past that look-back, for their inputs, when it found no beginning. */
const TURN_PROVENANCE_MESSAGE_SCAN_LIMIT = 512;
/** Of those, the newest few that are not Agent-loop prompts, checked one by one. */
const TURN_PROVENANCE_ORIGIN_CANDIDATES = 8;
/** Approval answers followed back to the work that asked, one inside another. */
const TURN_PROVENANCE_APPROVAL_HOPS = 4;
/** User-input requests read back, newest first, for the one an approval answer answers. */
const TURN_PROVENANCE_REQUEST_SCAN_LIMIT = 256;
/** Distinct senders reported for one stretch of work. */
const TURN_PROVENANCE_SENDER_LIMIT = 32;
/** Side-chat family members whose own work a sender may be resolved through. */
const TURN_PROVENANCE_FAMILY_HOPS = 4;
/** App-authored prompts are short; longer inputs are never read in full here. */
const TURN_INPUT_SHORT_TEXT_CHARS = 512;

/**
 * Whether a turn's input carries on the work before it instead of starting
 * work of its own: Agent-mode continuations, resumes, blocker notices and tab
 * cleanup are app-authored, the person's answer to an action approval goes
 * back to the work that asked, and a turn with no input message is the
 * provider carrying on. A scheduled task run is new work the person set up.
 */
function continuesEarlierWork(input: {
  readonly messageId: string | null;
  readonly inputOrigin: string | null;
  readonly shortText: string | null;
}): boolean {
  if (input.messageId === null) return true;
  if (isVmAgentTaskPromptMessageId(input.messageId)) return false;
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
 * `rawOutput.content`/`.stdout`; the mobile and shared clients never read the
 * field at all.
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

function taskTitleFromRow(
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

function toPersistenceSqlOrDecodeError(sqlOperation: string, decodeOperation: string) {
  return (cause: unknown): ProjectionRepositoryError =>
    Schema.isSchemaError(cause)
      ? toPersistenceDecodeError(decodeOperation)(cause)
      : toPersistenceSqlError(sqlOperation)(cause);
}

const makeProjectionSnapshotQuery = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const activityFullOutputRepository = yield* ActivityFullOutputRepository;
  const repositoryIdentityResolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const repositoryIdentityResolutionConcurrency = 4;
  const resolveRepositoryIdentitiesForProjects = Effect.fn(
    "ProjectionSnapshotQuery.resolveRepositoryIdentitiesForProjects",
  )(function* (
    projectRows: ReadonlyArray<Schema.Schema.Type<typeof ProjectionProjectDbRowSchema>>,
    options?: {
      readonly includeDeleted?: boolean;
    },
  ) {
    const filteredProjectRows =
      options?.includeDeleted === true
        ? projectRows
        : projectRows.filter((row) => row.deletedAt === null);
    const uniqueWorkspaceRoots = [...new Set(filteredProjectRows.map((row) => row.workspaceRoot))];
    const repositoryIdentityByWorkspaceRoot = new Map(
      yield* Effect.forEach(
        uniqueWorkspaceRoots,
        (workspaceRoot) =>
          repositoryIdentityResolver
            .resolve(workspaceRoot)
            .pipe(Effect.map((identity) => [workspaceRoot, identity] as const)),
        { concurrency: repositoryIdentityResolutionConcurrency },
      ),
    );

    return new Map(
      filteredProjectRows.map((row) => [
        row.projectId,
        repositoryIdentityByWorkspaceRoot.get(row.workspaceRoot) ?? null,
      ]),
    );
  });

  const listProjectRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionProjectDbRowSchema,
    execute: () =>
      sql`
        SELECT
          project_id AS "projectId",
          title,
          workspace_root AS "workspaceRoot",
          default_model_selection_json AS "defaultModelSelection",
          scripts_json AS "scripts",
          created_at AS "createdAt",
          updated_at AS "updatedAt",
          deleted_at AS "deletedAt"
        FROM projection_projects
        ORDER BY created_at ASC, project_id ASC
      `,
  });

  const listThreadRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadDbRowSchema,
    execute: () =>
      sql`
        SELECT
          thread_id AS "threadId",
          project_id AS "projectId",
          title,
          previous_titles_json AS "previousTitles",
          created_by_thread_id AS "createdByThreadId",
          browser_profile_thread_id AS "browserProfileThreadId",
          is_side_chat AS "isSideChat",
          side_chat_parent_thread_id AS "sideChatParentThreadId",
          model_selection_json AS "modelSelection",
          runtime_mode AS "runtimeMode",
          interaction_mode AS "interactionMode",
          branch,
          worktree_path AS "worktreePath",
          latest_turn_id AS "latestTurnId",
          created_at AS "createdAt",
          updated_at AS "updatedAt",
          archived_at AS "archivedAt",
          settled_override AS "settledOverride",
          settled_at AS "settledAt",
          snoozed_until AS "snoozedUntil",
          snoozed_at AS "snoozedAt",
          latest_user_message_at AS "latestUserMessageAt",
          pending_approval_count AS "pendingApprovalCount",
          pending_user_input_count AS "pendingUserInputCount",
          has_actionable_proposed_plan AS "hasActionableProposedPlan",
          pending_work_kind AS "pendingWorkKind",
          pending_work_state AS "pendingWorkState",
          pending_work_since AS "pendingWorkSince",
          background_task_count AS "backgroundTaskCount",
          background_tasks_started_at AS "backgroundTasksStartedAt",
          background_tasks_activity_at AS "backgroundTasksActivityAt",
          deleted_at AS "deletedAt"
        FROM projection_threads
        ORDER BY created_at ASC, thread_id ASC
      `,
  });

  const listActiveThreadRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadDbRowSchema,
    execute: () =>
      sql`
        SELECT
          thread_id AS "threadId",
          project_id AS "projectId",
          title,
          previous_titles_json AS "previousTitles",
          created_by_thread_id AS "createdByThreadId",
          browser_profile_thread_id AS "browserProfileThreadId",
          is_side_chat AS "isSideChat",
          side_chat_parent_thread_id AS "sideChatParentThreadId",
          model_selection_json AS "modelSelection",
          runtime_mode AS "runtimeMode",
          interaction_mode AS "interactionMode",
          branch,
          worktree_path AS "worktreePath",
          latest_turn_id AS "latestTurnId",
          created_at AS "createdAt",
          updated_at AS "updatedAt",
          archived_at AS "archivedAt",
          settled_override AS "settledOverride",
          settled_at AS "settledAt",
          snoozed_until AS "snoozedUntil",
          snoozed_at AS "snoozedAt",
          latest_user_message_at AS "latestUserMessageAt",
          pending_approval_count AS "pendingApprovalCount",
          pending_user_input_count AS "pendingUserInputCount",
          has_actionable_proposed_plan AS "hasActionableProposedPlan",
          pending_work_kind AS "pendingWorkKind",
          pending_work_state AS "pendingWorkState",
          pending_work_since AS "pendingWorkSince",
          background_task_count AS "backgroundTaskCount",
          background_tasks_started_at AS "backgroundTasksStartedAt",
          background_tasks_activity_at AS "backgroundTasksActivityAt",
          deleted_at AS "deletedAt"
        FROM projection_threads
        WHERE deleted_at IS NULL
          AND archived_at IS NULL
        ORDER BY project_id ASC, created_at ASC, thread_id ASC
      `,
  });

  const listArchivedThreadRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadDbRowSchema,
    execute: () =>
      sql`
        SELECT
          thread_id AS "threadId",
          project_id AS "projectId",
          title,
          previous_titles_json AS "previousTitles",
          created_by_thread_id AS "createdByThreadId",
          browser_profile_thread_id AS "browserProfileThreadId",
          is_side_chat AS "isSideChat",
          side_chat_parent_thread_id AS "sideChatParentThreadId",
          model_selection_json AS "modelSelection",
          runtime_mode AS "runtimeMode",
          interaction_mode AS "interactionMode",
          branch,
          worktree_path AS "worktreePath",
          latest_turn_id AS "latestTurnId",
          created_at AS "createdAt",
          updated_at AS "updatedAt",
          archived_at AS "archivedAt",
          settled_override AS "settledOverride",
          settled_at AS "settledAt",
          snoozed_until AS "snoozedUntil",
          snoozed_at AS "snoozedAt",
          latest_user_message_at AS "latestUserMessageAt",
          pending_approval_count AS "pendingApprovalCount",
          pending_user_input_count AS "pendingUserInputCount",
          has_actionable_proposed_plan AS "hasActionableProposedPlan",
          pending_work_kind AS "pendingWorkKind",
          pending_work_state AS "pendingWorkState",
          pending_work_since AS "pendingWorkSince",
          background_task_count AS "backgroundTaskCount",
          background_tasks_started_at AS "backgroundTasksStartedAt",
          background_tasks_activity_at AS "backgroundTasksActivityAt",
          deleted_at AS "deletedAt"
        FROM projection_threads
        WHERE deleted_at IS NULL
          AND archived_at IS NOT NULL
        ORDER BY project_id ASC, archived_at DESC, thread_id DESC
      `,
  });

  const listThreadMessageRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadMessageDbRowSchema,
    execute: () =>
      sql`
        SELECT
          message_id AS "messageId",
          thread_id AS "threadId",
          turn_id AS "turnId",
          role,
          text,
          input_origin AS "inputOrigin",
          sender_thread_id AS "senderThreadId",
          sender_thread_title AS "senderThreadTitle",
          delegation_id AS "delegationId",
          voice_transcript AS "voiceTranscript",
          reply_to_message_id AS "replyToMessageId",
          reply_to_excerpt AS "replyToExcerpt",
          attachments_json AS "attachments",
          is_streaming AS "isStreaming",
          created_at AS "createdAt",
          updated_at AS "updatedAt"
        FROM projection_thread_messages
        ORDER BY thread_id ASC, created_at ASC, message_id ASC
      `,
  });

  const listThreadProposedPlanRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadProposedPlanDbRowSchema,
    execute: () =>
      sql`
        SELECT
          plan_id AS "planId",
          thread_id AS "threadId",
          turn_id AS "turnId",
          plan_markdown AS "planMarkdown",
          implemented_at AS "implementedAt",
          implementation_thread_id AS "implementationThreadId",
          closed_at AS "closedAt",
          created_at AS "createdAt",
          updated_at AS "updatedAt"
        FROM projection_thread_proposed_plans
        ORDER BY thread_id ASC, created_at ASC, plan_id ASC
      `,
  });

  const listThreadActivityRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadActivityDbRowSchema,
    execute: () =>
      sql`
        SELECT
          activity_id AS "activityId",
          thread_id AS "threadId",
          turn_id AS "turnId",
          tone,
          kind,
          summary,
          payload_json AS "payload",
          sequence,
          created_at AS "createdAt"
        FROM projection_thread_activities
        ORDER BY
          thread_id ASC,
          sequence ASC,
          created_at ASC,
          activity_id ASC
      `,
  });

  const listThreadSessionRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadSessionDbRowSchema,
    execute: () =>
      sql`
        SELECT
          thread_id AS "threadId",
          status,
          provider_name AS "providerName",
          provider_instance_id AS "providerInstanceId",
          provider_session_id AS "providerSessionId",
          provider_thread_id AS "providerThreadId",
          runtime_mode AS "runtimeMode",
          active_turn_id AS "activeTurnId",
          last_error AS "lastError",
          failure_kind AS "failureKind",
          updated_at AS "updatedAt"
        FROM projection_thread_sessions
        ORDER BY thread_id ASC
      `,
  });

  const listActiveThreadSessionRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadSessionDbRowSchema,
    execute: () =>
      sql`
        SELECT
          sessions.thread_id AS "threadId",
          sessions.status,
          sessions.provider_name AS "providerName",
          sessions.provider_instance_id AS "providerInstanceId",
          sessions.provider_session_id AS "providerSessionId",
          sessions.provider_thread_id AS "providerThreadId",
          sessions.runtime_mode AS "runtimeMode",
          sessions.active_turn_id AS "activeTurnId",
          sessions.last_error AS "lastError",
          sessions.failure_kind AS "failureKind",
          sessions.updated_at AS "updatedAt"
        FROM projection_thread_sessions sessions
        INNER JOIN projection_threads threads
          ON threads.thread_id = sessions.thread_id
        WHERE threads.deleted_at IS NULL
          AND threads.archived_at IS NULL
        ORDER BY sessions.thread_id ASC
      `,
  });

  const listArchivedThreadSessionRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionThreadSessionDbRowSchema,
    execute: () =>
      sql`
        SELECT
          sessions.thread_id AS "threadId",
          sessions.status,
          sessions.provider_name AS "providerName",
          sessions.provider_instance_id AS "providerInstanceId",
          sessions.provider_session_id AS "providerSessionId",
          sessions.provider_thread_id AS "providerThreadId",
          sessions.runtime_mode AS "runtimeMode",
          sessions.active_turn_id AS "activeTurnId",
          sessions.last_error AS "lastError",
          sessions.failure_kind AS "failureKind",
          sessions.updated_at AS "updatedAt"
        FROM projection_thread_sessions sessions
        INNER JOIN projection_threads threads
          ON threads.thread_id = sessions.thread_id
        WHERE threads.deleted_at IS NULL
          AND threads.archived_at IS NOT NULL
        ORDER BY sessions.thread_id ASC
      `,
  });

  const listCheckpointRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionCheckpointDbRowSchema,
    execute: () =>
      sql`
        SELECT
          thread_id AS "threadId",
          turn_id AS "turnId",
          checkpoint_turn_count AS "checkpointTurnCount",
          checkpoint_ref AS "checkpointRef",
          checkpoint_status AS "status",
          checkpoint_files_json AS "files",
          assistant_message_id AS "assistantMessageId",
          completed_at AS "completedAt"
        FROM projection_turns
        WHERE checkpoint_turn_count IS NOT NULL
        ORDER BY thread_id ASC, checkpoint_turn_count ASC
      `,
  });

  const listLatestTurnRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionLatestTurnDbRowSchema,
    execute: () =>
      sql`
        SELECT
          turns.thread_id AS "threadId",
          turns.turn_id AS "turnId",
          turns.state,
          turns.requested_at AS "requestedAt",
          turns.started_at AS "startedAt",
          turns.completed_at AS "completedAt",
          turns.assistant_message_id AS "assistantMessageId",
          turns.source_proposed_plan_thread_id AS "sourceProposedPlanThreadId",
          turns.source_proposed_plan_id AS "sourceProposedPlanId"
        FROM projection_threads threads
        CROSS JOIN projection_turns turns
          ON turns.thread_id = threads.thread_id
          AND turns.turn_id = COALESCE(
            threads.latest_turn_id,
            (
              SELECT candidate.turn_id
              FROM projection_turns candidate
              WHERE candidate.thread_id = threads.thread_id
                AND candidate.turn_id IS NOT NULL
              ORDER BY COALESCE(candidate.started_at, candidate.requested_at) DESC, candidate.row_id DESC
              LIMIT 1
            )
          )
        ORDER BY turns.thread_id ASC
      `,
  });

  const listActiveLatestTurnRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionLatestTurnDbRowSchema,
    execute: () =>
      sql`
        SELECT
          turns.thread_id AS "threadId",
          turns.turn_id AS "turnId",
          turns.state,
          turns.requested_at AS "requestedAt",
          turns.started_at AS "startedAt",
          turns.completed_at AS "completedAt",
          turns.assistant_message_id AS "assistantMessageId",
          turns.source_proposed_plan_thread_id AS "sourceProposedPlanThreadId",
          turns.source_proposed_plan_id AS "sourceProposedPlanId"
        FROM projection_threads threads
        CROSS JOIN projection_turns turns
          ON turns.thread_id = threads.thread_id
          AND turns.turn_id = COALESCE(
            threads.latest_turn_id,
            (
              SELECT candidate.turn_id
              FROM projection_turns candidate
              WHERE candidate.thread_id = threads.thread_id
                AND candidate.turn_id IS NOT NULL
              ORDER BY COALESCE(candidate.started_at, candidate.requested_at) DESC, candidate.row_id DESC
              LIMIT 1
            )
          )
        WHERE threads.deleted_at IS NULL
          AND threads.archived_at IS NULL
        ORDER BY turns.thread_id ASC
      `,
  });

  const listArchivedLatestTurnRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionLatestTurnDbRowSchema,
    execute: () =>
      sql`
        SELECT
          turns.thread_id AS "threadId",
          turns.turn_id AS "turnId",
          turns.state,
          turns.requested_at AS "requestedAt",
          turns.started_at AS "startedAt",
          turns.completed_at AS "completedAt",
          turns.assistant_message_id AS "assistantMessageId",
          turns.source_proposed_plan_thread_id AS "sourceProposedPlanThreadId",
          turns.source_proposed_plan_id AS "sourceProposedPlanId"
        FROM projection_threads threads
        CROSS JOIN projection_turns turns
          ON turns.thread_id = threads.thread_id
          AND turns.turn_id = COALESCE(
            threads.latest_turn_id,
            (
              SELECT candidate.turn_id
              FROM projection_turns candidate
              WHERE candidate.thread_id = threads.thread_id
                AND candidate.turn_id IS NOT NULL
              ORDER BY COALESCE(candidate.started_at, candidate.requested_at) DESC, candidate.row_id DESC
              LIMIT 1
            )
          )
        WHERE threads.deleted_at IS NULL
          AND threads.archived_at IS NOT NULL
        ORDER BY turns.thread_id ASC
      `,
  });

  // Verified via EXPLAIN QUERY PLAN: SQLite evaluates each correlated scalar
  // subquery once per active thread as a covering-index LIMIT 1 seek on
  // `idx_projection_thread_activities_thread_kind_created_id`, then joins
  // `latest` by PRIMARY KEY (`activity_id=?`).
  const listActiveLatestToolRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionLatestToolDbRowSchema,
    execute: () =>
      sql`
        SELECT
          threads.thread_id AS "threadId",
          latest.summary AS "summary",
          latest.payload_json AS "payloadJson",
          latest.created_at AS "createdAt",
          latest.activity_id AS "activityId"
        FROM projection_threads threads
        JOIN projection_thread_activities latest
          ON latest.thread_id = threads.thread_id
          AND latest.activity_id IN (
            (SELECT a.activity_id FROM projection_thread_activities a WHERE a.thread_id = threads.thread_id AND a.kind = 'tool.completed' ORDER BY a.created_at DESC, a.activity_id DESC LIMIT 1),
            (SELECT a.activity_id FROM projection_thread_activities a WHERE a.thread_id = threads.thread_id AND a.kind = 'tool.updated' ORDER BY a.created_at DESC, a.activity_id DESC LIMIT 1),
            (SELECT a.activity_id FROM projection_thread_activities a WHERE a.thread_id = threads.thread_id AND a.kind = 'tool.started' ORDER BY a.created_at DESC, a.activity_id DESC LIMIT 1)
          )
        WHERE threads.deleted_at IS NULL
          AND threads.archived_at IS NULL
      `,
  });

  const listArchivedLatestToolRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionLatestToolDbRowSchema,
    execute: () =>
      sql`
        SELECT
          threads.thread_id AS "threadId",
          latest.summary AS "summary",
          latest.payload_json AS "payloadJson",
          latest.created_at AS "createdAt",
          latest.activity_id AS "activityId"
        FROM projection_threads threads
        JOIN projection_thread_activities latest
          ON latest.thread_id = threads.thread_id
          AND latest.activity_id IN (
            (SELECT a.activity_id FROM projection_thread_activities a WHERE a.thread_id = threads.thread_id AND a.kind = 'tool.completed' ORDER BY a.created_at DESC, a.activity_id DESC LIMIT 1),
            (SELECT a.activity_id FROM projection_thread_activities a WHERE a.thread_id = threads.thread_id AND a.kind = 'tool.updated' ORDER BY a.created_at DESC, a.activity_id DESC LIMIT 1),
            (SELECT a.activity_id FROM projection_thread_activities a WHERE a.thread_id = threads.thread_id AND a.kind = 'tool.started' ORDER BY a.created_at DESC, a.activity_id DESC LIMIT 1)
          )
        WHERE threads.deleted_at IS NULL
          AND threads.archived_at IS NOT NULL
      `,
  });

  const listProjectionStateRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectionStateDbRowSchema,
    execute: () =>
      sql`
        SELECT
          projector,
          last_applied_sequence AS "lastAppliedSequence",
          updated_at AS "updatedAt"
        FROM projection_state
      `,
  });

  const readProjectionCounts = SqlSchema.findOne({
    Request: Schema.Void,
    Result: ProjectionCountsRowSchema,
    execute: () =>
      sql`
        SELECT
          (SELECT COUNT(*) FROM projection_projects) AS "projectCount",
          (SELECT COUNT(*) FROM projection_threads) AS "threadCount"
      `,
  });

  const searchActiveThreadTitleRows = SqlSchema.findAll({
    Request: Schema.Struct({ pattern: Schema.String, limit: Schema.Int }),
    Result: ProjectionThreadSearchRow,
    execute: ({ pattern, limit }) =>
      sql`
        SELECT
          threads.thread_id AS "threadId",
          threads.project_id AS "projectId",
          'user' AS source,
          threads.title AS "matchText",
          threads.updated_at AS "messageCreatedAt",
          threads.title AS "threadTitle",
          threads.archived_at IS NOT NULL AS archived
        FROM projection_threads AS threads
        INNER JOIN projection_projects AS projects
          ON projects.project_id = threads.project_id
        WHERE threads.deleted_at IS NULL
          AND projects.deleted_at IS NULL
          AND threads.title LIKE ${pattern} ESCAPE '!'
        ORDER BY
          archived ASC,
          threads.updated_at DESC,
          threads.thread_id ASC
        LIMIT ${limit}
      `,
  });

  const searchActiveThreadRows = SqlSchema.findAll({
    Request: ProjectionThreadSearchRequest,
    Result: ProjectionThreadSearchRow,
    execute: ({ pattern, ftsQuery, limit }) =>
      sql`
        WITH ranked AS (
          SELECT
            threads.thread_id AS thread_id,
            threads.project_id AS project_id,
            threads.title AS thread_title,
            threads.archived_at IS NOT NULL AS archived,
            CASE messages.role
              WHEN 'user' THEN 'user'
              ELSE 'assistant'
            END AS source,
            messages.text AS match_text,
            messages.created_at AS message_created_at,
            CASE messages.role
              WHEN 'user' THEN 0
              ELSE 1
            END AS match_rank,
            threads.updated_at AS thread_updated_at,
            ROW_NUMBER() OVER (
              PARTITION BY threads.thread_id
              ORDER BY
                CASE messages.role
                  WHEN 'user' THEN 0
                  ELSE 1
                END ASC,
                messages.created_at DESC,
                messages.message_id ASC
            ) AS thread_match_rank
          FROM projection_thread_messages AS messages
          INNER JOIN projection_threads AS threads
            ON threads.thread_id = messages.thread_id
          INNER JOIN projection_projects AS projects
            ON projects.project_id = threads.project_id
          WHERE threads.deleted_at IS NULL
            AND projects.deleted_at IS NULL
            AND messages.is_streaming = 0
            AND (
              messages.role = 'user'
              OR (
                messages.role = 'assistant'
                AND messages.message_id IN (
                  SELECT turns.assistant_message_id
                  FROM projection_turns AS turns
                  WHERE turns.assistant_message_id IS NOT NULL
                )
              )
            )
            AND messages.rowid IN (
              SELECT rowid
              FROM projection_thread_messages_fts
              WHERE projection_thread_messages_fts MATCH ${ftsQuery ?? ""}
            )
            AND messages.text LIKE ${pattern} ESCAPE '!'
        )
        SELECT
          thread_id AS "threadId",
          project_id AS "projectId",
          source,
          match_text AS "matchText",
          message_created_at AS "messageCreatedAt",
          thread_title AS "threadTitle",
          archived
        FROM ranked
        WHERE thread_match_rank = 1
        ORDER BY
          archived ASC,
          match_rank ASC,
          thread_updated_at DESC,
          thread_id ASC
        LIMIT ${limit}
      `,
  });

  const getActiveProjectRowByWorkspaceRoot = SqlSchema.findOneOption({
    Request: WorkspaceRootLookupInput,
    Result: ProjectionProjectLookupRowSchema,
    execute: ({ workspaceRoot }) =>
      sql`
        SELECT
          project_id AS "projectId",
          title,
          workspace_root AS "workspaceRoot",
          default_model_selection_json AS "defaultModelSelection",
          scripts_json AS "scripts",
          created_at AS "createdAt",
          updated_at AS "updatedAt",
          deleted_at AS "deletedAt"
        FROM projection_projects
        WHERE workspace_root = ${workspaceRoot}
          AND deleted_at IS NULL
        ORDER BY created_at ASC, project_id ASC
        LIMIT 1
      `,
  });

  const getActiveProjectRowById = SqlSchema.findOneOption({
    Request: ProjectIdLookupInput,
    Result: ProjectionProjectLookupRowSchema,
    execute: ({ projectId }) =>
      sql`
        SELECT
          project_id AS "projectId",
          title,
          workspace_root AS "workspaceRoot",
          default_model_selection_json AS "defaultModelSelection",
          scripts_json AS "scripts",
          created_at AS "createdAt",
          updated_at AS "updatedAt",
          deleted_at AS "deletedAt"
        FROM projection_projects
        WHERE project_id = ${projectId}
          AND deleted_at IS NULL
        LIMIT 1
      `,
  });

  const getFirstActiveThreadIdByProject = SqlSchema.findOneOption({
    Request: ProjectIdLookupInput,
    Result: ProjectionThreadIdLookupRowSchema,
    execute: ({ projectId }) =>
      sql`
        SELECT
          thread_id AS "threadId"
        FROM projection_threads
        WHERE project_id = ${projectId}
          AND deleted_at IS NULL
          AND archived_at IS NULL
        ORDER BY created_at ASC, thread_id ASC
        LIMIT 1
      `,
  });

  const getThreadCheckpointContextThreadRow = SqlSchema.findOneOption({
    Request: ThreadIdLookupInput,
    Result: ProjectionThreadCheckpointContextThreadRowSchema,
    execute: ({ threadId }) =>
      sql`
        SELECT
          threads.thread_id AS "threadId",
          threads.project_id AS "projectId",
          projects.workspace_root AS "workspaceRoot",
          threads.worktree_path AS "worktreePath"
        FROM projection_threads AS threads
        INNER JOIN projection_projects AS projects
          ON projects.project_id = threads.project_id
        WHERE threads.thread_id = ${threadId}
          AND threads.deleted_at IS NULL
        LIMIT 1
      `,
  });

  const getActiveThreadRowById = SqlSchema.findOneOption({
    Request: ThreadIdLookupInput,
    Result: ProjectionThreadDbRowSchema,
    execute: ({ threadId }) =>
      sql`
        SELECT
          thread_id AS "threadId",
          project_id AS "projectId",
          title,
          previous_titles_json AS "previousTitles",
          created_by_thread_id AS "createdByThreadId",
          browser_profile_thread_id AS "browserProfileThreadId",
          is_side_chat AS "isSideChat",
          side_chat_parent_thread_id AS "sideChatParentThreadId",
          model_selection_json AS "modelSelection",
          runtime_mode AS "runtimeMode",
          interaction_mode AS "interactionMode",
          branch,
          worktree_path AS "worktreePath",
          latest_turn_id AS "latestTurnId",
          created_at AS "createdAt",
          updated_at AS "updatedAt",
          archived_at AS "archivedAt",
          settled_override AS "settledOverride",
          settled_at AS "settledAt",
          snoozed_until AS "snoozedUntil",
          snoozed_at AS "snoozedAt",
          latest_user_message_at AS "latestUserMessageAt",
          pending_approval_count AS "pendingApprovalCount",
          pending_user_input_count AS "pendingUserInputCount",
          has_actionable_proposed_plan AS "hasActionableProposedPlan",
          pending_work_kind AS "pendingWorkKind",
          pending_work_state AS "pendingWorkState",
          pending_work_since AS "pendingWorkSince",
          background_task_count AS "backgroundTaskCount",
          background_tasks_started_at AS "backgroundTasksStartedAt",
          background_tasks_activity_at AS "backgroundTasksActivityAt",
          deleted_at AS "deletedAt"
        FROM projection_threads
        WHERE thread_id = ${threadId}
          AND deleted_at IS NULL
          AND archived_at IS NULL
        LIMIT 1
      `,
  });

  const getLatestTurnStartContextRow = SqlSchema.findOneOption({
    Request: ThreadIdLookupInput,
    Result: ProjectionLatestTurnStartContextRowSchema,
    execute: ({ threadId }) =>
      sql`
        SELECT
          json_extract(events.payload_json, '$.interactionMode') AS "interactionMode"
        FROM projection_threads threads
        JOIN projection_turns turns
          ON turns.thread_id = threads.thread_id
          AND turns.turn_id = COALESCE(
            threads.latest_turn_id,
            (
              SELECT candidate.turn_id
              FROM projection_turns candidate
              WHERE candidate.thread_id = threads.thread_id
                AND candidate.turn_id IS NOT NULL
              ORDER BY COALESCE(candidate.started_at, candidate.requested_at) DESC, candidate.row_id DESC
              LIMIT 1
            )
          )
        JOIN orchestration_events events
          ON events.aggregate_kind = 'thread'
          AND events.stream_id = threads.thread_id
          AND events.event_type = 'thread.turn-start-requested'
          AND json_extract(events.payload_json, '$.messageId') = COALESCE(
            turns.pending_message_id,
            (
              SELECT prior.pending_message_id
              FROM projection_turns AS prior
              WHERE prior.thread_id = turns.thread_id
                AND prior.turn_id IS NOT NULL
                AND prior.turn_id <> turns.turn_id
                AND prior.pending_message_id IS NOT NULL
                AND prior.row_id < turns.row_id
              ORDER BY prior.row_id DESC
              LIMIT 1
            )
          )
        WHERE threads.thread_id = ${threadId}
          AND threads.deleted_at IS NULL
        ORDER BY events.sequence DESC
        LIMIT 1
      `,
  });

  /**
   * Delivery receipts straight from the activity projection, unbounded.
   *
   * The carry walk in ProviderCommandReactor decides "was this message already
   * delivered?" and its other answer - did the message start a provider turn -
   * is durable. A message steered into an ALREADY-RUNNING turn never starts one,
   * so its only proof is a `message.delivered` (or `provider.queue.promoted`)
   * activity, and reading that from the bounded thread snapshot made the proof
   * age out: THREAD_DETAIL_SNAPSHOT_ACTIVITY_LIMIT is 200 rows, which on a
   * tool-heavy thread is minutes against a 45-minute carry window. Once the
   * receipt scrolled out the message looked undelivered again and was re-folded
   * into every later turn, so the same text arrived two, three, N times.
   *
   * Indexed by (thread_id, kind, created_at, activity_id) - migration 036.
   * Control actions instead use the indexed event-log range: activity sequence
   * is a provider-session cursor and cannot be compared with command order.
   */
  const getDeliveredMessageRows = SqlSchema.findAll({
    Request: Schema.Struct({
      ...ThreadDeliveredMessagesInput.fields,
      sequenceWindow: Schema.optionalKey(
        Schema.Struct({
          after: NonNegativeInt,
          before: NonNegativeInt,
        }),
      ),
    }),
    Result: ProjectionDeliveredMessageRowSchema,
    execute: ({ threadId, since, sequenceWindow }) =>
      sequenceWindow === undefined
        ? sql`
            SELECT kind, payload_json AS "payload"
            FROM projection_thread_activities
            WHERE thread_id = ${threadId}
              AND kind IN ('message.delivered', 'provider.queue.promoted')
              AND created_at >= ${since}
          `
        : sql`
            SELECT json_extract(payload_json, '$.activity.kind') AS kind,
              json_extract(payload_json, '$.activity.payload') AS "payload"
            FROM orchestration_events
            WHERE aggregate_kind = 'thread' AND stream_id = ${threadId}
              AND sequence > ${sequenceWindow.after}
              AND sequence < ${sequenceWindow.before}
              AND event_type = 'thread.activity-appended'
              AND json_extract(payload_json, '$.activity.kind')
                IN ('message.delivered', 'provider.queue.promoted')
          `,
  });

  /**
   * Every delivery and removal receipt since `since`, for
   * {@link heldMessageReceiptStates}. A few thousand small rows on the largest
   * thread; pinned to the kind index so it never walks the thread's activities.
   */
  const listHeldMessageReceiptRows = SqlSchema.findAll({
    Request: ThreadDeliveredMessagesInput,
    Result: ProjectionDeliveredMessageRowSchema,
    execute: ({ threadId, since }) =>
      sql`
        SELECT
          kind,
          payload_json AS "payload"
        FROM projection_thread_activities
          INDEXED BY idx_projection_thread_activities_thread_kind_created_id
        WHERE thread_id = ${threadId}
          AND kind IN (
            'message.delivered',
            'provider.queue.promoted',
            'queue.message-removed',
            'queue.messages-cancelled'
          )
          AND created_at >= ${since}
      `,
  });

  /**
   * Adds every still-queued held message missing from a bounded message
   * window, in send order. A queued message can sit behind any number of
   * newer rows, and the reactor's release loop must still see it.
   */
  const withQueuedHeldMessageRows = (
    threadId: ThreadId,
    windowRows: ReadonlyArray<Schema.Schema.Type<typeof ProjectionThreadMessageDbRowSchema>>,
    obligationRows: Parameters<typeof heldMessageQueueStates>[0],
  ) =>
    Effect.gen(function* () {
      const present = new Set<string>(windowRows.map((row) => row.messageId));
      const missing = [...heldMessageQueueStates(obligationRows)]
        .filter(([messageId, state]) => state === "queued" && !present.has(messageId))
        .map(([messageId]) => MessageId.make(messageId));
      if (missing.length === 0) return windowRows;
      const extra: Array<Schema.Schema.Type<typeof ProjectionThreadMessageDbRowSchema>> = [];
      // Batch in chunks of 500 instead of issuing an N+1 per-message query loop.
      const batchSize = 500;
      for (let offset = 0; offset < missing.length; offset += batchSize) {
        const chunk = missing.slice(offset, offset + batchSize);
        const rows = yield* listThreadMessageRowsByIds({ threadId, messageIds: chunk }).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadDetailById:getQueuedHeldMessage:query",
              "ProjectionSnapshotQuery.getThreadDetailById:getQueuedHeldMessage:decodeRow",
            ),
          ),
        );
        extra.push(...rows);
      }
      return [...extra, ...windowRows].toSorted((left, right) =>
        left.createdAt === right.createdAt
          ? left.messageId.localeCompare(right.messageId)
          : left.createdAt.localeCompare(right.createdAt),
      );
    });

  /**
   * Queue states for the held messages in a window of message rows: the work
   * obligation when one is left, otherwise the receipts. Messages neither can
   * answer stay unstamped, as before — including one whose obligation the
   * projector has not written yet.
   */
  const resolveHeldMessageQueueStates = (
    threadId: ThreadId,
    messageRows: ReadonlyArray<{ readonly messageId: string; readonly createdAt: string }>,
    obligationRows: Parameters<typeof heldMessageQueueStates>[0],
    operation: string,
  ) =>
    Effect.gen(function* () {
      const states = clientHeldMessageQueueStates(obligationRows);
      let since: string | null = null;
      for (const row of messageRows) {
        if (!isHeldMessageId(row.messageId) || states.has(row.messageId)) continue;
        if (since === null || row.createdAt < since) since = row.createdAt;
      }
      if (since === null) return states;
      const receiptRows = yield* listHeldMessageReceiptRows({ threadId, since }).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            `ProjectionSnapshotQuery.${operation}:listHeldReceipts:query`,
            `ProjectionSnapshotQuery.${operation}:listHeldReceipts:decodeRows`,
          ),
        ),
      );
      for (const [messageId, state] of heldMessageReceiptStates(receiptRows)) {
        if (!states.has(messageId)) states.set(messageId, state);
      }
      return states;
    });

  const getThreadTurnStartContextRow = SqlSchema.findOneOption({
    Request: ThreadTurnStartContextLookupInput,
    Result: ProjectionThreadTurnStartContextRowSchema,
    execute: ({ threadId, messageId, targetTurnId }) =>
      sql`
        SELECT
          events.payload_json AS payload,
          events.sequence AS sequence,
          EXISTS (
            SELECT 1
            FROM orchestration_events AS later
            INNER JOIN projection_thread_messages AS later_message
              ON later_message.message_id = json_extract(later.payload_json, '$.messageId')
              AND later_message.thread_id = events.stream_id
              AND later_message.role = 'user'
              -- Scheduled tasks, browser cleanup, and resolved-blocker prompts
              -- use the agent-loop origin but still own the next work slot.
              -- Resumes and queued project cleanup do not supersede active work.
              AND later_message.message_id NOT LIKE 'agent-auto-resume-message:%'
              AND later_message.message_id NOT LIKE 'startup-auto-resume-message:%'
              AND later_message.message_id NOT GLOB ${`${PROJECT_STORAGE_CLEANUP_MESSAGE_ID_PREFIX}*`}
            WHERE later.aggregate_kind = 'thread'
              AND later.stream_id = events.stream_id
              AND later.event_type = 'thread.turn-start-requested'
              -- Editing/removing a queued message withdraws that intent. Its
              -- durable removal receipt must not suppress the active turn's resume.
              AND NOT EXISTS (
                SELECT 1 FROM projection_thread_activities AS removed
                WHERE removed.thread_id = later.stream_id
                  AND removed.kind = 'queue.message-removed'
                  AND json_extract(removed.payload_json, '$.messageId') =
                    json_extract(later.payload_json, '$.messageId')
              )
              AND later.sequence > events.sequence
              -- Delivery receipts come from the activity projection, indexed by
              -- (thread, kind). The same test against the raw event stream walked
              -- every activity event of the thread — an 8-second scan on a
              -- 550k-event thread, paid on every queued delivery before the
              -- provider was even started (2026-09-01), long enough for the user
              -- to press Stop and cancel the message.
              AND NOT EXISTS (
                SELECT 1
                FROM projection_thread_activities AS absorbed
                WHERE absorbed.thread_id = later.stream_id
                  AND absorbed.kind = 'message.delivered'
                  AND json_extract(absorbed.payload_json, '$.messageId') =
                    json_extract(later.payload_json, '$.messageId')
                  AND (
                    (${targetTurnId ?? null} IS NULL AND absorbed.turn_id = source_turn.turn_id)
                    OR (
                      ${targetTurnId ?? null} IS NOT NULL
                      AND EXISTS (
                        SELECT 1
                        FROM projection_turns AS target_turn
                        INNER JOIN projection_turns AS prior_source_turn
                          ON prior_source_turn.row_id = (
                            SELECT candidate.row_id
                            FROM projection_turns AS candidate
                            WHERE candidate.thread_id = target_turn.thread_id
                              AND candidate.turn_id IS NOT NULL
                              AND candidate.pending_message_id =
                                json_extract(events.payload_json, '$.messageId')
                              AND candidate.row_id <= target_turn.row_id
                            ORDER BY candidate.row_id DESC
                            LIMIT 1
                          )
                        INNER JOIN projection_turns AS lineage_turn
                          ON lineage_turn.thread_id = target_turn.thread_id
                          AND lineage_turn.turn_id = absorbed.turn_id
                          AND lineage_turn.row_id >= prior_source_turn.row_id
                          AND lineage_turn.row_id <= target_turn.row_id
                          AND (
                            lineage_turn.row_id = prior_source_turn.row_id
                            OR lineage_turn.pending_message_id IS NULL
                          )
                        WHERE target_turn.thread_id = later.stream_id
                          AND target_turn.turn_id = ${targetTurnId ?? null}
                          AND NOT EXISTS (
                            SELECT 1
                            FROM projection_turns AS intervening
                            WHERE intervening.thread_id = target_turn.thread_id
                              AND intervening.turn_id IS NOT NULL
                              AND intervening.pending_message_id IS NOT NULL
                              AND intervening.row_id > prior_source_turn.row_id
                              AND intervening.row_id <= target_turn.row_id
                          )
                      )
                    )
                  )
              )
          ) AS "hasLaterRealUserTurn",
          source_turn.turn_id AS "providerTurnId",
          source_turn.state AS "providerTurnState"
        FROM orchestration_events AS events
        LEFT JOIN projection_turns AS source_turn
          -- One source message can have several native attempts after recovery.
          -- Match the latest attempt, as getThreadProviderTurnForMessage does,
          -- so its absorbed follow-ups cannot falsely supersede its own resume.
          ON source_turn.row_id = (
            SELECT candidate.row_id
            FROM projection_turns AS candidate
            WHERE candidate.thread_id = events.stream_id
              AND candidate.pending_message_id = json_extract(events.payload_json, '$.messageId')
              AND candidate.turn_id IS NOT NULL
            ORDER BY COALESCE(candidate.started_at, candidate.requested_at) DESC, candidate.row_id DESC
            LIMIT 1
          )
        WHERE events.aggregate_kind = 'thread'
          AND events.stream_id = ${threadId}
          AND events.event_type = 'thread.turn-start-requested'
          AND json_extract(events.payload_json, '$.messageId') = ${messageId}
        ORDER BY events.sequence DESC
        LIMIT 1
      `,
  });

  const getThreadProviderTurnForMessageRow = SqlSchema.findOneOption({
    Request: ThreadMessageLookupInput,
    Result: ProjectionProviderTurnForMessageRowSchema,
    execute: ({ threadId, messageId }) =>
      sql`
        SELECT
          turn_id AS "turnId",
          state,
          pending_message_id AS "sourceMessageId"
        FROM projection_turns
        WHERE thread_id = ${threadId}
          AND pending_message_id = ${messageId}
          AND turn_id IS NOT NULL
        ORDER BY COALESCE(started_at, requested_at) DESC, row_id DESC
        LIMIT 1
      `,
  });

  const getThreadProviderTurnByIdRow = SqlSchema.findOneOption({
    Request: ThreadTurnLookupInput,
    Result: ProjectionProviderTurnByIdRowSchema,
    execute: ({ threadId, turnId }) =>
      sql`
        SELECT
          current_turn.turn_id AS "turnId",
          current_turn.state,
          current_turn.pending_message_id AS "sourceMessageId",
          CASE
            WHEN current_turn.pending_message_id IS NULL THEN (
              SELECT prior_turn.pending_message_id
              FROM projection_turns AS prior_turn
              WHERE prior_turn.thread_id = current_turn.thread_id
                AND prior_turn.turn_id IS NOT NULL
                AND prior_turn.turn_id <> current_turn.turn_id
                AND prior_turn.pending_message_id IS NOT NULL
                AND prior_turn.row_id < current_turn.row_id
              ORDER BY prior_turn.row_id DESC
              LIMIT 1
            )
            ELSE NULL
          END AS "inheritedSourceMessageId"
        FROM projection_turns AS current_turn
        WHERE current_turn.thread_id = ${threadId}
          AND current_turn.turn_id = ${turnId}
        LIMIT 1
      `,
  });

  // The active turn, or the latest turn when none runs, with its input message's delegation.
  const getTurnTriggerRow = SqlSchema.findOneOption({
    Request: ThreadIdLookupInput,
    Result: ProjectionTurnTriggerRowSchema,
    execute: ({ threadId }) => sql`
      SELECT
        turns.state AS "turnState",
        turns.requested_at AS "requestedAt",
        messages.delegation_id AS "delegationId"
      FROM projection_threads AS threads
      LEFT JOIN projection_thread_sessions AS sessions
        ON sessions.thread_id = threads.thread_id
      JOIN projection_turns AS turns
        ON turns.thread_id = threads.thread_id
        AND turns.turn_id = COALESCE(sessions.active_turn_id, threads.latest_turn_id)
      LEFT JOIN projection_thread_messages AS messages
        ON messages.thread_id = turns.thread_id
        AND messages.message_id = turns.pending_message_id
      WHERE threads.thread_id = ${threadId}
        AND threads.deleted_at IS NULL
      LIMIT 1
    `,
  });

  // Started turns requested by a past moment, newest first, with when they ended.
  const listTurnSpansUpTo = SqlSchema.findAll({
    Request: ProjectionTurnTriggerAsOfLookupInput,
    Result: ProjectionTurnSpanRowSchema,
    execute: ({ threadId, asOf }) => sql`
      SELECT
        turns.state AS "turnState",
        turns.requested_at AS "requestedAt",
        turns.completed_at AS "completedAt"
      FROM projection_turns AS turns
      JOIN projection_threads AS threads
        ON threads.thread_id = turns.thread_id
        AND threads.deleted_at IS NULL
      WHERE turns.thread_id = ${threadId}
        AND turns.turn_id IS NOT NULL
        AND turns.requested_at <= ${asOf}
      ORDER BY turns.requested_at DESC, turns.row_id DESC
      LIMIT ${TURN_PROVENANCE_TURN_LIMIT}
    `,
  });

  // Started turns up to a point, newest first, with their input messages.
  const listTurnInputsUpTo = SqlSchema.findAll({
    Request: ProjectionTurnInputsLookupInput,
    Result: ProjectionTurnInputRowSchema,
    execute: ({ threadId, requestedAt }) => sql`
      SELECT
        turns.requested_at AS "requestedAt",
        messages.message_id AS "messageId",
        messages.input_origin AS "inputOrigin",
        CASE
          WHEN length(messages.text) <= ${TURN_INPUT_SHORT_TEXT_CHARS} THEN messages.text
          ELSE NULL
        END AS "shortText",
        messages.created_at AS "createdAt"
      FROM projection_turns AS turns
      LEFT JOIN projection_thread_messages AS messages
        ON messages.thread_id = turns.thread_id
        AND messages.message_id = turns.pending_message_id
      WHERE turns.thread_id = ${threadId}
        AND turns.turn_id IS NOT NULL
        AND turns.requested_at <= ${requestedAt}
      ORDER BY turns.requested_at DESC, turns.row_id DESC
      LIMIT ${TURN_PROVENANCE_TURN_LIMIT}
    `,
  });

  /**
   * The newest inputs of started turns requested at or before a point that
   * are not Agent-loop prompts, newest first: only messages that began a
   * turn, never one steered into a running turn (that joins the work it
   * found). Reads at most TURN_PROVENANCE_MESSAGE_SCAN_LIMIT turns back along
   * the (thread_id, requested_at) index, and the text of only the few it
   * returns.
   */
  const listWorkOriginCandidatesUpTo = SqlSchema.findAll({
    Request: ProjectionWorkOriginLookupInput,
    Result: ProjectionWorkOriginCandidateRowSchema,
    execute: ({ threadId, createdAt }) => sql`
      SELECT
        messages.message_id AS "messageId",
        messages.input_origin AS "inputOrigin",
        CASE
          WHEN length(messages.text) <= ${TURN_INPUT_SHORT_TEXT_CHARS} THEN messages.text
          ELSE NULL
        END AS "shortText",
        messages.created_at AS "createdAt"
      FROM (
        SELECT pending_message_id, requested_at, row_id
        FROM projection_turns
        WHERE thread_id = ${threadId}
          AND turn_id IS NOT NULL
          AND requested_at <= ${createdAt}
        ORDER BY requested_at DESC, row_id DESC
        LIMIT ${TURN_PROVENANCE_MESSAGE_SCAN_LIMIT}
      ) AS recent
      JOIN projection_thread_messages AS messages
        ON messages.thread_id = ${threadId}
        AND messages.message_id = recent.pending_message_id
      WHERE (messages.input_origin IS NOT 'agent-loop' OR messages.message_id LIKE 'vm-task:%')
        AND messages.message_id NOT LIKE ${`${ACTION_APPROVAL_RESPONSE_MESSAGE_ID_PREFIX}%`}
      ORDER BY recent.requested_at DESC, recent.row_id DESC
      LIMIT ${TURN_PROVENANCE_ORIGIN_CANDIDATES}
    `,
  });

  // The oldest of the turns that look-back scans: where work that never
  // showed its beginning is read from, so no sender in reach is missed.
  const getOldestScannedTurn = SqlSchema.findOneOption({
    Request: ProjectionWorkOriginLookupInput,
    Result: ProjectionOldestTurnRowSchema,
    execute: ({ threadId, createdAt }) => sql`
      SELECT MIN(requested_at) AS "requestedAt"
      FROM (
        SELECT requested_at
        FROM projection_turns
        WHERE thread_id = ${threadId}
          AND turn_id IS NOT NULL
          AND requested_at <= ${createdAt}
        ORDER BY requested_at DESC, row_id DESC
        LIMIT ${TURN_PROVENANCE_MESSAGE_SCAN_LIMIT}
      )
    `,
  });

  // When a user-input request was raised, among the thread's newest few,
  // along the (thread_id, kind, created_at) index.
  const getRequestRaisedAt = SqlSchema.findOneOption({
    Request: ProjectionRequestRaisedLookupInput,
    Result: ProjectionRequestRaisedRowSchema,
    execute: ({ threadId, requestId, until }) => sql`
      SELECT created_at AS "createdAt"
      FROM (
        SELECT created_at, payload_json
        FROM projection_thread_activities
        WHERE thread_id = ${threadId}
          AND kind = 'user-input.requested'
          AND created_at <= ${until}
        ORDER BY created_at DESC
        LIMIT ${TURN_PROVENANCE_REQUEST_SCAN_LIMIT}
      )
      WHERE json_extract(payload_json, '$.requestId') = ${requestId}
      ORDER BY created_at DESC
      LIMIT 1
    `,
  });

  // Each chat (or delegation) whose user message reached a thread in a window.
  const listWorkSendersSince = SqlSchema.findAll({
    Request: ProjectionWorkSendersLookupInput,
    Result: ProjectionWorkSenderRowSchema,
    execute: ({ threadId, since, until }) => sql`
      SELECT
        sender_thread_id AS "senderThreadId",
        MAX(delegation_id) AS "delegationId",
        MIN(created_at) AS "firstAt"
      FROM projection_thread_messages
      WHERE thread_id = ${threadId}
        AND role = 'user'
        AND created_at >= ${since}
        ${until === null ? sql`` : sql`AND created_at <= ${until}`}
        AND (sender_thread_id IS NOT NULL OR delegation_id IS NOT NULL)
      GROUP BY sender_thread_id
      ORDER BY MIN(created_at) ASC
      LIMIT ${TURN_PROVENANCE_SENDER_LIMIT}
    `,
  });

  const getSideChatParentRow = SqlSchema.findOneOption({
    Request: ThreadIdLookupInput,
    Result: ProjectionSideChatParentRowSchema,
    execute: ({ threadId }) => sql`
      SELECT
        CASE WHEN is_side_chat = 1 THEN side_chat_parent_thread_id ELSE NULL END
          AS "sideChatParentThreadId"
      FROM projection_threads
      WHERE thread_id = ${threadId}
      LIMIT 1
    `,
  });

  const listThreadMessageRowsByThread = SqlSchema.findAll({
    Request: ThreadIdLookupInput,
    Result: ProjectionThreadMessageDbRowSchema,
    execute: ({ threadId }) =>
      sql`
        SELECT
          message_id AS "messageId",
          thread_id AS "threadId",
          turn_id AS "turnId",
          role,
          text,
          input_origin AS "inputOrigin",
          sender_thread_id AS "senderThreadId",
          sender_thread_title AS "senderThreadTitle",
          delegation_id AS "delegationId",
          voice_transcript AS "voiceTranscript",
          reply_to_message_id AS "replyToMessageId",
          reply_to_excerpt AS "replyToExcerpt",
          attachments_json AS "attachments",
          is_streaming AS "isStreaming",
          created_at AS "createdAt",
          updated_at AS "updatedAt"
        FROM projection_thread_messages
        WHERE thread_id = ${threadId}
        ORDER BY created_at ASC, message_id ASC
      `,
  });

  const listRecentThreadMessageRowsByThread = SqlSchema.findAll({
    Request: ThreadMessageWindowLookupInput,
    Result: ProjectionThreadMessageDbRowSchema,
    execute: ({ threadId, limit }) =>
      sql`
        SELECT
          message_id AS "messageId",
          thread_id AS "threadId",
          turn_id AS "turnId",
          role,
          text,
          input_origin AS "inputOrigin",
          sender_thread_id AS "senderThreadId",
          sender_thread_title AS "senderThreadTitle",
          delegation_id AS "delegationId",
          voice_transcript AS "voiceTranscript",
          reply_to_message_id AS "replyToMessageId",
          reply_to_excerpt AS "replyToExcerpt",
          attachments_json AS "attachments",
          is_streaming AS "isStreaming",
          created_at AS "createdAt",
          updated_at AS "updatedAt"
        FROM (
          SELECT *
          FROM projection_thread_messages
          WHERE thread_id = ${threadId}
          ORDER BY created_at DESC, message_id DESC
          LIMIT ${limit}
        ) AS recent_thread_messages
        ORDER BY created_at ASC, message_id ASC
      `,
  });

  /**
   * Where each of this thread's held (queued) user messages got to.
   *
   * The work obligation is the queue: a held message is queued while its
   * `active-turn-recovery` row is unfinished, delivered once it completes, and
   * gone once it is cancelled. Reading it here lets the snapshot state that
   * outright instead of making the client infer it from receipt activities
   * that fall out of the bounded activity window — which resurrected settled
   * messages in the queue panel and hid delivered ones from the timeline.
   */
  const listHeldMessageObligationRows = SqlSchema.findAll({
    Request: ThreadIdLookupInput,
    Result: HeldMessageObligationRow,
    execute: ({ threadId }) =>
      sql`
        SELECT source_turn_id AS "sourceTurnId", state, blocked_reason AS "blockedReason"
        FROM thread_work_obligations
        WHERE thread_id = ${threadId}
          AND kind = 'active-turn-recovery'
          AND source_turn_id LIKE ${`${ACTIVE_TURN_WORK_SOURCE_PREFIX}${HELD_MESSAGE_PREFIX}%`}
      `,
  });

  const listOlderThreadMessageRows = SqlSchema.findAll({
    Request: ThreadMessageHistoryLookupInput,
    Result: ProjectionThreadMessageDbRowSchema,
    execute: ({ threadId, beforeCreatedAt, beforeId, limit }) =>
      sql`
        SELECT
          message_id AS "messageId",
          thread_id AS "threadId",
          turn_id AS "turnId",
          role,
          text,
          input_origin AS "inputOrigin",
          sender_thread_id AS "senderThreadId",
          sender_thread_title AS "senderThreadTitle",
          delegation_id AS "delegationId",
          voice_transcript AS "voiceTranscript",
          reply_to_message_id AS "replyToMessageId",
          reply_to_excerpt AS "replyToExcerpt",
          attachments_json AS "attachments",
          is_streaming AS "isStreaming",
          created_at AS "createdAt",
          updated_at AS "updatedAt"
        FROM projection_thread_messages
        WHERE thread_id = ${threadId}
          AND (
            created_at < ${beforeCreatedAt}
            OR (created_at = ${beforeCreatedAt} AND message_id < ${beforeId})
          )
        ORDER BY created_at DESC, message_id DESC
        LIMIT ${limit}
      `,
  });

  const listThreadProposedPlanRowsByThread = SqlSchema.findAll({
    Request: ThreadIdLookupInput,
    Result: ProjectionThreadProposedPlanDbRowSchema,
    execute: ({ threadId }) =>
      sql`
        SELECT
          plan_id AS "planId",
          thread_id AS "threadId",
          turn_id AS "turnId",
          plan_markdown AS "planMarkdown",
          implemented_at AS "implementedAt",
          implementation_thread_id AS "implementationThreadId",
          closed_at AS "closedAt",
          created_at AS "createdAt",
          updated_at AS "updatedAt"
        FROM projection_thread_proposed_plans
        WHERE thread_id = ${threadId}
        ORDER BY created_at ASC, plan_id ASC
      `,
  });

  const listThreadActivityRowsByThread = SqlSchema.findAll({
    Request: ThreadIdLookupInput,
    Result: ProjectionThreadActivityDbRowSchema,
    execute: ({ threadId }) =>
      sql`
        SELECT
          activity_id AS "activityId",
          thread_id AS "threadId",
          turn_id AS "turnId",
          tone,
          kind,
          summary,
          payload_json AS "payload",
          sequence,
          created_at AS "createdAt"
        FROM projection_thread_activities
        WHERE thread_id = ${threadId}
        ORDER BY
          sequence ASC,
          created_at ASC,
          activity_id ASC
      `,
  });

  const getLatestClientModelSelectionRow = SqlSchema.findOneOption({
    Request: ThreadIdLookupInput,
    Result: Schema.Struct({ sequence: NonNegativeInt, createdAt: IsoDateTime }),
    execute: ({ threadId }) => sql`
      SELECT sequence, occurred_at AS "createdAt"
      FROM orchestration_events
      WHERE aggregate_kind = 'thread'
        AND stream_id = ${threadId}
        AND event_type = 'thread.meta-updated'
        AND actor_kind = 'client'
        AND json_type(payload_json, '$.modelSelection') = 'object'
      ORDER BY sequence DESC
      LIMIT 1
    `,
  });

  const listRecentThreadActivityRowsByThread = SqlSchema.findAll({
    Request: ThreadActivityWindowLookupInput,
    Result: ProjectionThreadActivityDbRowSchema,
    execute: ({ threadId, limit }) =>
      sql`
        SELECT
          activity_id AS "activityId",
          thread_id AS "threadId",
          turn_id AS "turnId",
          tone,
          kind,
          summary,
          payload_json AS "payload",
          sequence,
          created_at AS "createdAt"
        FROM (
          SELECT
            activity_id,
            thread_id,
            turn_id,
            tone,
            kind,
            summary,
            payload_json,
            sequence,
            created_at
          FROM projection_thread_activities
          WHERE thread_id = ${threadId}
          ORDER BY created_at DESC, activity_id DESC
          LIMIT ${limit}
        ) AS recent_thread_activities
        ORDER BY created_at ASC, activity_id ASC
      `,
  });

  const listOpenUserInputRows = SqlSchema.findAll({
    Request: ThreadIdLookupInput,
    Result: ProjectionThreadActivityDbRowSchema,
    execute: ({ threadId }) => sql`
      SELECT
        activity_id AS "activityId",
        thread_id AS "threadId",
        turn_id AS "turnId",
        tone,
        kind,
        summary,
        payload_json AS "payload",
        sequence,
        created_at AS "createdAt"
      FROM projection_thread_activities
      WHERE activity_id IN (${openUserInputActivityIds(sql, threadId)})
      ORDER BY created_at ASC, activity_id ASC
    `,
  });

  const listOlderThreadActivityRows = SqlSchema.findAll({
    Request: ThreadActivityHistoryLookupInput,
    Result: ProjectionThreadActivityDbRowSchema,
    execute: ({ threadId, beforeCreatedAt, beforeId, limit }) =>
      sql`
        SELECT
          activity_id AS "activityId",
          thread_id AS "threadId",
          turn_id AS "turnId",
          tone,
          kind,
          summary,
          payload_json AS "payload",
          sequence,
          created_at AS "createdAt"
        FROM projection_thread_activities
        WHERE thread_id = ${threadId}
          AND (
            created_at < ${beforeCreatedAt}
            OR (created_at = ${beforeCreatedAt} AND activity_id < ${beforeId})
          )
        ORDER BY created_at DESC, activity_id DESC
        LIMIT ${limit}
      `,
  });

  // Task status must survive a busy transcript's 200-activity window. Keep
  // one row per lifecycle kind, not every progress update, with a bounded
  // task roster. Prioritize still-open tasks first and fall back to created_at
  // when sequence is NULL (Claude/Antigravity task rows), while preserving
  // terminal rows for recent tasks so reload cannot revive finished work.
  const listThreadTaskLifecycleRows = SqlSchema.findAll({
    Request: Schema.Struct({ threadId: ThreadId, since: IsoDateTime }),
    Result: ProjectionThreadActivityDbRowSchema,
    execute: ({ threadId, since }) => sql`
      WITH task_events AS (
        SELECT *, json_extract(payload_json, '$.taskId') AS task_id
        FROM projection_thread_activities
        WHERE thread_id = ${threadId}
          AND kind IN ('task.started', 'task.progress', 'task.completed')
          AND created_at >= ${since}
          AND json_type(payload_json, '$.taskId') = 'text'
      ), recent_tasks AS (
        SELECT task_id FROM task_events
        GROUP BY task_id
        ORDER BY
          CASE
            WHEN MAX(CASE WHEN kind = 'task.completed' THEN created_at END) IS NULL
              OR MAX(CASE WHEN kind = 'task.started' THEN created_at END)
                > MAX(CASE WHEN kind = 'task.completed' THEN created_at END)
            THEN 1 ELSE 0
          END DESC,
          MAX(sequence) DESC,
          MAX(created_at) DESC,
          task_id DESC
        LIMIT 200
      ), ranked AS (
        SELECT *, ROW_NUMBER() OVER (
          PARTITION BY task_id, kind ORDER BY sequence DESC, created_at DESC, activity_id DESC
        ) AS lifecycle_rank
        FROM task_events WHERE task_id IN (SELECT task_id FROM recent_tasks)
      )
      SELECT activity_id AS "activityId", thread_id AS "threadId", turn_id AS "turnId",
        tone, kind, summary, payload_json AS "payload", sequence, created_at AS "createdAt"
      FROM ranked WHERE lifecycle_rank = 1
      ORDER BY sequence ASC, created_at ASC, activity_id ASC
    `,
  });

  // The task checklist the plan panel shows is pinned like the task lifecycle
  // rows above: on a tool-heavy thread the 200-row window is minutes long, and
  // a list still in force used to vanish from the panel on the next reload.
  const listLatestThreadTaskListRows = SqlSchema.findAll({
    Request: ThreadIdLookupInput,
    Result: ProjectionThreadActivityDbRowSchema,
    execute: ({ threadId }) => sql`
      SELECT activity_id AS "activityId", thread_id AS "threadId", turn_id AS "turnId",
        tone, kind, summary, payload_json AS "payload", sequence, created_at AS "createdAt"
      FROM projection_thread_activities
      WHERE thread_id = ${threadId}
        AND kind = 'turn.plan.updated'
      ORDER BY created_at DESC, activity_id DESC
      LIMIT 1
    `,
  });

  const getThreadHistoryCountsRow = SqlSchema.findOne({
    Request: ThreadIdLookupInput,
    Result: ThreadHistoryCountsRowSchema,
    execute: ({ threadId }) => sql`
      SELECT
        (SELECT COUNT(*) FROM projection_thread_messages WHERE thread_id = ${threadId})
          AS "totalMessages",
        (SELECT COUNT(*) FROM projection_thread_activities WHERE thread_id = ${threadId})
          AS "totalActivities"
    `,
  });

  const getThreadActivityRowById = SqlSchema.findOneOption({
    Request: ThreadActivityLookupInput,
    Result: ProjectionThreadActivityDbRowSchema,
    execute: ({ threadId, activityId }) =>
      sql`
        SELECT
          activity_id AS "activityId",
          thread_id AS "threadId",
          turn_id AS "turnId",
          tone,
          kind,
          summary,
          payload_json AS "payload",
          sequence,
          created_at AS "createdAt"
        FROM projection_thread_activities
        WHERE thread_id = ${threadId}
          AND activity_id = ${activityId}
        LIMIT 1
      `,
  });

  const getThreadMessageRowById = SqlSchema.findOneOption({
    Request: ThreadMessageLookupInput,
    Result: ProjectionThreadMessageDbRowSchema,
    execute: ({ threadId, messageId }) =>
      sql`
        SELECT
          message_id AS "messageId",
          thread_id AS "threadId",
          turn_id AS "turnId",
          role,
          text,
          input_origin AS "inputOrigin",
          sender_thread_id AS "senderThreadId",
          sender_thread_title AS "senderThreadTitle",
          delegation_id AS "delegationId",
          voice_transcript AS "voiceTranscript",
          reply_to_message_id AS "replyToMessageId",
          reply_to_excerpt AS "replyToExcerpt",
          attachments_json AS "attachments",
          is_streaming AS "isStreaming",
          created_at AS "createdAt",
          updated_at AS "updatedAt"
        FROM projection_thread_messages
        WHERE thread_id = ${threadId}
          AND message_id = ${messageId}
        LIMIT 1
      `,
  });

  const listThreadMessageRowsByIds = SqlSchema.findAll({
    Request: Schema.Struct({ threadId: ThreadId, messageIds: Schema.Array(MessageId) }),
    Result: ProjectionThreadMessageDbRowSchema,
    execute: ({ threadId, messageIds }) =>
      sql`
        SELECT
          message_id AS "messageId",
          thread_id AS "threadId",
          turn_id AS "turnId",
          role,
          text,
          input_origin AS "inputOrigin",
          sender_thread_id AS "senderThreadId",
          sender_thread_title AS "senderThreadTitle",
          delegation_id AS "delegationId",
          voice_transcript AS "voiceTranscript",
          reply_to_message_id AS "replyToMessageId",
          reply_to_excerpt AS "replyToExcerpt",
          attachments_json AS "attachments",
          is_streaming AS "isStreaming",
          created_at AS "createdAt",
          updated_at AS "updatedAt"
        FROM projection_thread_messages
        WHERE thread_id = ${threadId}
          AND ${sql.in("message_id", messageIds)}
      `,
  });

  const buildFtsOrQueryForTerms = (terms: ReadonlyArray<string>): string | null => {
    if (terms.length === 0 || terms.some((term) => term.length < 3)) {
      return null;
    }
    return terms.map((term) => `"${term.replaceAll('"', '""')}"`).join(" OR ");
  };

  const listThreadAssistantMessageRowsMentioning = SqlSchema.findAll({
    Request: Schema.Struct({
      threadId: ThreadId,
      terms: Schema.Array(Schema.String),
      ftsQuery: Schema.NullOr(Schema.String),
    }),
    Result: ProjectionThreadMessageDbRowSchema,
    execute: ({ threadId, terms, ftsQuery }) =>
      ftsQuery !== null
        ? sql`
            SELECT
              message_id AS "messageId",
              thread_id AS "threadId",
              turn_id AS "turnId",
              role,
              text,
              input_origin AS "inputOrigin",
              sender_thread_id AS "senderThreadId",
              sender_thread_title AS "senderThreadTitle",
              delegation_id AS "delegationId",
              voice_transcript AS "voiceTranscript",
              reply_to_message_id AS "replyToMessageId",
              reply_to_excerpt AS "replyToExcerpt",
              attachments_json AS "attachments",
              is_streaming AS "isStreaming",
              created_at AS "createdAt",
              updated_at AS "updatedAt"
            FROM projection_thread_messages
            WHERE rowid IN (
              SELECT rowid
              FROM projection_thread_messages_fts
              WHERE projection_thread_messages_fts MATCH ${ftsQuery}
            )
              AND thread_id = ${threadId}
              AND role = 'assistant'
              AND (${sql.or(terms.map((term) => sql`instr(lower(text), ${term}) > 0`))})
            ORDER BY created_at DESC
            LIMIT 200
          `
        : sql`
            SELECT
              message_id AS "messageId",
              thread_id AS "threadId",
              turn_id AS "turnId",
              role,
              text,
              input_origin AS "inputOrigin",
              sender_thread_id AS "senderThreadId",
              sender_thread_title AS "senderThreadTitle",
              delegation_id AS "delegationId",
              voice_transcript AS "voiceTranscript",
              reply_to_message_id AS "replyToMessageId",
              reply_to_excerpt AS "replyToExcerpt",
              attachments_json AS "attachments",
              is_streaming AS "isStreaming",
              created_at AS "createdAt",
              updated_at AS "updatedAt"
            FROM projection_thread_messages
            WHERE thread_id = ${threadId}
              AND role = 'assistant'
              AND (${sql.or(terms.map((term) => sql`instr(lower(text), ${term}) > 0`))})
            ORDER BY created_at DESC
            LIMIT 200
          `,
  });

  const listAnyAssistantMessageRowsMentioning = SqlSchema.findAll({
    Request: Schema.Struct({
      terms: Schema.Array(Schema.String),
      ftsQuery: Schema.NullOr(Schema.String),
    }),
    Result: ProjectionThreadMessageDbRowSchema,
    execute: ({ terms, ftsQuery }) =>
      ftsQuery !== null
        ? sql`
            SELECT
              m.message_id AS "messageId",
              m.thread_id AS "threadId",
              m.turn_id AS "turnId",
              m.role,
              m.text,
              m.input_origin AS "inputOrigin",
              m.sender_thread_id AS "senderThreadId",
              m.sender_thread_title AS "senderThreadTitle",
              m.delegation_id AS "delegationId",
              m.voice_transcript AS "voiceTranscript",
              m.reply_to_message_id AS "replyToMessageId",
              m.reply_to_excerpt AS "replyToExcerpt",
              m.attachments_json AS "attachments",
              m.is_streaming AS "isStreaming",
              m.created_at AS "createdAt",
              m.updated_at AS "updatedAt"
            FROM projection_thread_messages AS m
            INNER JOIN projection_threads AS t ON t.thread_id = m.thread_id
            WHERE m.rowid IN (
              SELECT rowid
              FROM projection_thread_messages_fts
              WHERE projection_thread_messages_fts MATCH ${ftsQuery}
            )
              AND t.deleted_at IS NULL
              AND m.role = 'assistant'
              AND (${sql.or(terms.map((term) => sql`instr(lower(m.text), ${term}) > 0`))})
            ORDER BY m.created_at DESC
            LIMIT 200
          `
        : sql`
            SELECT
              m.message_id AS "messageId",
              m.thread_id AS "threadId",
              m.turn_id AS "turnId",
              m.role,
              m.text,
              m.input_origin AS "inputOrigin",
              m.sender_thread_id AS "senderThreadId",
              m.sender_thread_title AS "senderThreadTitle",
              m.delegation_id AS "delegationId",
              m.voice_transcript AS "voiceTranscript",
              m.reply_to_message_id AS "replyToMessageId",
              m.reply_to_excerpt AS "replyToExcerpt",
              m.attachments_json AS "attachments",
              m.is_streaming AS "isStreaming",
              m.created_at AS "createdAt",
              m.updated_at AS "updatedAt"
            FROM projection_thread_messages AS m
            INNER JOIN projection_threads AS t ON t.thread_id = m.thread_id
            WHERE t.deleted_at IS NULL
              AND m.role = 'assistant'
              AND (${sql.or(terms.map((term) => sql`instr(lower(m.text), ${term}) > 0`))})
            ORDER BY m.created_at DESC
            LIMIT 200
          `,
  });

  const listAnyFileToolActivityRowsMentioning = SqlSchema.findAll({
    Request: Schema.Struct({
      terms: Schema.Array(Schema.String),
      ftsQuery: Schema.NullOr(Schema.String),
    }),
    Result: ProjectionThreadActivityDbRowSchema,
    execute: ({ terms, ftsQuery }) =>
      ftsQuery !== null
        ? sql`
            SELECT
              a.activity_id AS "activityId",
              a.thread_id AS "threadId",
              a.turn_id AS "turnId",
              a.tone,
              a.kind,
              a.summary,
              a.payload_json AS "payload",
              a.sequence,
              a.created_at AS "createdAt"
            FROM projection_thread_activities AS a
            INNER JOIN projection_threads AS t ON t.thread_id = a.thread_id
            WHERE a.rowid IN (
              SELECT rowid
              FROM projection_thread_file_tool_fts
              WHERE projection_thread_file_tool_fts MATCH ${ftsQuery}
            )
              AND t.deleted_at IS NULL
              AND a.kind IN ('tool.started', 'tool.updated', 'tool.completed')
              AND (${sql.or(terms.map((term) => sql`instr(lower(a.payload_json), ${term}) > 0`))})
            ORDER BY a.created_at DESC
            LIMIT 200
          `
        : sql`
            SELECT
              a.activity_id AS "activityId",
              a.thread_id AS "threadId",
              a.turn_id AS "turnId",
              a.tone,
              a.kind,
              a.summary,
              a.payload_json AS "payload",
              a.sequence,
              a.created_at AS "createdAt"
            FROM projection_thread_activities AS a
            INNER JOIN projection_threads AS t ON t.thread_id = a.thread_id
            WHERE t.deleted_at IS NULL
              AND a.kind IN ('tool.started', 'tool.updated', 'tool.completed')
              AND (${sql.or(terms.map((term) => sql`instr(lower(a.payload_json), ${term}) > 0`))})
            ORDER BY a.created_at DESC
            LIMIT 200
          `,
  });

  const getLatestTaskTitleRow = SqlSchema.findOneOption({
    Request: ThreadTaskLookupInput,
    Result: ProjectionTaskTitleRowSchema,
    execute: ({ threadId, taskId }) =>
      // Pinned: for `kind IN (...)` ordered by created_at the planner picks the
      // (thread_id, created_at) index and reads every activity the thread has.
      // node:sqlite is synchronous, so on a 320k-activity thread that froze the
      // whole server for 13 s per task an orphan sweep looked up (2026-10-14).
      sql`
        SELECT
          kind,
          payload_json AS "payload"
        FROM projection_thread_activities
          INDEXED BY idx_projection_thread_activities_thread_kind_created_id
        WHERE thread_id = ${threadId}
          AND kind IN ('task.started', 'task.progress')
          AND json_valid(payload_json)
          AND json_extract(payload_json, '$.taskId') = ${taskId}
        ORDER BY created_at DESC, activity_id DESC
        LIMIT 1
      `,
  });

  const getThreadSessionRowByThread = SqlSchema.findOneOption({
    Request: ThreadIdLookupInput,
    Result: ProjectionThreadSessionDbRowSchema,
    execute: ({ threadId }) =>
      sql`
        SELECT
          thread_id AS "threadId",
          status,
          provider_name AS "providerName",
          provider_instance_id AS "providerInstanceId",
          runtime_mode AS "runtimeMode",
          active_turn_id AS "activeTurnId",
          last_error AS "lastError",
          failure_kind AS "failureKind",
          updated_at AS "updatedAt"
        FROM projection_thread_sessions
        WHERE thread_id = ${threadId}
        LIMIT 1
      `,
  });

  const getLatestTurnRowByThread = SqlSchema.findOneOption({
    Request: ThreadIdLookupInput,
    Result: ProjectionLatestTurnDbRowSchema,
    execute: ({ threadId }) =>
      sql`
        SELECT
          turns.thread_id AS "threadId",
          turns.turn_id AS "turnId",
          turns.state,
          turns.requested_at AS "requestedAt",
          turns.started_at AS "startedAt",
          turns.completed_at AS "completedAt",
          turns.assistant_message_id AS "assistantMessageId",
          turns.source_proposed_plan_thread_id AS "sourceProposedPlanThreadId",
          turns.source_proposed_plan_id AS "sourceProposedPlanId"
        FROM projection_threads threads
        JOIN projection_turns turns
          ON turns.thread_id = threads.thread_id
          AND turns.turn_id = COALESCE(
            threads.latest_turn_id,
            (
              SELECT candidate.turn_id
              FROM projection_turns candidate
              WHERE candidate.thread_id = threads.thread_id
                AND candidate.turn_id IS NOT NULL
              ORDER BY COALESCE(candidate.started_at, candidate.requested_at) DESC, candidate.row_id DESC
              LIMIT 1
            )
          )
        WHERE threads.thread_id = ${threadId}
          AND threads.deleted_at IS NULL
          AND threads.archived_at IS NULL
        LIMIT 1
      `,
  });

  const listLatestToolRowsByThread = SqlSchema.findAll({
    Request: ThreadIdLookupInput,
    Result: ProjectionLatestToolDbRowSchema,
    execute: ({ threadId }) =>
      sql`
        SELECT
          latest.thread_id AS "threadId",
          latest.summary AS "summary",
          latest.payload_json AS "payloadJson",
          latest.created_at AS "createdAt",
          latest.activity_id AS "activityId"
        FROM projection_thread_activities latest
        WHERE latest.thread_id = ${threadId}
          AND latest.activity_id IN (
            (SELECT a.activity_id FROM projection_thread_activities a WHERE a.thread_id = ${threadId} AND a.kind = 'tool.completed' ORDER BY a.created_at DESC, a.activity_id DESC LIMIT 1),
            (SELECT a.activity_id FROM projection_thread_activities a WHERE a.thread_id = ${threadId} AND a.kind = 'tool.updated' ORDER BY a.created_at DESC, a.activity_id DESC LIMIT 1),
            (SELECT a.activity_id FROM projection_thread_activities a WHERE a.thread_id = ${threadId} AND a.kind = 'tool.started' ORDER BY a.created_at DESC, a.activity_id DESC LIMIT 1)
          )
      `,
  });

  // The plan a thread is implementing outlives the turn that carried it, so an
  // implementation thread keeps its plan in view after its first turn ends.
  // Rides the partial idx_projection_turns_source_proposed_plan (migration 079).
  const getThreadSourceProposedPlanRow = SqlSchema.findOneOption({
    Request: ThreadIdLookupInput,
    Result: Schema.Struct({
      sourceProposedPlanThreadId: ThreadId,
      sourceProposedPlanId: OrchestrationProposedPlanId,
    }),
    execute: ({ threadId }) =>
      sql`
        SELECT
          source_proposed_plan_thread_id AS "sourceProposedPlanThreadId",
          source_proposed_plan_id AS "sourceProposedPlanId"
        FROM projection_turns
        WHERE thread_id = ${threadId}
          AND source_proposed_plan_id IS NOT NULL
          AND source_proposed_plan_thread_id IS NOT NULL
        ORDER BY requested_at DESC, row_id DESC
        LIMIT 1
      `,
  });

  const listCheckpointRowsByThread = SqlSchema.findAll({
    Request: ThreadIdLookupInput,
    Result: ProjectionCheckpointDbRowSchema,
    execute: ({ threadId }) =>
      sql`
        SELECT
          thread_id AS "threadId",
          turn_id AS "turnId",
          checkpoint_turn_count AS "checkpointTurnCount",
          checkpoint_ref AS "checkpointRef",
          checkpoint_status AS "status",
          checkpoint_files_json AS "files",
          assistant_message_id AS "assistantMessageId",
          completed_at AS "completedAt"
        FROM projection_turns
        WHERE thread_id = ${threadId}
          AND checkpoint_turn_count IS NOT NULL
        ORDER BY checkpoint_turn_count ASC
      `,
  });

  const listRecentCheckpointRowsByThread = SqlSchema.findAll({
    Request: ThreadCheckpointWindowLookupInput,
    Result: ProjectionCheckpointDbRowSchema,
    execute: ({ threadId, limit }) =>
      sql`
        SELECT
          thread_id AS "threadId",
          turn_id AS "turnId",
          checkpoint_turn_count AS "checkpointTurnCount",
          checkpoint_ref AS "checkpointRef",
          checkpoint_status AS "status",
          checkpoint_files_json AS "files",
          assistant_message_id AS "assistantMessageId",
          completed_at AS "completedAt"
        FROM (
          SELECT *
          FROM projection_turns
          WHERE thread_id = ${threadId}
            AND checkpoint_turn_count IS NOT NULL
          ORDER BY checkpoint_turn_count DESC
          LIMIT ${limit}
        ) AS recent_thread_checkpoints
        ORDER BY checkpoint_turn_count ASC
      `,
  });

  const getFullThreadDiffContextRow = SqlSchema.findOneOption({
    Request: FullThreadDiffContextLookupInput,
    Result: ProjectionFullThreadDiffContextRowSchema,
    execute: ({ threadId, checkpointTurnCount }) =>
      sql`
        SELECT
          threads.thread_id AS "threadId",
          threads.project_id AS "projectId",
          projects.workspace_root AS "workspaceRoot",
          threads.worktree_path AS "worktreePath",
          (
            SELECT MAX(turns.checkpoint_turn_count)
            FROM projection_turns AS turns
            WHERE turns.thread_id = threads.thread_id
              AND turns.checkpoint_turn_count IS NOT NULL
          ) AS "latestCheckpointTurnCount",
          (
            SELECT turns.checkpoint_ref
            FROM projection_turns AS turns
            WHERE turns.thread_id = threads.thread_id
              AND turns.checkpoint_turn_count = ${checkpointTurnCount}
            LIMIT 1
          ) AS "toCheckpointRef"
        FROM projection_threads AS threads
        INNER JOIN projection_projects AS projects
          ON projects.project_id = threads.project_id
        WHERE threads.thread_id = ${threadId}
          AND threads.deleted_at IS NULL
        LIMIT 1
      `,
  });

  const getSnapshot: ProjectionSnapshotQueryShape["getSnapshot"] = () =>
    sql
      .withTransaction(
        Effect.all([
          listProjectRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getSnapshot:listProjects:query",
                "ProjectionSnapshotQuery.getSnapshot:listProjects:decodeRows",
              ),
            ),
          ),
          listThreadRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getSnapshot:listThreads:query",
                "ProjectionSnapshotQuery.getSnapshot:listThreads:decodeRows",
              ),
            ),
          ),
          listThreadMessageRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getSnapshot:listThreadMessages:query",
                "ProjectionSnapshotQuery.getSnapshot:listThreadMessages:decodeRows",
              ),
            ),
          ),
          listThreadProposedPlanRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getSnapshot:listThreadProposedPlans:query",
                "ProjectionSnapshotQuery.getSnapshot:listThreadProposedPlans:decodeRows",
              ),
            ),
          ),
          listThreadActivityRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getSnapshot:listThreadActivities:query",
                "ProjectionSnapshotQuery.getSnapshot:listThreadActivities:decodeRows",
              ),
            ),
          ),
          listThreadSessionRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getSnapshot:listThreadSessions:query",
                "ProjectionSnapshotQuery.getSnapshot:listThreadSessions:decodeRows",
              ),
            ),
          ),
          listCheckpointRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getSnapshot:listCheckpoints:query",
                "ProjectionSnapshotQuery.getSnapshot:listCheckpoints:decodeRows",
              ),
            ),
          ),
          listLatestTurnRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getSnapshot:listLatestTurns:query",
                "ProjectionSnapshotQuery.getSnapshot:listLatestTurns:decodeRows",
              ),
            ),
          ),
          listProjectionStateRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getSnapshot:listProjectionState:query",
                "ProjectionSnapshotQuery.getSnapshot:listProjectionState:decodeRows",
              ),
            ),
          ),
        ]),
      )
      .pipe(
        Effect.flatMap(
          ([
            projectRows,
            threadRows,
            messageRows,
            proposedPlanRows,
            activityRows,
            sessionRows,
            checkpointRows,
            latestTurnRows,
            stateRows,
          ]) =>
            Effect.gen(function* () {
              const messagesByThread = new Map<string, Array<OrchestrationMessage>>();
              const proposedPlansByThread = new Map<string, Array<OrchestrationProposedPlan>>();
              const activitiesByThread = new Map<string, Array<OrchestrationThreadActivity>>();
              const checkpointsByThread = new Map<string, Array<OrchestrationCheckpointSummary>>();
              const sessionsByThread = new Map<string, OrchestrationSession>();
              const latestTurnByThread = new Map<string, OrchestrationLatestTurn>();

              let updatedAt: string | null = null;

              for (const row of projectRows) {
                updatedAt = maxIso(updatedAt, row.updatedAt);
              }
              for (const row of threadRows) {
                updatedAt = maxIso(updatedAt, row.updatedAt);
              }
              for (const row of stateRows) {
                updatedAt = maxIso(updatedAt, row.updatedAt);
              }

              for (const row of messageRows) {
                updatedAt = maxIso(updatedAt, row.updatedAt);
                const threadMessages = messagesByThread.get(row.threadId) ?? [];
                threadMessages.push({
                  id: row.messageId,
                  role: row.role,
                  text: row.text,
                  ...(row.inputOrigin !== null ? { inputOrigin: row.inputOrigin } : {}),
                  ...(row.senderThreadId != null ? { senderThreadId: row.senderThreadId } : {}),
                  ...(row.senderThreadTitle != null
                    ? { senderThreadTitle: row.senderThreadTitle }
                    : {}),
                  ...(row.voiceTranscript === 1 ? { voiceTranscript: true } : {}),
                  ...replyToOf(row),
                  ...(row.attachments !== null ? { attachments: row.attachments } : {}),
                  turnId: row.turnId,
                  streaming: row.isStreaming === 1,
                  createdAt: row.createdAt,
                  updatedAt: row.updatedAt,
                });
                messagesByThread.set(row.threadId, threadMessages);
              }

              for (const row of proposedPlanRows) {
                updatedAt = maxIso(updatedAt, row.updatedAt);
                const threadProposedPlans = proposedPlansByThread.get(row.threadId) ?? [];
                threadProposedPlans.push({
                  id: row.planId,
                  turnId: row.turnId,
                  planMarkdown: row.planMarkdown,
                  implementedAt: row.implementedAt,
                  implementationThreadId: row.implementationThreadId,
                  closedAt: row.closedAt,
                  createdAt: row.createdAt,
                  updatedAt: row.updatedAt,
                });
                proposedPlansByThread.set(row.threadId, threadProposedPlans);
              }

              for (const row of activityRows) {
                updatedAt = maxIso(updatedAt, row.createdAt);
                const threadActivities = activitiesByThread.get(row.threadId) ?? [];
                threadActivities.push({
                  id: row.activityId,
                  tone: row.tone,
                  kind: row.kind,
                  summary: row.summary,
                  payload: row.payload,
                  turnId: row.turnId,
                  ...(row.sequence !== null ? { sequence: row.sequence } : {}),
                  createdAt: row.createdAt,
                });
                activitiesByThread.set(row.threadId, threadActivities);
              }

              for (const row of checkpointRows) {
                updatedAt = maxIso(updatedAt, row.completedAt);
                const threadCheckpoints = checkpointsByThread.get(row.threadId) ?? [];
                threadCheckpoints.push({
                  turnId: row.turnId,
                  checkpointTurnCount: row.checkpointTurnCount,
                  checkpointRef: row.checkpointRef,
                  status: row.status,
                  files: row.files,
                  assistantMessageId: row.assistantMessageId,
                  completedAt: row.completedAt,
                });
                checkpointsByThread.set(row.threadId, threadCheckpoints);
              }

              for (const row of latestTurnRows) {
                updatedAt = maxIso(updatedAt, row.requestedAt);
                if (row.startedAt !== null) {
                  updatedAt = maxIso(updatedAt, row.startedAt);
                }
                if (row.completedAt !== null) {
                  updatedAt = maxIso(updatedAt, row.completedAt);
                }
                if (latestTurnByThread.has(row.threadId)) {
                  continue;
                }
                latestTurnByThread.set(row.threadId, {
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
                });
              }

              for (const row of sessionRows) {
                updatedAt = maxIso(updatedAt, row.updatedAt);
                sessionsByThread.set(row.threadId, {
                  threadId: row.threadId,
                  status: row.status,
                  providerName: row.providerName,
                  ...(row.providerInstanceId !== null
                    ? { providerInstanceId: row.providerInstanceId }
                    : {}),
                  runtimeMode: row.runtimeMode,
                  activeTurnId: row.activeTurnId,
                  lastError: row.lastError,
                  updatedAt: row.updatedAt,
                });
              }

              const repositoryIdentities = yield* resolveRepositoryIdentitiesForProjects(
                projectRows,
                { includeDeleted: true },
              );

              const projects: ReadonlyArray<OrchestrationProject> = projectRows.map((row) => ({
                id: row.projectId,
                title: row.title,
                workspaceRoot: row.workspaceRoot,
                repositoryIdentity: repositoryIdentities.get(row.projectId) ?? null,
                defaultModelSelection: row.defaultModelSelection,
                scripts: row.scripts,
                createdAt: row.createdAt,
                updatedAt: row.updatedAt,
                deletedAt: row.deletedAt,
              }));

              const threads: ReadonlyArray<OrchestrationThread> = threadRows.map((row) => ({
                id: row.threadId,
                projectId: row.projectId,
                title: row.title,
                ...(row.previousTitles.length > 0 ? { previousTitles: row.previousTitles } : {}),
                ...(row.createdByThreadId != null
                  ? { createdByThreadId: row.createdByThreadId }
                  : {}),
                ...(row.browserProfileThreadId != null
                  ? { browserProfileThreadId: row.browserProfileThreadId }
                  : {}),
                isSideChat: row.isSideChat === 1,
                sideChatParentThreadId: row.sideChatParentThreadId ?? null,
                modelSelection: row.modelSelection,
                runtimeMode: row.runtimeMode,
                interactionMode: row.interactionMode,
                branch: row.branch,
                worktreePath: row.worktreePath,
                latestTurn: latestTurnByThread.get(row.threadId) ?? null,
                createdAt: row.createdAt,
                updatedAt: row.updatedAt,
                archivedAt: row.archivedAt,
                settledOverride: row.settledOverride,
                settledAt: row.settledAt,
                snoozedUntil: row.snoozedUntil,
                snoozedAt: row.snoozedAt,
                pendingWork: mapPendingWork(row),
                deletedAt: row.deletedAt,
                messages: messagesByThread.get(row.threadId) ?? [],
                proposedPlans: proposedPlansByThread.get(row.threadId) ?? [],
                activities: activitiesByThread.get(row.threadId) ?? [],
                checkpoints: checkpointsByThread.get(row.threadId) ?? [],
                session: sessionsByThread.get(row.threadId) ?? null,
              }));

              const snapshot = {
                snapshotSequence: computeSnapshotSequence(stateRows),
                projects,
                threads,
                updatedAt: updatedAt ?? "1970-01-01T00:00:00.000Z",
              };

              return yield* decodeReadModel(snapshot).pipe(
                Effect.mapError(
                  toPersistenceDecodeError("ProjectionSnapshotQuery.getSnapshot:decodeReadModel"),
                ),
              );
            }),
        ),
        Effect.mapError((error) => {
          if (isPersistenceError(error)) {
            return error;
          }
          return toPersistenceSqlError("ProjectionSnapshotQuery.getSnapshot:query")(error);
        }),
      );

  const getCommandReadModel: ProjectionSnapshotQueryShape["getCommandReadModel"] = () =>
    sql
      .withTransaction(
        Effect.all([
          listProjectRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getCommandReadModel:listProjects:query",
                "ProjectionSnapshotQuery.getCommandReadModel:listProjects:decodeRows",
              ),
            ),
          ),
          listThreadRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getCommandReadModel:listThreads:query",
                "ProjectionSnapshotQuery.getCommandReadModel:listThreads:decodeRows",
              ),
            ),
          ),
          listThreadProposedPlanRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getCommandReadModel:listThreadProposedPlans:query",
                "ProjectionSnapshotQuery.getCommandReadModel:listThreadProposedPlans:decodeRows",
              ),
            ),
          ),
          listThreadSessionRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getCommandReadModel:listThreadSessions:query",
                "ProjectionSnapshotQuery.getCommandReadModel:listThreadSessions:decodeRows",
              ),
            ),
          ),
          listLatestTurnRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getCommandReadModel:listLatestTurns:query",
                "ProjectionSnapshotQuery.getCommandReadModel:listLatestTurns:decodeRows",
              ),
            ),
          ),
          listProjectionStateRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getCommandReadModel:listProjectionState:query",
                "ProjectionSnapshotQuery.getCommandReadModel:listProjectionState:decodeRows",
              ),
            ),
          ),
        ]),
      )
      .pipe(
        Effect.flatMap(
          ([projectRows, threadRows, proposedPlanRows, sessionRows, latestTurnRows, stateRows]) =>
            Effect.sync(() => {
              let updatedAt: string | null = null;
              const projects: OrchestrationProject[] = [];
              const threads: OrchestrationThread[] = [];

              for (let index = 0; index < projectRows.length; index += 1) {
                const row = projectRows[index];
                if (!row) {
                  continue;
                }
                updatedAt = maxIso(updatedAt, row.updatedAt);
                projects.push({
                  id: row.projectId,
                  title: row.title,
                  workspaceRoot: row.workspaceRoot,
                  defaultModelSelection: row.defaultModelSelection,
                  scripts: row.scripts,
                  createdAt: row.createdAt,
                  updatedAt: row.updatedAt,
                  deletedAt: row.deletedAt,
                });
              }
              for (let index = 0; index < threadRows.length; index += 1) {
                const row = threadRows[index];
                if (!row) {
                  continue;
                }
                updatedAt = maxIso(updatedAt, row.updatedAt);
              }
              for (let index = 0; index < proposedPlanRows.length; index += 1) {
                const row = proposedPlanRows[index];
                if (!row) {
                  continue;
                }
                updatedAt = maxIso(updatedAt, row.updatedAt);
              }
              for (let index = 0; index < sessionRows.length; index += 1) {
                const row = sessionRows[index];
                if (!row) {
                  continue;
                }
                updatedAt = maxIso(updatedAt, row.updatedAt);
              }
              for (let index = 0; index < latestTurnRows.length; index += 1) {
                const row = latestTurnRows[index];
                if (!row) {
                  continue;
                }
                updatedAt = maxIso(updatedAt, row.requestedAt);
                if (row.startedAt !== null) {
                  updatedAt = maxIso(updatedAt, row.startedAt);
                }
                if (row.completedAt !== null) {
                  updatedAt = maxIso(updatedAt, row.completedAt);
                }
              }
              for (let index = 0; index < stateRows.length; index += 1) {
                const row = stateRows[index];
                if (!row) {
                  continue;
                }
                updatedAt = maxIso(updatedAt, row.updatedAt);
              }

              const latestTurnByThread = new Map<string, OrchestrationLatestTurn>();
              for (let index = 0; index < latestTurnRows.length; index += 1) {
                const row = latestTurnRows[index];
                if (!row) {
                  continue;
                }
                latestTurnByThread.set(row.threadId, mapLatestTurn(row));
              }
              const proposedPlansByThread = new Map<string, Array<OrchestrationProposedPlan>>();
              const sessionByThread = new Map<string, OrchestrationSession>();

              for (let index = 0; index < sessionRows.length; index += 1) {
                const row = sessionRows[index];
                if (!row) {
                  continue;
                }
                sessionByThread.set(row.threadId, mapSessionRow(row));
              }

              for (let index = 0; index < proposedPlanRows.length; index += 1) {
                const row = proposedPlanRows[index];
                if (!row) {
                  continue;
                }
                const threadProposedPlans = proposedPlansByThread.get(row.threadId) ?? [];
                threadProposedPlans.push(mapProposedPlanRow(row));
                proposedPlansByThread.set(row.threadId, threadProposedPlans);
              }

              for (let index = 0; index < threadRows.length; index += 1) {
                const row = threadRows[index];
                if (!row) {
                  continue;
                }
                threads.push({
                  id: row.threadId,
                  projectId: row.projectId,
                  title: row.title,
                  ...(row.previousTitles.length > 0 ? { previousTitles: row.previousTitles } : {}),
                  ...(row.createdByThreadId != null
                    ? { createdByThreadId: row.createdByThreadId }
                    : {}),
                  ...(row.browserProfileThreadId != null
                    ? { browserProfileThreadId: row.browserProfileThreadId }
                    : {}),
                  isSideChat: row.isSideChat === 1,
                  sideChatParentThreadId: row.sideChatParentThreadId ?? null,
                  modelSelection: row.modelSelection,
                  runtimeMode: row.runtimeMode,
                  interactionMode: row.interactionMode,
                  branch: row.branch,
                  worktreePath: row.worktreePath,
                  latestTurn: latestTurnByThread.get(row.threadId) ?? null,
                  createdAt: row.createdAt,
                  updatedAt: row.updatedAt,
                  archivedAt: row.archivedAt,
                  settledOverride: row.settledOverride,
                  settledAt: row.settledAt,
                  snoozedUntil: row.snoozedUntil,
                  snoozedAt: row.snoozedAt,
                  pendingWork: mapPendingWork(row),
                  deletedAt: row.deletedAt,
                  messages: [],
                  proposedPlans: proposedPlansByThread.get(row.threadId) ?? [],
                  activities: [],
                  checkpoints: [],
                  session: sessionByThread.get(row.threadId) ?? null,
                });
              }

              return {
                snapshotSequence: computeSnapshotSequence(stateRows),
                projects,
                threads,
                updatedAt: updatedAt ?? "1970-01-01T00:00:00.000Z",
              } satisfies OrchestrationReadModel;
            }),
        ),
        Effect.mapError((error) => {
          if (isPersistenceError(error)) {
            return error;
          }
          return toPersistenceSqlError("ProjectionSnapshotQuery.getCommandReadModel:query")(error);
        }),
      );

  const getShellSnapshot: ProjectionSnapshotQueryShape["getShellSnapshot"] = () =>
    sql
      .withTransaction(
        Effect.all([
          listProjectRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getShellSnapshot:listProjects:query",
                "ProjectionSnapshotQuery.getShellSnapshot:listProjects:decodeRows",
              ),
            ),
          ),
          listActiveThreadRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getShellSnapshot:listThreads:query",
                "ProjectionSnapshotQuery.getShellSnapshot:listThreads:decodeRows",
              ),
            ),
          ),
          listActiveThreadSessionRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getShellSnapshot:listThreadSessions:query",
                "ProjectionSnapshotQuery.getShellSnapshot:listThreadSessions:decodeRows",
              ),
            ),
          ),
          listActiveLatestTurnRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getShellSnapshot:listLatestTurns:query",
                "ProjectionSnapshotQuery.getShellSnapshot:listLatestTurns:decodeRows",
              ),
            ),
          ),
          listActiveLatestToolRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getShellSnapshot:listLatestTools:query",
                "ProjectionSnapshotQuery.getShellSnapshot:listLatestTools:decodeRows",
              ),
            ),
          ),
          listProjectionStateRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getShellSnapshot:listProjectionState:query",
                "ProjectionSnapshotQuery.getShellSnapshot:listProjectionState:decodeRows",
              ),
            ),
          ),
        ]),
      )
      .pipe(
        Effect.flatMap(
          ([projectRows, threadRows, sessionRows, latestTurnRows, latestToolRows, stateRows]) =>
            Effect.gen(function* () {
              let updatedAt: string | null = null;
              for (const row of projectRows) {
                updatedAt = maxIso(updatedAt, row.updatedAt);
              }
              for (const row of threadRows) {
                updatedAt = maxIso(updatedAt, row.updatedAt);
              }
              for (const row of sessionRows) {
                updatedAt = maxIso(updatedAt, row.updatedAt);
              }
              for (const row of latestTurnRows) {
                updatedAt = maxIso(updatedAt, row.requestedAt);
                if (row.startedAt !== null) {
                  updatedAt = maxIso(updatedAt, row.startedAt);
                }
                if (row.completedAt !== null) {
                  updatedAt = maxIso(updatedAt, row.completedAt);
                }
              }
              for (const row of stateRows) {
                updatedAt = maxIso(updatedAt, row.updatedAt);
              }

              const repositoryIdentities =
                yield* resolveRepositoryIdentitiesForProjects(projectRows);
              const latestTurnByThread = new Map(
                latestTurnRows.map((row) => [row.threadId, mapLatestTurn(row)] as const),
              );
              const latestToolByThread = buildLatestToolSummaryByThread(latestToolRows);
              const sessionByThread = new Map(
                sessionRows.map((row) => [row.threadId, mapSessionRow(row)] as const),
              );

              const snapshot = {
                snapshotSequence: computeSnapshotSequence(stateRows),
                projects: Arr.filterMap(projectRows, (row) =>
                  row.deletedAt === null
                    ? Result.succeed(
                        mapProjectShellRow(row, repositoryIdentities.get(row.projectId) ?? null),
                      )
                    : Result.failVoid,
                ),
                threads: Arr.filterMap(threadRows, (row) =>
                  row.deletedAt === null
                    ? Result.succeed({
                        id: row.threadId,
                        projectId: row.projectId,
                        title: row.title,
                        ...(row.previousTitles.length > 0
                          ? { previousTitles: row.previousTitles }
                          : {}),
                        ...(row.createdByThreadId != null
                          ? { createdByThreadId: row.createdByThreadId }
                          : {}),
                        ...(row.browserProfileThreadId != null
                          ? { browserProfileThreadId: row.browserProfileThreadId }
                          : {}),
                        isSideChat: row.isSideChat === 1,
                        sideChatParentThreadId: row.sideChatParentThreadId ?? null,
                        modelSelection: row.modelSelection,
                        runtimeMode: row.runtimeMode,
                        interactionMode: row.interactionMode,
                        branch: row.branch,
                        worktreePath: row.worktreePath,
                        latestTurn: latestTurnByThread.get(row.threadId) ?? null,
                        createdAt: row.createdAt,
                        updatedAt: row.updatedAt,
                        archivedAt: row.archivedAt,
                        settledOverride: row.settledOverride,
                        settledAt: row.settledAt,
                        snoozedUntil: row.snoozedUntil,
                        snoozedAt: row.snoozedAt,
                        pendingWork: mapPendingWork(row),
                        backgroundTasks: mapBackgroundTasks(row),
                        session: sessionByThread.get(row.threadId) ?? null,
                        latestUserMessageAt: row.latestUserMessageAt,
                        latestToolSummary: latestToolByThread.get(row.threadId) ?? null,
                        hasPendingApprovals: row.pendingApprovalCount > 0,
                        hasPendingUserInput: row.pendingUserInputCount > 0,
                        hasActionableProposedPlan: row.hasActionableProposedPlan > 0,
                      } satisfies OrchestrationThreadShell)
                    : Result.failVoid,
                ),
                updatedAt: updatedAt ?? "1970-01-01T00:00:00.000Z",
              };

              return yield* decodeShellSnapshot(snapshot).pipe(
                Effect.mapError(
                  toPersistenceDecodeError(
                    "ProjectionSnapshotQuery.getShellSnapshot:decodeShellSnapshot",
                  ),
                ),
              );
            }),
        ),
        Effect.mapError((error) => {
          if (isPersistenceError(error)) {
            return error;
          }
          return toPersistenceSqlError("ProjectionSnapshotQuery.getShellSnapshot:query")(error);
        }),
      );

  const getArchivedShellSnapshot: ProjectionSnapshotQueryShape["getArchivedShellSnapshot"] = () =>
    sql
      .withTransaction(
        Effect.all([
          listProjectRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getArchivedShellSnapshot:listProjects:query",
                "ProjectionSnapshotQuery.getArchivedShellSnapshot:listProjects:decodeRows",
              ),
            ),
          ),
          listArchivedThreadRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getArchivedShellSnapshot:listThreads:query",
                "ProjectionSnapshotQuery.getArchivedShellSnapshot:listThreads:decodeRows",
              ),
            ),
          ),
          listArchivedThreadSessionRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getArchivedShellSnapshot:listThreadSessions:query",
                "ProjectionSnapshotQuery.getArchivedShellSnapshot:listThreadSessions:decodeRows",
              ),
            ),
          ),
          listArchivedLatestTurnRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getArchivedShellSnapshot:listLatestTurns:query",
                "ProjectionSnapshotQuery.getArchivedShellSnapshot:listLatestTurns:decodeRows",
              ),
            ),
          ),
          listArchivedLatestToolRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getArchivedShellSnapshot:listLatestTools:query",
                "ProjectionSnapshotQuery.getArchivedShellSnapshot:listLatestTools:decodeRows",
              ),
            ),
          ),
          listProjectionStateRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getArchivedShellSnapshot:listProjectionState:query",
                "ProjectionSnapshotQuery.getArchivedShellSnapshot:listProjectionState:decodeRows",
              ),
            ),
          ),
        ]),
      )
      .pipe(
        Effect.flatMap(
          ([projectRows, threadRows, sessionRows, latestTurnRows, latestToolRows, stateRows]) =>
            Effect.gen(function* () {
              let updatedAt: string | null = null;
              for (const row of projectRows) {
                updatedAt = maxIso(updatedAt, row.updatedAt);
              }
              for (const row of threadRows) {
                updatedAt = maxIso(updatedAt, row.updatedAt);
              }
              for (const row of sessionRows) {
                updatedAt = maxIso(updatedAt, row.updatedAt);
              }
              for (const row of latestTurnRows) {
                updatedAt = maxIso(updatedAt, row.requestedAt);
                if (row.startedAt !== null) {
                  updatedAt = maxIso(updatedAt, row.startedAt);
                }
                if (row.completedAt !== null) {
                  updatedAt = maxIso(updatedAt, row.completedAt);
                }
              }
              for (const row of stateRows) {
                updatedAt = maxIso(updatedAt, row.updatedAt);
              }

              const activeProjectIds = new Set(threadRows.map((row) => row.projectId));
              const repositoryIdentities = yield* resolveRepositoryIdentitiesForProjects(
                projectRows.filter((row) => activeProjectIds.has(row.projectId)),
              );
              const latestTurnByThread = new Map(
                latestTurnRows.map((row) => [row.threadId, mapLatestTurn(row)] as const),
              );
              const latestToolByThread = buildLatestToolSummaryByThread(latestToolRows);
              const sessionByThread = new Map(
                sessionRows.map((row) => [row.threadId, mapSessionRow(row)] as const),
              );

              const snapshot = {
                snapshotSequence: computeSnapshotSequence(stateRows),
                projects: Arr.filterMap(projectRows, (row) =>
                  row.deletedAt === null && activeProjectIds.has(row.projectId)
                    ? Result.succeed(
                        mapProjectShellRow(row, repositoryIdentities.get(row.projectId) ?? null),
                      )
                    : Result.failVoid,
                ),
                threads: threadRows.map(
                  (row): OrchestrationThreadShell => ({
                    id: row.threadId,
                    projectId: row.projectId,
                    title: row.title,
                    ...(row.previousTitles.length > 0
                      ? { previousTitles: row.previousTitles }
                      : {}),
                    ...(row.createdByThreadId != null
                      ? { createdByThreadId: row.createdByThreadId }
                      : {}),
                    ...(row.browserProfileThreadId != null
                      ? { browserProfileThreadId: row.browserProfileThreadId }
                      : {}),
                    isSideChat: row.isSideChat === 1,
                    sideChatParentThreadId: row.sideChatParentThreadId ?? null,
                    modelSelection: row.modelSelection,
                    runtimeMode: row.runtimeMode,
                    interactionMode: row.interactionMode,
                    branch: row.branch,
                    worktreePath: row.worktreePath,
                    latestTurn: latestTurnByThread.get(row.threadId) ?? null,
                    createdAt: row.createdAt,
                    updatedAt: row.updatedAt,
                    archivedAt: row.archivedAt,
                    settledOverride: row.settledOverride,
                    settledAt: row.settledAt,
                    snoozedUntil: row.snoozedUntil,
                    snoozedAt: row.snoozedAt,
                    pendingWork: mapPendingWork(row),
                    backgroundTasks: mapBackgroundTasks(row),
                    session: sessionByThread.get(row.threadId) ?? null,
                    latestUserMessageAt: row.latestUserMessageAt,
                    latestToolSummary: latestToolByThread.get(row.threadId) ?? null,
                    hasPendingApprovals: row.pendingApprovalCount > 0,
                    hasPendingUserInput: row.pendingUserInputCount > 0,
                    hasActionableProposedPlan: row.hasActionableProposedPlan > 0,
                  }),
                ),
                updatedAt: updatedAt ?? "1970-01-01T00:00:00.000Z",
              };

              return yield* decodeShellSnapshot(snapshot).pipe(
                Effect.mapError(
                  toPersistenceDecodeError(
                    "ProjectionSnapshotQuery.getArchivedShellSnapshot:decodeShellSnapshot",
                  ),
                ),
              );
            }),
        ),
        Effect.mapError((error) => {
          if (isPersistenceError(error)) {
            return error;
          }
          return toPersistenceSqlError("ProjectionSnapshotQuery.getArchivedShellSnapshot:query")(
            error,
          );
        }),
      );

  const getSnapshotSequence: ProjectionSnapshotQueryShape["getSnapshotSequence"] = () =>
    listProjectionStateRows(undefined).pipe(
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.getSnapshotSequence:query",
          "ProjectionSnapshotQuery.getSnapshotSequence:decodeRows",
        ),
      ),
      Effect.map((stateRows) => ({
        snapshotSequence: computeSnapshotSequence(stateRows),
      })),
    );

  const getCounts: ProjectionSnapshotQueryShape["getCounts"] = () =>
    readProjectionCounts(undefined).pipe(
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.getCounts:query",
          "ProjectionSnapshotQuery.getCounts:decodeRow",
        ),
      ),
      Effect.map(
        (row): ProjectionSnapshotCounts => ({
          projectCount: row.projectCount,
          threadCount: row.threadCount,
        }),
      ),
    );

  const searchThreads: ProjectionSnapshotQueryShape["searchThreads"] = Effect.fn(
    "ProjectionSnapshotQuery.searchThreads",
  )(function* (input) {
    const escapedQuery = escapeLikePattern(input.query);
    const trimmedForFts = input.query.trim();
    const ftsQuery =
      [...trimmedForFts].length >= 3 ? `"${trimmedForFts.replaceAll('"', '""')}"` : null;
    const limit = input.limit ?? 50;
    const pattern = `%${escapedQuery}%`;
    // Short 1–2 character queries cannot use the trigram FTS index; restrict
    // them to thread titles rather than triggering a full-table LIKE scan over
    // every persisted message body.
    const rows = yield* (
      ftsQuery !== null
        ? searchActiveThreadRows({ pattern, ftsQuery, limit })
        : searchActiveThreadTitleRows({ pattern, limit })
    ).pipe(
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.searchThreads:query",
          "ProjectionSnapshotQuery.searchThreads:decodeRows",
        ),
      ),
    );
    return {
      matches: rows.map((row) => ({
        threadId: row.threadId,
        projectId: row.projectId,
        source: row.source,
        snippet: buildSearchSnippet(row.matchText, input.query),
        messageCreatedAt: row.messageCreatedAt,
        threadTitle: row.threadTitle,
        archived: row.archived !== 0,
      })),
    };
  });

  const getActiveProjectByWorkspaceRoot: ProjectionSnapshotQueryShape["getActiveProjectByWorkspaceRoot"] =
    (workspaceRoot) =>
      getActiveProjectRowByWorkspaceRoot({ workspaceRoot }).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.getActiveProjectByWorkspaceRoot:query",
            "ProjectionSnapshotQuery.getActiveProjectByWorkspaceRoot:decodeRow",
          ),
        ),
        Effect.flatMap((option) =>
          Option.isNone(option)
            ? Effect.succeed(Option.none<OrchestrationProject>())
            : repositoryIdentityResolver.resolve(option.value.workspaceRoot).pipe(
                Effect.map((repositoryIdentity) =>
                  Option.some({
                    id: option.value.projectId,
                    title: option.value.title,
                    workspaceRoot: option.value.workspaceRoot,
                    repositoryIdentity,
                    defaultModelSelection: option.value.defaultModelSelection,
                    scripts: option.value.scripts,
                    createdAt: option.value.createdAt,
                    updatedAt: option.value.updatedAt,
                    deletedAt: option.value.deletedAt,
                  } satisfies OrchestrationProject),
                ),
              ),
        ),
      );

  const getProjectShellById: ProjectionSnapshotQueryShape["getProjectShellById"] = (projectId) =>
    getActiveProjectRowById({ projectId }).pipe(
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.getProjectShellById:query",
          "ProjectionSnapshotQuery.getProjectShellById:decodeRow",
        ),
      ),
      Effect.flatMap((option) =>
        Option.isNone(option)
          ? Effect.succeed(Option.none<OrchestrationProjectShell>())
          : repositoryIdentityResolver
              .resolve(option.value.workspaceRoot)
              .pipe(
                Effect.map((repositoryIdentity) =>
                  Option.some(mapProjectShellRow(option.value, repositoryIdentity)),
                ),
              ),
      ),
    );

  const getFirstActiveThreadIdByProjectId: ProjectionSnapshotQueryShape["getFirstActiveThreadIdByProjectId"] =
    (projectId) =>
      getFirstActiveThreadIdByProject({ projectId }).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.getFirstActiveThreadIdByProjectId:query",
            "ProjectionSnapshotQuery.getFirstActiveThreadIdByProjectId:decodeRow",
          ),
        ),
        Effect.map(Option.map((row) => row.threadId)),
      );

  const getThreadCheckpointContext: ProjectionSnapshotQueryShape["getThreadCheckpointContext"] = (
    threadId,
  ) =>
    Effect.gen(function* () {
      const threadRow = yield* getThreadCheckpointContextThreadRow({ threadId }).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.getThreadCheckpointContext:getThread:query",
            "ProjectionSnapshotQuery.getThreadCheckpointContext:getThread:decodeRow",
          ),
        ),
      );
      if (Option.isNone(threadRow)) {
        return Option.none<ProjectionThreadCheckpointContext>();
      }

      const checkpointRows = yield* listCheckpointRowsByThread({ threadId }).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.getThreadCheckpointContext:listCheckpoints:query",
            "ProjectionSnapshotQuery.getThreadCheckpointContext:listCheckpoints:decodeRows",
          ),
        ),
      );

      return Option.some({
        threadId: threadRow.value.threadId,
        projectId: threadRow.value.projectId,
        workspaceRoot: threadRow.value.workspaceRoot,
        worktreePath: threadRow.value.worktreePath,
        checkpoints: checkpointRows.map(
          (row): OrchestrationCheckpointSummary => ({
            turnId: row.turnId,
            checkpointTurnCount: row.checkpointTurnCount,
            checkpointRef: row.checkpointRef,
            status: row.status,
            files: row.files,
            assistantMessageId: row.assistantMessageId,
            completedAt: row.completedAt,
          }),
        ),
      });
    });

  const getFullThreadDiffContext: NonNullable<
    ProjectionSnapshotQueryShape["getFullThreadDiffContext"]
  > = (threadId, toTurnCount) =>
    Effect.gen(function* () {
      const row = yield* getFullThreadDiffContextRow({
        threadId,
        checkpointTurnCount: toTurnCount,
      }).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.getFullThreadDiffContext:query",
            "ProjectionSnapshotQuery.getFullThreadDiffContext:decodeRow",
          ),
        ),
      );
      if (Option.isNone(row)) {
        return Option.none<ProjectionFullThreadDiffContext>();
      }

      return Option.some({
        threadId: row.value.threadId,
        projectId: row.value.projectId,
        workspaceRoot: row.value.workspaceRoot,
        worktreePath: row.value.worktreePath,
        latestCheckpointTurnCount: row.value.latestCheckpointTurnCount ?? 0,
        toCheckpointRef: row.value.toCheckpointRef,
      });
    });

  const getThreadShellById: ProjectionSnapshotQueryShape["getThreadShellById"] = (threadId) =>
    Effect.gen(function* () {
      const [threadRow, latestTurnRow, sessionRow, latestToolRows] = yield* Effect.all([
        getActiveThreadRowById({ threadId }).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadShellById:getThread:query",
              "ProjectionSnapshotQuery.getThreadShellById:getThread:decodeRow",
            ),
          ),
        ),
        getLatestTurnRowByThread({ threadId }).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadShellById:getLatestTurn:query",
              "ProjectionSnapshotQuery.getThreadShellById:getLatestTurn:decodeRow",
            ),
          ),
        ),
        getThreadSessionRowByThread({ threadId }).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadShellById:getSession:query",
              "ProjectionSnapshotQuery.getThreadShellById:getSession:decodeRow",
            ),
          ),
        ),
        listLatestToolRowsByThread({ threadId }).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadShellById:listLatestTools:query",
              "ProjectionSnapshotQuery.getThreadShellById:listLatestTools:decodeRows",
            ),
          ),
        ),
      ]);

      if (Option.isNone(threadRow)) {
        return Option.none<OrchestrationThreadShell>();
      }

      const latestToolSummary =
        buildLatestToolSummaryByThread(latestToolRows).get(threadRow.value.threadId) ?? null;

      return Option.some({
        id: threadRow.value.threadId,
        projectId: threadRow.value.projectId,
        title: threadRow.value.title,
        ...(threadRow.value.previousTitles.length > 0
          ? { previousTitles: threadRow.value.previousTitles }
          : {}),
        ...(threadRow.value.createdByThreadId != null
          ? { createdByThreadId: threadRow.value.createdByThreadId }
          : {}),
        ...(threadRow.value.browserProfileThreadId != null
          ? { browserProfileThreadId: threadRow.value.browserProfileThreadId }
          : {}),
        isSideChat: threadRow.value.isSideChat === 1,
        sideChatParentThreadId: threadRow.value.sideChatParentThreadId ?? null,
        modelSelection: threadRow.value.modelSelection,
        runtimeMode: threadRow.value.runtimeMode,
        interactionMode: threadRow.value.interactionMode,
        branch: threadRow.value.branch,
        worktreePath: threadRow.value.worktreePath,
        latestTurn: Option.isSome(latestTurnRow) ? mapLatestTurn(latestTurnRow.value) : null,
        createdAt: threadRow.value.createdAt,
        updatedAt: threadRow.value.updatedAt,
        archivedAt: threadRow.value.archivedAt,
        settledOverride: threadRow.value.settledOverride,
        settledAt: threadRow.value.settledAt,
        snoozedUntil: threadRow.value.snoozedUntil,
        snoozedAt: threadRow.value.snoozedAt,
        pendingWork: mapPendingWork(threadRow.value),
        backgroundTasks: mapBackgroundTasks(threadRow.value),
        session: Option.isSome(sessionRow) ? mapSessionRow(sessionRow.value) : null,
        latestUserMessageAt: threadRow.value.latestUserMessageAt,
        latestToolSummary,
        hasPendingApprovals: threadRow.value.pendingApprovalCount > 0,
        hasPendingUserInput: threadRow.value.pendingUserInputCount > 0,
        hasActionableProposedPlan: threadRow.value.hasActionableProposedPlan > 0,
      } satisfies OrchestrationThreadShell);
    });

  const getProjectStatisticsRows: NonNullable<
    ProjectionSnapshotQueryShape["getProjectStatisticsRows"]
  > = () =>
    Effect.gen(function* () {
      const projects = yield* sql<{
        readonly projectId: string;
        readonly workspaceRoot: string;
      }>`
        SELECT project_id AS "projectId", workspace_root AS "workspaceRoot"
        FROM projection_projects
        WHERE deleted_at IS NULL
        ORDER BY created_at, project_id
      `;
      const threads = yield* sql<ProjectStatisticsThreadRow>`
        SELECT
          threads.thread_id AS "threadId",
          threads.project_id AS "projectId",
          threads.title AS "title",
          threads.archived_at AS "archivedAt",
          threads.updated_at AS "updatedAt",
          threads.worktree_path AS "worktreePath",
          threads.side_chat_parent_thread_id AS "sideChatParentThreadId",
          COALESCE(storage.activity_bytes, 0) + COALESCE(storage.message_bytes, 0)
            AS "historyBytes",
          COALESCE(storage.message_count, 0) AS "messages",
          (
            SELECT COUNT(*) FROM projection_turns AS turns
            WHERE turns.thread_id = threads.thread_id AND turns.turn_id IS NOT NULL
          ) AS "turns",
          COALESCE((
            SELECT SUM(revisions.byte_length)
            FROM thread_artifacts AS artifacts
            JOIN thread_artifact_revisions AS revisions
              ON revisions.artifact_id = artifacts.artifact_id
            WHERE artifacts.thread_id = threads.thread_id
          ), 0) AS "artifactBytes"
        FROM projection_threads AS threads
        LEFT JOIN projection_thread_storage AS storage ON storage.thread_id = threads.thread_id
        WHERE threads.deleted_at IS NULL
      `;
      // Driven from the thread list so each lookup seeks the
      // (thread_id, kind) index: one row per turn that reported usage.
      const usage = yield* sql<ProjectStatisticsUsageRow>`
        WITH classified_usage AS (
          SELECT
            activities.thread_id AS thread_id,
            COALESCE(
              json_extract(activities.payload_json, '$.providerInstanceId'),
              json_extract(activities.payload_json, '$.provider')
            ) AS provider_instance_id,
            json_extract(activities.payload_json, '$.provider') AS provider,
            substr(activities.created_at, 1, 10) AS day,
            CASE
              WHEN json_type(activities.payload_json, '$.automatedKind') = 'text'
                OR user_msg.input_origin = 'agent-loop'
                OR turns.pending_message_id LIKE 'vm-task:%'
                OR turns.pending_message_id LIKE 'project-check:%'
                OR turns.pending_message_id LIKE 'browser-tab-cleanup:%'
                OR turns.pending_message_id LIKE 'blocker-resolved:%'
                OR turns.pending_message_id LIKE 'action-approval-response:%'
                OR turns.pending_message_id LIKE 'tab-control-taken:%'
                OR turns.pending_message_id LIKE 'tab-control-returned:%'
                OR turns.pending_message_id LIKE 'spawned-chat-%'
                OR user_msg.text LIKE 'Continue working until the task is complete%'
                OR user_msg.text LIKE 'Your last turn was interrupted%'
                OR user_msg.text = 'Continue'
              THEN 1
              ELSE 0
            END AS is_automated,
            activities.payload_json AS payload_json,
            user_msg.text AS user_msg_text
          FROM projection_threads AS threads
          JOIN projection_thread_activities AS activities
            ON activities.thread_id = threads.thread_id
            AND activities.kind = ${TURN_USAGE_ACTIVITY_KIND}
          LEFT JOIN projection_turns AS turns
            ON turns.thread_id = activities.thread_id
            AND turns.turn_id = activities.turn_id
          LEFT JOIN projection_thread_messages AS user_msg
            ON user_msg.message_id = turns.pending_message_id
          WHERE threads.deleted_at IS NULL
            AND json_valid(activities.payload_json)
            AND json_type(activities.payload_json, '$.provider') = 'text'
        )
        SELECT
          thread_id AS "threadId",
          provider_instance_id AS "providerInstanceId",
          provider AS "provider",
          day AS "day",
          is_automated AS "isAutomated",
          COUNT(*) AS "turns",
          SUM(COALESCE(json_extract(payload_json, '$.inputTokens'), 0)) AS "inputTokens",
          SUM(COALESCE(json_extract(payload_json, '$.cachedInputTokens'), 0)) AS "cachedInputTokens",
          SUM(COALESCE(json_extract(payload_json, '$.cacheWriteTokens'), 0)) AS "cacheWriteTokens",
          SUM(COALESCE(json_extract(payload_json, '$.outputTokens'), 0)) AS "outputTokens",
          SUM(COALESCE(json_extract(payload_json, '$.reasoningTokens'), 0)) AS "reasoningTokens",
          SUM(COALESCE(json_extract(payload_json, '$.costUsd'), 0)) AS "costUsd",
          SUM(CASE
            WHEN json_type(payload_json, '$.adeInjection.totalTokens') IN ('integer', 'real')
            THEN 1 ELSE 0
          END) AS "adeMeasuredTurns",
          SUM(COALESCE(json_extract(payload_json, '$.adeInjection.sessionPolicies'), 0))
            AS "adeSessionPolicies",
          SUM(COALESCE(json_extract(payload_json, '$.adeInjection.agentAndSideChatContext'), 0))
            AS "adeAgentContext",
          SUM(COALESCE(json_extract(payload_json, '$.adeInjection.hostToolsHints'), 0))
            AS "adeHostTools",
          SUM(COALESCE(json_extract(payload_json, '$.adeInjection.automatedPrompts'), 0))
            AS "adeAutomatedPrompts",
          SUM(CASE
            WHEN json_type(payload_json, '$.adeInjection.totalTokens') IS NULL
              AND is_automated = 1
            THEN COALESCE(length(user_msg_text), 0)
            ELSE 0
          END) AS "unmeasuredAutomatedChars"
        FROM classified_usage
        GROUP BY thread_id, provider_instance_id, provider, day, is_automated
      `;
      const unmeasuredTurns = yield* sql<ProjectStatisticsUnmeasuredTurnRow>`
        SELECT
          turns.thread_id AS "threadId",
          substr(COALESCE(turns.completed_at, turns.requested_at), 1, 10) AS "day",
          CASE
            WHEN json_valid(threads.model_selection_json) THEN COALESCE(
              json_extract(threads.model_selection_json, '$.provider'),
              json_extract(threads.model_selection_json, '$.instanceId')
            )
            ELSE NULL
          END AS "providerHint",
          CASE
            WHEN turns.pending_message_id LIKE 'vm-task:%'
              OR turns.pending_message_id LIKE 'project-check:%'
              OR turns.pending_message_id LIKE 'browser-tab-cleanup:%'
              OR turns.pending_message_id LIKE 'blocker-resolved:%'
              OR turns.pending_message_id LIKE 'action-approval-response:%'
              OR turns.pending_message_id LIKE 'tab-control-taken:%'
              OR turns.pending_message_id LIKE 'tab-control-returned:%'
              OR turns.pending_message_id LIKE 'spawned-chat-%'
              OR user_msg.text LIKE 'Continue working until the task is complete%'
              OR user_msg.text LIKE 'Your last turn was interrupted%'
              OR user_msg.text = 'Continue'
            THEN 1
            ELSE 0
          END AS "isAutomated",
          COUNT(*) AS "turns",
          SUM(COALESCE(length(user_msg.text), 0)) AS "userChars",
          SUM(COALESCE(length(asst_msg.text), 0)) AS "assistantChars"
        FROM projection_threads AS threads
        JOIN projection_turns AS turns
          ON turns.thread_id = threads.thread_id
        LEFT JOIN projection_thread_messages AS user_msg
          ON user_msg.message_id = turns.pending_message_id
        LEFT JOIN projection_thread_messages AS asst_msg
          ON asst_msg.message_id = turns.assistant_message_id
        WHERE threads.deleted_at IS NULL
          AND turns.turn_id IS NOT NULL
          AND turns.state IN ('completed', 'interrupted', 'error')
          AND NOT EXISTS (
            SELECT 1 FROM projection_thread_activities AS a
            WHERE a.thread_id = turns.thread_id
              AND a.kind = ${TURN_USAGE_ACTIVITY_KIND}
              AND a.turn_id = turns.turn_id
          )
        GROUP BY turns.thread_id, "day", "providerHint", "isAutomated"
      `;
      const agents = yield* sql<{ readonly threadId: string; readonly name: string }>`
        SELECT agents.thread_id AS "threadId", agents.name AS "name"
        FROM vm_agents AS agents
        JOIN projection_threads AS threads ON threads.thread_id = agents.thread_id
        WHERE threads.deleted_at IS NULL
      `;
      const projectWorkspaceRoots: Record<string, string> = {};
      for (const project of projects) {
        projectWorkspaceRoots[project.projectId] = project.workspaceRoot;
      }
      return {
        projectIds: projects.map((project) => project.projectId),
        projectWorkspaceRoots,
        threads,
        usage,
        unmeasuredTurns,
        agents,
      } satisfies ProjectStatisticsRows;
    }).pipe(
      Effect.mapError(
        toPersistenceSqlError("ProjectionSnapshotQuery.getProjectStatisticsRows:query"),
      ),
    );

  const listOpenBackgroundTasksBeforeQuery: NonNullable<
    ProjectionSnapshotQueryShape["listOpenBackgroundTasksBefore"]
  > = (input) =>
    listOpenBackgroundTasksBefore(sql, input).pipe(
      Effect.map((tasks) =>
        tasks.map((task) => ({ threadId: ThreadId.make(task.threadId), taskId: task.taskId })),
      ),
      Effect.mapError(
        toPersistenceSqlError("ProjectionSnapshotQuery.listOpenBackgroundTasksBefore:query"),
      ),
    );

  const getThreadLatestTurnStartContext: NonNullable<
    ProjectionSnapshotQueryShape["getThreadLatestTurnStartContext"]
  > = (threadId) =>
    getLatestTurnStartContextRow({ threadId }).pipe(
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.getThreadLatestTurnStartContext:query",
          "ProjectionSnapshotQuery.getThreadLatestTurnStartContext:decodeRow",
        ),
      ),
    );

  const getThreadDeliveredMessageIds: NonNullable<
    ProjectionSnapshotQueryShape["getThreadDeliveredMessageIds"]
  > = (threadId, since, sequenceWindow) =>
    getDeliveredMessageRows({
      threadId,
      since,
      ...(sequenceWindow ? { sequenceWindow } : {}),
    }).pipe(
      Effect.map((rows) => {
        const delivered = new Set<string>();
        for (const row of rows) {
          if (typeof row.payload !== "object" || row.payload === null) continue;
          const payload = row.payload as Record<string, unknown>;
          if (row.kind === "message.delivered") {
            if (typeof payload.messageId === "string") delivered.add(payload.messageId);
            continue;
          }
          if (!Array.isArray(payload.messageIds)) continue;
          for (const messageId of payload.messageIds) {
            if (typeof messageId === "string") delivered.add(messageId);
          }
        }
        return delivered as ReadonlySet<string>;
      }),
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.getThreadDeliveredMessageIds:query",
          "ProjectionSnapshotQuery.getThreadDeliveredMessageIds:decodeRow",
        ),
      ),
    );

  const getThreadTurnStartContext: NonNullable<
    ProjectionSnapshotQueryShape["getThreadTurnStartContext"]
  > = (threadId, messageId, targetTurnId) =>
    getThreadTurnStartContextRow({
      threadId,
      messageId,
      ...(targetTurnId === undefined ? {} : { targetTurnId }),
    }).pipe(
      Effect.map(
        Option.map((row) => ({
          payload: row.payload,
          sequence: row.sequence,
          hasLaterRealUserTurn: row.hasLaterRealUserTurn === 1,
          providerTurnId: row.providerTurnId,
          providerTurnState: row.providerTurnState,
        })),
      ),
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.getThreadTurnStartContext:query",
          "ProjectionSnapshotQuery.getThreadTurnStartContext:decodeRow",
        ),
      ),
    );

  const getThreadProviderTurnForMessage: NonNullable<
    ProjectionSnapshotQueryShape["getThreadProviderTurnForMessage"]
  > = (threadId, messageId) =>
    getThreadProviderTurnForMessageRow({ threadId, messageId }).pipe(
      Effect.map(Option.map((row) => row satisfies ProjectionProviderTurnForMessage)),
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.getThreadProviderTurnForMessage:query",
          "ProjectionSnapshotQuery.getThreadProviderTurnForMessage:decodeRow",
        ),
      ),
    );

  const getThreadProviderTurnById: NonNullable<
    ProjectionSnapshotQueryShape["getThreadProviderTurnById"]
  > = (threadId, turnId) =>
    getThreadProviderTurnByIdRow({ threadId, turnId }).pipe(
      Effect.map(
        Option.map((row) => {
          const base: ProjectionProviderTurnForMessage = {
            turnId: row.turnId,
            state: row.state,
            ...(row.sourceMessageId === undefined ? {} : { sourceMessageId: row.sourceMessageId }),
            ...(row.sourceMessageId === null &&
            row.inheritedSourceMessageId !== null &&
            row.inheritedSourceMessageId !== undefined
              ? { inheritedSourceMessageId: row.inheritedSourceMessageId }
              : {}),
          };
          return base;
        }),
      ),
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.getThreadProviderTurnById:query",
          "ProjectionSnapshotQuery.getThreadProviderTurnById:decodeRow",
        ),
      ),
    );

  const getActiveTurnDelegation: NonNullable<
    ProjectionSnapshotQueryShape["getActiveTurnDelegation"]
  > = (threadId) =>
    getTurnTriggerRow({ threadId }).pipe(
      Effect.map(
        Option.flatMap((row) =>
          row.turnState === "running" && row.delegationId !== null
            ? Option.some({ delegationId: row.delegationId })
            : Option.none(),
        ),
      ),
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.getActiveTurnDelegation:query",
          "ProjectionSnapshotQuery.getActiveTurnDelegation:decodeRow",
        ),
      ),
    );

  /** The top of a thread's side-chat chain: the chat its family hangs from. */
  const sideChatFamilyRoot = Effect.fn("ProjectionSnapshotQuery.sideChatFamilyRoot")(function* (
    threadId: ThreadId,
  ) {
    const seen = new Set<ThreadId>();
    let current = threadId;
    while (!seen.has(current) && seen.size < TURN_PROVENANCE_FAMILY_HOPS * 2) {
      seen.add(current);
      const row = yield* getSideChatParentRow({ threadId: current });
      const parent = Option.isSome(row) ? row.value.sideChatParentThreadId : null;
      if (parent === null) break;
      current = parent;
    }
    return current;
  });

  /**
   * When the work the turn requested at `anchorRequestedAt` belongs to began
   * (`startedAt`), and from when messages reached it (`since`): the message
   * that started it, past app-authored continuations. The person's answer to
   * an action approval carries on the work that raised the request, read as
   * of when it was raised, even when other work started in between: that
   * work's start is reported, and `since` reaches back far enough to count
   * the senders of both. When the whole turn look-back is continuations, the
   * input of the newest work-starting turn further back stands in, else the
   * oldest turn that search reached.
   */
  const readWorkStart = (
    threadId: ThreadId,
    anchorRequestedAt: string,
    approvalHops: number = TURN_PROVENANCE_APPROVAL_HOPS,
  ): Effect.Effect<
    { readonly startedAt: string; readonly since: string },
    SqlError | Schema.SchemaError
  > =>
    Effect.gen(function* () {
      const inputs = yield* listTurnInputsUpTo({ threadId, requestedAt: anchorRequestedAt });
      const originIndex = inputs.findIndex((input) => !continuesEarlierWork(input));
      const origin = inputs[originIndex];
      const newestStart =
        origin !== undefined
          ? (origin.createdAt ?? origin.requestedAt)
          : yield* readLongWorkStart(threadId, inputs, anchorRequestedAt);
      const answer = inputs.find(
        (input, index) =>
          (originIndex === -1 || index < originIndex) &&
          input.messageId !== null &&
          isActionApprovalResponseMessageId(input.messageId),
      );
      if (answer === undefined || answer.messageId === null || approvalHops <= 0)
        return { startedAt: newestStart, since: newestStart };
      const raised = yield* getRequestRaisedAt({
        threadId,
        requestId: answer.messageId.slice(ACTION_APPROVAL_RESPONSE_MESSAGE_ID_PREFIX.length),
        until: answer.createdAt ?? answer.requestedAt,
      });
      if (Option.isNone(raised)) return { startedAt: newestStart, since: newestStart };
      const asking = yield* readTurnRunningAsOf(threadId, raised.value.createdAt);
      if (Option.isNone(asking)) return { startedAt: newestStart, since: newestStart };
      const asked = yield* readWorkStart(threadId, asking.value, approvalHops - 1);
      return {
        startedAt: asked.startedAt,
        since: asked.since < newestStart ? asked.since : newestStart,
      };
    });

  /**
   * Where work whose whole turn look-back was continuations began: the input
   * of the newest work-starting turn further back, else the oldest turn that
   * search reached, so a sender anywhere in reach still counts.
   */
  const readLongWorkStart = Effect.fn("ProjectionSnapshotQuery.readLongWorkStart")(function* (
    threadId: ThreadId,
    inputs: ReadonlyArray<typeof ProjectionTurnInputRowSchema.Type>,
    anchorRequestedAt: string,
  ) {
    const oldest = inputs.at(-1);
    if (oldest === undefined) return anchorRequestedAt;
    if (inputs.length < TURN_PROVENANCE_TURN_LIMIT) return oldest.requestedAt;
    const candidates = yield* listWorkOriginCandidatesUpTo({
      threadId,
      createdAt: oldest.requestedAt,
    });
    const origin = candidates.find((candidate) => !continuesEarlierWork(candidate));
    if (origin !== undefined) return origin.createdAt;
    const scanned = yield* getOldestScannedTurn({ threadId, createdAt: oldest.requestedAt });
    return Option.getOrNull(scanned)?.requestedAt ?? oldest.requestedAt;
  });

  /**
   * When the turn a thread was on at a past moment was requested. A turn
   * queued before that moment keeps its queue time once it starts, so the
   * latest requested by then can be one that only started later: the turn
   * running then is the oldest of them not yet over by then. With none
   * running, the latest one.
   */
  const readTurnRunningAsOf = Effect.fn("ProjectionSnapshotQuery.readTurnRunningAsOf")(function* (
    threadId: ThreadId,
    asOf: string,
  ) {
    const turns = yield* listTurnSpansUpTo({ threadId, asOf });
    const running = turns.findLast((turn) =>
      turn.completedAt === null ? turn.turnState === "running" : turn.completedAt > asOf,
    );
    return Option.map(Option.fromUndefinedOr(running ?? turns[0]), (turn) => turn.requestedAt);
  });

  /**
   * Senders of every message that reached a thread's current work (see
   * ProjectionTurnTrigger), oldest first, with when that work began. With
   * `asOf` it reads the work the thread was on at that moment instead, up to
   * that moment. A sender in the thread's own side-chat family is replaced by
   * that chat's senders as of its first message here; one that cannot be
   * resolved (too deep, a cycle, no work of its own) stays as itself, which
   * reads as another chat.
   */
  const readWorkSenders = (
    threadId: ThreadId,
    visited: Set<ThreadId>,
    familyHops: number,
    asOf: string | null,
  ): Effect.Effect<
    Option.Option<{
      readonly startedAt: string;
      readonly senders: ReadonlyArray<ProjectionWorkSender>;
    }>,
    SqlError | Schema.SchemaError
  > =>
    Effect.gen(function* () {
      const anchor =
        asOf === null
          ? Option.map(yield* getTurnTriggerRow({ threadId }), (row) => row.requestedAt)
          : yield* readTurnRunningAsOf(threadId, asOf);
      if (Option.isNone(anchor)) return Option.none();
      const { startedAt, since } = yield* readWorkStart(threadId, anchor.value);
      const rows = yield* listWorkSendersSince({ threadId, since, until: asOf });
      const senders: Array<ProjectionWorkSender> = [];
      let root: ThreadId | null = null;
      for (const row of rows) {
        const sender = row.senderThreadId;
        if (sender !== null && familyHops > 0 && !visited.has(sender)) {
          root ??= yield* sideChatFamilyRoot(threadId);
          if ((yield* sideChatFamilyRoot(sender)) === root) {
            visited.add(sender);
            const upstream = yield* readWorkSenders(sender, visited, familyHops - 1, row.firstAt);
            if (Option.isSome(upstream)) {
              senders.push(...upstream.value.senders);
              if (row.delegationId !== null) {
                senders.push({ senderThreadId: null, delegationId: row.delegationId });
              }
              continue;
            }
          }
        }
        senders.push({ senderThreadId: row.senderThreadId, delegationId: row.delegationId });
      }
      return Option.some({ startedAt, senders });
    });

  const getTurnTrigger: NonNullable<ProjectionSnapshotQueryShape["getTurnTrigger"]> = (threadId) =>
    readWorkSenders(threadId, new Set([threadId]), TURN_PROVENANCE_FAMILY_HOPS, null).pipe(
      Effect.map(
        Option.map(({ startedAt, senders }) => {
          const senderThreadIds = [
            ...new Set(
              senders.flatMap((row) => (row.senderThreadId === null ? [] : [row.senderThreadId])),
            ),
          ];
          return {
            senderThreadId:
              senderThreadIds.find((id) => !isOrchestratorThreadId(id)) ??
              senderThreadIds[0] ??
              null,
            delegationId: senders.find((row) => row.delegationId !== null)?.delegationId ?? null,
            senderThreadIds,
            workStartedAt: startedAt,
          };
        }),
      ),
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.getTurnTrigger:query",
          "ProjectionSnapshotQuery.getTurnTrigger:decodeRow",
        ),
      ),
    );

  const getThreadIngestionContext: ProjectionSnapshotQueryShape["getThreadIngestionContext"] = (
    threadId,
    taskId,
  ) =>
    Effect.gen(function* () {
      const [threadRow, messageRows, proposedPlanRows, taskTitleRow] = yield* Effect.all([
        getActiveThreadRowById({ threadId }).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadIngestionContext:getThread:query",
              "ProjectionSnapshotQuery.getThreadIngestionContext:getThread:decodeRow",
            ),
          ),
        ),
        // Ingestion only looks at the turn in flight (its assistant rows,
        // a message by id, the newest few for a handoff digest). Reading the
        // whole thread cost ~570 ms per event on a 15k-message thread, all of
        // it on the main thread.
        listRecentThreadMessageRowsByThread({
          threadId,
          limit: THREAD_INGESTION_MESSAGE_LIMIT,
        }).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadIngestionContext:listMessages:query",
              "ProjectionSnapshotQuery.getThreadIngestionContext:listMessages:decodeRows",
            ),
          ),
        ),
        listThreadProposedPlanRowsByThread({ threadId }).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadIngestionContext:listPlans:query",
              "ProjectionSnapshotQuery.getThreadIngestionContext:listPlans:decodeRows",
            ),
          ),
        ),
        taskId === undefined
          ? Effect.succeed(Option.none())
          : getLatestTaskTitleRow({ threadId, taskId }).pipe(
              Effect.mapError(
                toPersistenceSqlOrDecodeError(
                  "ProjectionSnapshotQuery.getThreadIngestionContext:getTaskTitle:query",
                  "ProjectionSnapshotQuery.getThreadIngestionContext:getTaskTitle:decodeRow",
                ),
              ),
            ),
      ]);

      if (Option.isNone(threadRow)) {
        return Option.none<ProjectionThreadIngestionContext>();
      }

      return Option.some({
        messages: messageRows.map(mapMessageRow),
        proposedPlans: proposedPlanRows.map(mapProposedPlanRow),
        taskTitle: Option.match(taskTitleRow, {
          onNone: () => null,
          onSome: taskTitleFromRow,
        }),
      } satisfies ProjectionThreadIngestionContext);
    });

  const listThreadAssistantMessagesMentioning: NonNullable<
    ProjectionSnapshotQueryShape["listThreadAssistantMessagesMentioning"]
  > = (threadId, terms) =>
    terms.length === 0
      ? Effect.succeed([])
      : listThreadAssistantMessageRowsMentioning({
          threadId,
          terms,
          ftsQuery: buildFtsOrQueryForTerms(terms),
        }).pipe(
          Effect.map((rows) => rows.map(mapMessageRow)),
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.listThreadAssistantMessagesMentioning:query",
              "ProjectionSnapshotQuery.listThreadAssistantMessagesMentioning:decodeRow",
            ),
          ),
        );

  const listAnyAssistantMessagesMentioning: NonNullable<
    ProjectionSnapshotQueryShape["listAnyAssistantMessagesMentioning"]
  > = (terms) =>
    terms.length === 0
      ? Effect.succeed([])
      : listAnyAssistantMessageRowsMentioning({
          terms,
          ftsQuery: buildFtsOrQueryForTerms(terms),
        }).pipe(
          Effect.map((rows) => rows.map(mapMessageRow)),
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.listAnyAssistantMessagesMentioning:query",
              "ProjectionSnapshotQuery.listAnyAssistantMessagesMentioning:decodeRow",
            ),
          ),
        );

  const listAnyFileToolActivitiesMentioning: NonNullable<
    ProjectionSnapshotQueryShape["listAnyFileToolActivitiesMentioning"]
  > = (terms) =>
    terms.length === 0
      ? Effect.succeed([])
      : listAnyFileToolActivityRowsMentioning({
          terms,
          ftsQuery: buildFtsOrQueryForTerms(terms),
        }).pipe(
          Effect.map((rows) => rows.map(mapActivityRow)),
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.listAnyFileToolActivitiesMentioning:query",
              "ProjectionSnapshotQuery.listAnyFileToolActivitiesMentioning:decodeRow",
            ),
          ),
        );

  const getThreadAssetSource: NonNullable<ProjectionSnapshotQueryShape["getThreadAssetSource"]> = (
    threadId,
    source,
  ) =>
    Effect.gen(function* () {
      const [activityRow, messageRow] = yield* Effect.all([
        source.activityId === undefined
          ? Effect.succeed(Option.none())
          : getThreadActivityRowById({ threadId, activityId: source.activityId }).pipe(
              Effect.mapError(
                toPersistenceSqlOrDecodeError(
                  "ProjectionSnapshotQuery.getThreadAssetSource:getActivity:query",
                  "ProjectionSnapshotQuery.getThreadAssetSource:getActivity:decodeRow",
                ),
              ),
            ),
        source.messageId === undefined
          ? Effect.succeed(Option.none())
          : getThreadMessageRowById({ threadId, messageId: source.messageId }).pipe(
              Effect.mapError(
                toPersistenceSqlOrDecodeError(
                  "ProjectionSnapshotQuery.getThreadAssetSource:getMessage:query",
                  "ProjectionSnapshotQuery.getThreadAssetSource:getMessage:decodeRow",
                ),
              ),
            ),
      ]);

      return {
        activity: Option.match(activityRow, {
          onNone: () => null,
          onSome: mapActivityRow,
        }),
        message: Option.match(messageRow, {
          onNone: () => null,
          onSome: mapMessageRow,
        }),
      } satisfies ProjectionThreadAssetSource;
    });

  const loadThreadDetailById = (
    threadId: ThreadId,
    options?: {
      readonly messageLimit?: number;
      readonly activityLimit?: number;
      readonly checkpointLimit?: number;
      /** Snapshot reads only — see {@link dropSupersededToolUpdates}. */
      readonly dropSupersededToolUpdates?: boolean;
      /**
       * Snapshot reads only — see {@link heldMessageReceiptStates}. Server
       * callers act only on "queued", which the obligation already answers.
       */
      readonly resolveHeldMessageReceipts?: boolean;
      /** See ProjectionSnapshotQueryShape.getThreadDetailById. */
      readonly includeQueuedHeldMessages?: boolean;
    },
  ) =>
    Effect.gen(function* () {
      const [
        threadRow,
        windowMessageRows,
        proposedPlanRows,
        activityRows,
        checkpointRows,
        latestTurnRow,
        sessionRow,
        activeHeldRows,
      ] = yield* Effect.all([
        getActiveThreadRowById({ threadId }).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadDetailById:getThread:query",
              "ProjectionSnapshotQuery.getThreadDetailById:getThread:decodeRow",
            ),
          ),
        ),
        (options?.messageLimit === undefined
          ? listThreadMessageRowsByThread({ threadId })
          : listRecentThreadMessageRowsByThread({
              threadId,
              limit: options.messageLimit,
            })
        ).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadDetailById:listMessages:query",
              "ProjectionSnapshotQuery.getThreadDetailById:listMessages:decodeRows",
            ),
          ),
        ),
        listThreadProposedPlanRowsByThread({ threadId }).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadDetailById:listPlans:query",
              "ProjectionSnapshotQuery.getThreadDetailById:listPlans:decodeRows",
            ),
          ),
        ),
        (options?.activityLimit === undefined
          ? listThreadActivityRowsByThread({ threadId })
          : listRecentThreadActivityRowsByThread({
              threadId,
              limit: options.activityLimit,
            })
        ).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadDetailById:listActivities:query",
              "ProjectionSnapshotQuery.getThreadDetailById:listActivities:decodeRows",
            ),
          ),
        ),
        (options?.checkpointLimit === undefined
          ? listCheckpointRowsByThread({ threadId })
          : listRecentCheckpointRowsByThread({
              threadId,
              limit: options.checkpointLimit,
            })
        ).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadDetailById:listCheckpoints:query",
              "ProjectionSnapshotQuery.getThreadDetailById:listCheckpoints:decodeRows",
            ),
          ),
        ),
        getLatestTurnRowByThread({ threadId }).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadDetailById:getLatestTurn:query",
              "ProjectionSnapshotQuery.getThreadDetailById:getLatestTurn:decodeRow",
            ),
          ),
        ),
        getThreadSessionRowByThread({ threadId }).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadDetailById:getSession:query",
              "ProjectionSnapshotQuery.getThreadDetailById:getSession:decodeRow",
            ),
          ),
        ),
        listHeldMessageObligationRows({ threadId }).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "ProjectionSnapshotQuery.getThreadDetailById:listActiveHeld:query",
              "ProjectionSnapshotQuery.getThreadDetailById:listActiveHeld:decodeRows",
            ),
          ),
        ),
      ]);

      if (Option.isNone(threadRow)) {
        return Option.none();
      }
      const activityWindow =
        options?.dropSupersededToolUpdates === true
          ? trimSnapshotToolRawOutput(dropSupersededToolUpdates(activityRows.map(mapActivityRow)))
          : activityRows.map(mapActivityRow);
      // Requests can outlive the turn that raised them. Keep open cards
      // available to the client and to the reactor that handles their answers.
      const openUserInputRows =
        options?.activityLimit !== undefined &&
        options.activityLimit > 0 &&
        threadRow.value.pendingUserInputCount > 0
          ? yield* listOpenUserInputRows({ threadId }).pipe(
              Effect.mapError(
                toPersistenceSqlOrDecodeError(
                  "ProjectionSnapshotQuery.getThreadDetailById:listOpenUserInputs:query",
                  "ProjectionSnapshotQuery.getThreadDetailById:listOpenUserInputs:decodeRows",
                ),
              ),
            )
          : [];
      let activities = activityWindow;
      if (openUserInputRows.length > 0) {
        const activityIds = new Set(activityWindow.map((activity) => activity.id));
        activities = [
          ...openUserInputRows
            .map(mapActivityRow)
            .filter((activity) => !activityIds.has(activity.id)),
          ...activityWindow,
        ];
      }
      const messageRows =
        options?.includeQueuedHeldMessages === true && options.messageLimit !== undefined
          ? yield* withQueuedHeldMessageRows(threadId, windowMessageRows, activeHeldRows)
          : windowMessageRows;
      const heldQueueStates =
        options?.resolveHeldMessageReceipts === true
          ? yield* resolveHeldMessageQueueStates(
              threadId,
              messageRows,
              activeHeldRows,
              "getThreadDetailById",
            )
          : heldMessageQueueStates(activeHeldRows);

      const thread = {
        id: threadRow.value.threadId,
        projectId: threadRow.value.projectId,
        title: threadRow.value.title,
        ...(threadRow.value.previousTitles.length > 0
          ? { previousTitles: threadRow.value.previousTitles }
          : {}),
        ...(threadRow.value.createdByThreadId != null
          ? { createdByThreadId: threadRow.value.createdByThreadId }
          : {}),
        ...(threadRow.value.browserProfileThreadId != null
          ? { browserProfileThreadId: threadRow.value.browserProfileThreadId }
          : {}),
        isSideChat: threadRow.value.isSideChat === 1,
        sideChatParentThreadId: threadRow.value.sideChatParentThreadId ?? null,
        modelSelection: threadRow.value.modelSelection,
        runtimeMode: threadRow.value.runtimeMode,
        interactionMode: threadRow.value.interactionMode,
        branch: threadRow.value.branch,
        worktreePath: threadRow.value.worktreePath,
        latestTurn: Option.isSome(latestTurnRow) ? mapLatestTurn(latestTurnRow.value) : null,
        createdAt: threadRow.value.createdAt,
        updatedAt: threadRow.value.updatedAt,
        archivedAt: threadRow.value.archivedAt,
        settledOverride: threadRow.value.settledOverride,
        settledAt: threadRow.value.settledAt,
        snoozedUntil: threadRow.value.snoozedUntil,
        snoozedAt: threadRow.value.snoozedAt,
        pendingWork: mapPendingWork(threadRow.value),
        deletedAt: null,
        messages: stampHeldMessageQueueState(messageRows.map(mapMessageRow), heldQueueStates),
        proposedPlans: proposedPlanRows.map(mapProposedPlanRow),
        activities,
        checkpoints: checkpointRows.map((row) => ({
          turnId: row.turnId,
          checkpointTurnCount: row.checkpointTurnCount,
          checkpointRef: row.checkpointRef,
          status: row.status,
          files: row.files,
          assistantMessageId: row.assistantMessageId,
          completedAt: row.completedAt,
        })),
        session: Option.isSome(sessionRow) ? mapSessionRow(sessionRow.value) : null,
      };

      return Option.some({
        thread: yield* decodeThread(thread).pipe(
          Effect.mapError(
            toPersistenceDecodeError("ProjectionSnapshotQuery.getThreadDetailById:decodeThread"),
          ),
        ),
        activityWindow,
      });
    });

  const getThreadDetailById: ProjectionSnapshotQueryShape["getThreadDetailById"] = (
    threadId,
    options,
  ) =>
    loadThreadDetailById(threadId, options).pipe(Effect.map(Option.map((detail) => detail.thread)));

  const getThreadDetailSnapshot: ProjectionSnapshotQueryShape["getThreadDetailSnapshot"] = (
    threadId,
  ) =>
    // Read the thread detail and the snapshot sequence within a single
    // transaction so the sequence is consistent with the returned state; a
    // projector update landing between two separate reads could otherwise return
    // a sequence ahead of the thread detail, causing the client to resume from
    // too far and drop events.
    sql
      .withTransaction(
        Effect.gen(function* () {
          const detail = yield* loadThreadDetailById(threadId, {
            messageLimit: THREAD_DETAIL_SNAPSHOT_MESSAGE_LIMIT,
            activityLimit: THREAD_DETAIL_SNAPSHOT_ACTIVITY_LIMIT,
            checkpointLimit: THREAD_DETAIL_SNAPSHOT_CHECKPOINT_LIMIT,
            dropSupersededToolUpdates: true,
            resolveHeldMessageReceipts: true,
          });
          if (Option.isNone(detail)) {
            return Option.none<OrchestrationThreadDetailSnapshot>();
          }
          const { thread, activityWindow } = detail.value;
          const [{ snapshotSequence }, counts, taskRows, taskListRows, sourcePlanRow] =
            yield* Effect.all([
              getSnapshotSequence(),
              getThreadHistoryCountsRow({ threadId }).pipe(
                Effect.mapError(
                  toPersistenceSqlOrDecodeError(
                    "ProjectionSnapshotQuery.getThreadDetailSnapshot:getHistoryCounts:query",
                    "ProjectionSnapshotQuery.getThreadDetailSnapshot:getHistoryCounts:decodeRow",
                  ),
                ),
              ),
              listThreadTaskLifecycleRows({
                threadId,
                since: DateTime.formatIso(DateTime.subtract(yield* DateTime.now, { hours: 24 })),
              }).pipe(
                Effect.mapError(
                  toPersistenceSqlOrDecodeError(
                    "ProjectionSnapshotQuery.getThreadDetailSnapshot:listTasks:query",
                    "ProjectionSnapshotQuery.getThreadDetailSnapshot:listTasks:decodeRows",
                  ),
                ),
              ),
              listLatestThreadTaskListRows({ threadId }).pipe(
                Effect.mapError(
                  toPersistenceSqlOrDecodeError(
                    "ProjectionSnapshotQuery.getThreadDetailSnapshot:listTaskList:query",
                    "ProjectionSnapshotQuery.getThreadDetailSnapshot:listTaskList:decodeRows",
                  ),
                ),
              ),
              getThreadSourceProposedPlanRow({ threadId }).pipe(
                Effect.mapError(
                  toPersistenceSqlOrDecodeError(
                    "ProjectionSnapshotQuery.getThreadDetailSnapshot:getSourcePlan:query",
                    "ProjectionSnapshotQuery.getThreadDetailSnapshot:getSourcePlan:decodeRow",
                  ),
                ),
              ),
            ]);
          const activities = Array.from(
            new Map(
              [
                ...taskRows.map(mapActivityRow),
                ...taskListRows.map(mapActivityRow),
                ...thread.activities,
              ].map((activity) => [activity.id, activity]),
            ).values(),
          ).sort(
            (left, right) =>
              (left.sequence ?? 0) - (right.sequence ?? 0) ||
              left.createdAt.localeCompare(right.createdAt) ||
              left.id.localeCompare(right.id),
          );
          // History cursors describe the contiguous transcript window, not
          // older tasks or pending requests; otherwise paging skips gaps.
          const oldestMessage = thread.messages[0];
          const oldestActivity = activityWindow[0];
          return Option.some({
            snapshotSequence,
            thread: {
              ...thread,
              activities,
              ...(Option.isSome(sourcePlanRow)
                ? {
                    sourceProposedPlan: {
                      threadId: sourcePlanRow.value.sourceProposedPlanThreadId,
                      planId: sourcePlanRow.value.sourceProposedPlanId,
                    },
                  }
                : {}),
            },
            history: {
              totalMessages: counts.totalMessages,
              totalActivities: counts.totalActivities,
              messageCursor:
                counts.totalMessages > thread.messages.length && oldestMessage !== undefined
                  ? { createdAt: oldestMessage.createdAt, messageId: oldestMessage.id }
                  : null,
              activityCursor:
                counts.totalActivities > activityWindow.length && oldestActivity !== undefined
                  ? { createdAt: oldestActivity.createdAt, activityId: oldestActivity.id }
                  : null,
            },
          });
        }),
      )
      .pipe(
        Effect.mapError((error) =>
          isPersistenceError(error)
            ? error
            : toPersistenceSqlError("ProjectionSnapshotQuery.getThreadDetailSnapshot:transaction")(
                error,
              ),
        ),
      );

  const getThreadHistoryPage: NonNullable<ProjectionSnapshotQueryShape["getThreadHistoryPage"]> = (
    threadId,
    input,
  ) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const threadRow = yield* getActiveThreadRowById({ threadId }).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.getThreadHistoryPage:getThread:query",
                "ProjectionSnapshotQuery.getThreadHistoryPage:getThread:decodeRow",
              ),
            ),
          );
          if (Option.isNone(threadRow)) {
            return Option.none<OrchestrationThreadHistoryPage>();
          }

          const limit = Math.max(1, Math.min(500, input.limit ?? 150));
          const messageCursor =
            input.beforeMessageCreatedAt !== undefined && input.beforeMessageId !== undefined
              ? { createdAt: input.beforeMessageCreatedAt, id: input.beforeMessageId }
              : null;
          const activityCursor =
            input.beforeActivityCreatedAt !== undefined && input.beforeActivityId !== undefined
              ? { createdAt: input.beforeActivityCreatedAt, id: input.beforeActivityId }
              : null;
          const [messageRows, activityRows, counts, activeHeldRows] = yield* Effect.all([
            messageCursor === null
              ? Effect.succeed([])
              : listOlderThreadMessageRows({
                  threadId,
                  beforeCreatedAt: messageCursor.createdAt,
                  beforeId: messageCursor.id,
                  limit: limit + 1,
                }).pipe(
                  Effect.mapError(
                    toPersistenceSqlOrDecodeError(
                      "ProjectionSnapshotQuery.getThreadHistoryPage:listMessages:query",
                      "ProjectionSnapshotQuery.getThreadHistoryPage:listMessages:decodeRows",
                    ),
                  ),
                ),
            activityCursor === null
              ? Effect.succeed([])
              : listOlderThreadActivityRows({
                  threadId,
                  beforeCreatedAt: activityCursor.createdAt,
                  beforeId: activityCursor.id,
                  limit: limit + 1,
                }).pipe(
                  Effect.mapError(
                    toPersistenceSqlOrDecodeError(
                      "ProjectionSnapshotQuery.getThreadHistoryPage:listActivities:query",
                      "ProjectionSnapshotQuery.getThreadHistoryPage:listActivities:decodeRows",
                    ),
                  ),
                ),
            getThreadHistoryCountsRow({ threadId }).pipe(
              Effect.mapError(
                toPersistenceSqlOrDecodeError(
                  "ProjectionSnapshotQuery.getThreadHistoryPage:getCounts:query",
                  "ProjectionSnapshotQuery.getThreadHistoryPage:getCounts:decodeRow",
                ),
              ),
            ),
            listHeldMessageObligationRows({ threadId }).pipe(
              Effect.mapError(
                toPersistenceSqlOrDecodeError(
                  "ProjectionSnapshotQuery.getThreadHistoryPage:listActiveHeld:query",
                  "ProjectionSnapshotQuery.getThreadHistoryPage:listActiveHeld:decodeRows",
                ),
              ),
            ),
          ]);

          const selectedMessageRows = messageRows.slice(0, limit);
          const selectedActivityRows = activityRows.slice(0, limit);
          const heldQueueStates = yield* resolveHeldMessageQueueStates(
            threadId,
            selectedMessageRows,
            activeHeldRows,
            "getThreadHistoryPage",
          );
          const oldestMessage = selectedMessageRows[selectedMessageRows.length - 1];
          const oldestActivity = selectedActivityRows[selectedActivityRows.length - 1];
          return Option.some({
            messages: stampHeldMessageQueueState(
              selectedMessageRows.toReversed().map(mapMessageRow),
              heldQueueStates,
            ),
            activities: trimSnapshotToolRawOutput(
              dropSupersededToolUpdates(selectedActivityRows.toReversed().map(mapActivityRow)),
            ),
            history: {
              totalMessages: counts.totalMessages,
              totalActivities: counts.totalActivities,
              messageCursor:
                messageRows.length > limit && oldestMessage !== undefined
                  ? { createdAt: oldestMessage.createdAt, messageId: oldestMessage.messageId }
                  : null,
              activityCursor:
                activityRows.length > limit && oldestActivity !== undefined
                  ? { createdAt: oldestActivity.createdAt, activityId: oldestActivity.activityId }
                  : null,
            },
          });
        }),
      )
      .pipe(
        Effect.mapError((error) =>
          isPersistenceError(error)
            ? error
            : toPersistenceSqlError("ProjectionSnapshotQuery.getThreadHistoryPage:transaction")(
                error,
              ),
        ),
      );

  const getLatestClientModelSelection: NonNullable<
    ProjectionSnapshotQueryShape["getLatestClientModelSelection"]
  > = (threadId) =>
    getLatestClientModelSelectionRow({ threadId }).pipe(
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.getLatestClientModelSelection:query",
          "ProjectionSnapshotQuery.getLatestClientModelSelection:decodeRow",
        ),
      ),
    );

  const getThreadMessageById: NonNullable<ProjectionSnapshotQueryShape["getThreadMessageById"]> = (
    threadId,
    messageId,
  ) =>
    getThreadMessageRowById({ threadId, messageId }).pipe(
      Effect.map(Option.map((row) => mapMessageRow(row))),
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "ProjectionSnapshotQuery.getThreadMessageById:query",
          "ProjectionSnapshotQuery.getThreadMessageById:decodeRow",
        ),
      ),
    );

  const getThreadActivityContent: NonNullable<
    ProjectionSnapshotQueryShape["getThreadActivityContent"]
  > = Effect.fn("ProjectionSnapshotQuery.getThreadActivityContent")(
    function* (threadId, activityId) {
      const stored = yield* activityFullOutputRepository.get({ threadId, activityId });
      if (Option.isSome(stored)) {
        return stored;
      }
      const row = yield* getThreadActivityRowById({ threadId, activityId }).pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "ProjectionSnapshotQuery.getThreadActivityContent:query",
            "ProjectionSnapshotQuery.getThreadActivityContent:decodeRow",
          ),
        ),
      );
      if (Option.isNone(row)) {
        return Option.none<OrchestrationThreadActivityContent>();
      }
      const extracted = extractUnprojectedActivityContent(mapActivityRow(row.value));
      if (extracted === null) {
        return Option.none<OrchestrationThreadActivityContent>();
      }
      return Option.some<OrchestrationThreadActivityContent>({
        activityId,
        content: extracted.content,
        format: extracted.format,
        truncated: false,
        byteLength: NonNegativeInt.make(Buffer.byteLength(extracted.content, "utf8")),
        compressed: false,
      });
    },
  );

  const listAuthorizedRootRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({ root: Schema.String }),
    execute: () =>
      sql`
        SELECT DISTINCT workspace_root AS "root"
        FROM projection_projects
        WHERE deleted_at IS NULL
          AND workspace_root IS NOT NULL
          AND workspace_root != ''
        UNION
        SELECT DISTINCT worktree_path AS "root"
        FROM projection_threads
        WHERE deleted_at IS NULL
          AND worktree_path IS NOT NULL
          AND worktree_path != ''
      `,
  });

  const listAuthorizedWorkspaceRoots: NonNullable<
    ProjectionSnapshotQueryShape["listAuthorizedWorkspaceRoots"]
  > = () =>
    sql
      .withTransaction(
        Effect.all([
          listAuthorizedRootRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.listAuthorizedWorkspaceRoots:listRoots:query",
                "ProjectionSnapshotQuery.listAuthorizedWorkspaceRoots:listRoots:decodeRows",
              ),
            ),
          ),
          listProjectionStateRows(undefined).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "ProjectionSnapshotQuery.listAuthorizedWorkspaceRoots:listState:query",
                "ProjectionSnapshotQuery.listAuthorizedWorkspaceRoots:listState:decodeRows",
              ),
            ),
          ),
        ]),
      )
      .pipe(
        Effect.map(([rootRows, stateRows]) => ({
          snapshotSequence: computeSnapshotSequence(stateRows),
          roots: rootRows.map((row) => row.root),
        })),
        Effect.mapError((error) => {
          if (isPersistenceError(error)) {
            return error;
          }
          return toPersistenceSqlError(
            "ProjectionSnapshotQuery.listAuthorizedWorkspaceRoots:query",
          )(error);
        }),
      );

  return {
    getCommandReadModel,
    getSnapshot,
    getShellSnapshot,
    getArchivedShellSnapshot,
    searchThreads,
    getSnapshotSequence,
    listAuthorizedWorkspaceRoots,
    getCounts,
    getActiveProjectByWorkspaceRoot,
    getProjectShellById,
    getFirstActiveThreadIdByProjectId,
    getThreadCheckpointContext,
    getFullThreadDiffContext,
    getThreadShellById,
    listOpenBackgroundTasksBefore: listOpenBackgroundTasksBeforeQuery,
    getProjectStatisticsRows,
    getThreadLatestTurnStartContext,
    getThreadTurnStartContext,
    getThreadDeliveredMessageIds,
    getThreadProviderTurnForMessage,
    getThreadProviderTurnById,
    getActiveTurnDelegation,
    getTurnTrigger,
    getThreadIngestionContext,
    getThreadAssetSource,
    listThreadAssistantMessagesMentioning,
    listAnyAssistantMessagesMentioning,
    listAnyFileToolActivitiesMentioning,
    getLatestClientModelSelection,
    getThreadDetailById,
    getThreadDetailSnapshot,
    getThreadHistoryPage,
    getThreadMessageById,
    getThreadActivityContent,
  } satisfies ProjectionSnapshotQueryShape;
});

export const OrchestrationProjectionSnapshotQueryLive = Layer.effect(
  ProjectionSnapshotQuery,
  makeProjectionSnapshotQuery,
).pipe(Layer.provide(ActivityFullOutputRepositoryLive));
