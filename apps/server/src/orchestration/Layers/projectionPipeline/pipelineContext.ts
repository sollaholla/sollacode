import { confirmedRecoveryChain } from "../../../persistence/confirmedRecoveryChain.ts";
import { notTextingNudge } from "../../../persistence/notTextingNudge.ts";
import { openUserInputActivityIds } from "../../../persistence/OpenUserInputActivities.ts";
import {
  ApprovalRequestId,
  type ChatAttachment,
  EventId,
  MessageId,
  type OrchestrationEvent,
  type OrchestrationSessionStatus,
  ThreadId,
  TurnId,
} from "@t3tools/contracts";
import { PROJECT_STORAGE_CLEANUP_MESSAGE_ID_PREFIX } from "@t3tools/shared/automaticMessages";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import {
  toPersistenceSqlError,
  type ProjectionRepositoryError,
} from "../../../persistence/Errors.ts";
import { refreshProjectionThreadBackgroundTasks } from "../../../persistence/BackgroundTaskProjection.ts";
import { refreshProjectionThreadPendingWork } from "../../../persistence/PendingWorkProjection.ts";
import { OrchestrationEventStore } from "../../../persistence/Services/OrchestrationEventStore.ts";
import { ProjectionPendingApprovalRepository } from "../../../persistence/Services/ProjectionPendingApprovals.ts";
import { ThreadWorkObligationRepository } from "../../../persistence/Services/ThreadWorkObligations.ts";
import { ProjectionProjectRepository } from "../../../persistence/Services/ProjectionProjects.ts";
import { ProjectionStateRepository } from "../../../persistence/Services/ProjectionState.ts";
import {
  type ProjectionThreadActivity,
  ProjectionThreadActivityRepository,
} from "../../../persistence/Services/ProjectionThreadActivities.ts";
import {
  type ProjectionThreadMessage,
  ProjectionThreadMessageRepository,
} from "../../../persistence/Services/ProjectionThreadMessages.ts";
import {
  type ProjectionThreadProposedPlan,
  ProjectionThreadProposedPlanRepository,
} from "../../../persistence/Services/ProjectionThreadProposedPlans.ts";
import { ProjectionThreadSessionRepository } from "../../../persistence/Services/ProjectionThreadSessions.ts";
import {
  type ProjectionTurn,
  ProjectionTurnRepository,
} from "../../../persistence/Services/ProjectionTurns.ts";
import { ProjectionThreadRepository } from "../../../persistence/Services/ProjectionThreads.ts";
import { ActivityFullOutputRepository } from "../../../persistence/Services/ActivityFullOutputs.ts";
import { ServerConfig } from "../../../config.ts";
import { ownedChatImagePath, toSafeThreadAttachmentSegment } from "../../../attachmentStore.ts";
import { type AttachmentSideEffects } from "../ProjectionAttachmentSideEffects.ts";
import {
  agentContinuationSourceTurnId,
  isControlOnlyAgentTurn,
  startupResumeSourceTurnId,
} from "../../agentModeContinuation.ts";
import { interruptAppliesToTurns } from "../../turnInterrupts.ts";

export const ORCHESTRATION_PROJECTOR_NAMES = {
  projects: "projection.projects",
  threads: "projection.threads",
  threadMessages: "projection.thread-messages",
  threadProposedPlans: "projection.thread-proposed-plans",
  threadActivities: "projection.thread-activities",
  threadSessions: "projection.thread-sessions",
  threadTurns: "projection.thread-turns",
  checkpoints: "projection.checkpoints",
  pendingApprovals: "projection.pending-approvals",
  threadWork: "projection.thread-work",
} as const;

export type ProjectorName =
  (typeof ORCHESTRATION_PROJECTOR_NAMES)[keyof typeof ORCHESTRATION_PROJECTOR_NAMES];

/**
 * Turn state to settle still-running turns with when their session leaves the
 * "running" status, or null while the session is (re)starting or running and
 * turns must stay unsettled.
 */
export function settledTurnStateForSessionStatus(
  status: OrchestrationSessionStatus,
): "completed" | "interrupted" | "incomplete" | "error" | null {
  switch (status) {
    case "idle":
    case "ready":
      return "completed";
    case "error":
      return "error";
    case "interrupted":
      return "interrupted";
    case "stopped":
      return "incomplete";
    case "starting":
    case "running":
      return null;
  }
}

export interface ProjectorDefinition {
  readonly name: ProjectorName;
  readonly apply: (
    event: OrchestrationEvent,
    attachmentSideEffects: AttachmentSideEffects,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
}

export const materializeAttachmentsForProjection = Effect.fn("materializeAttachmentsForProjection")(
  (input: { readonly attachments: ReadonlyArray<ChatAttachment> }) =>
    Effect.succeed(input.attachments.length === 0 ? [] : input.attachments),
);

export const forkedProjectionMessageId = (threadId: ThreadId, messageId: string) =>
  MessageId.make(`${threadId}:fork:${messageId}`);
export const forkedProjectionTurnId = (threadId: ThreadId, turnId: string) =>
  TurnId.make(`${threadId}:fork:${turnId}`);
export const forkedProjectionActivityId = (threadId: ThreadId, activityId: string) =>
  EventId.make(`${threadId}:fork:${activityId}`);
// Plan ids are the table's primary key: a fork that reused the source id moved
// the source thread's plan row to the fork instead of copying it.
export const forkedProjectionProposedPlanId = (threadId: ThreadId, planId: string) =>
  `${threadId}:fork:${planId}`;

export function forkedProjectionAttachment(
  threadId: ThreadId,
  attachment: ChatAttachment,
): ChatAttachment {
  const threadSegment = toSafeThreadAttachmentSegment(threadId);
  const uuidSuffix = attachment.id.match(
    /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i,
  )?.[1];
  if (!threadSegment || !uuidSuffix) {
    return attachment;
  }
  return {
    ...attachment,
    id: `${threadSegment}-${uuidSuffix}` as typeof attachment.id,
  };
}

export function extractActivityRequestId(payload: unknown): ApprovalRequestId | null {
  if (typeof payload !== "object" || payload === null) {
    return null;
  }
  const requestId = (payload as Record<string, unknown>).requestId;
  return typeof requestId === "string" ? ApprovalRequestId.make(requestId) : null;
}

export function retainProjectionMessagesAfterRevert(
  messages: ReadonlyArray<ProjectionThreadMessage>,
  turns: ReadonlyArray<ProjectionTurn>,
  turnCount: number,
): ReadonlyArray<ProjectionThreadMessage> {
  const retainedMessageIds = new Set<string>();
  const retainedTurnIds = new Set<string>();
  const keptTurns = turns.filter(
    (turn) =>
      turn.turnId !== null &&
      turn.checkpointTurnCount !== null &&
      turn.checkpointTurnCount <= turnCount,
  );
  for (const turn of keptTurns) {
    if (turn.turnId !== null) {
      retainedTurnIds.add(turn.turnId);
    }
    if (turn.pendingMessageId !== null) {
      retainedMessageIds.add(turn.pendingMessageId);
    }
    if (turn.assistantMessageId !== null) {
      retainedMessageIds.add(turn.assistantMessageId);
    }
  }

  for (const message of messages) {
    if (message.role === "system") {
      retainedMessageIds.add(message.messageId);
      continue;
    }
    if (message.turnId !== null && retainedTurnIds.has(message.turnId)) {
      retainedMessageIds.add(message.messageId);
    }
  }

  const retainedUserCount = messages.filter(
    (message) => message.role === "user" && retainedMessageIds.has(message.messageId),
  ).length;
  const missingUserCount = Math.max(0, turnCount - retainedUserCount);
  if (missingUserCount > 0) {
    const fallbackUserMessages = messages
      .filter(
        (message) =>
          message.role === "user" &&
          !retainedMessageIds.has(message.messageId) &&
          (message.turnId === null || retainedTurnIds.has(message.turnId)),
      )
      .toSorted(
        (left, right) =>
          left.createdAt.localeCompare(right.createdAt) ||
          left.messageId.localeCompare(right.messageId),
      )
      .slice(0, missingUserCount);
    for (const message of fallbackUserMessages) {
      retainedMessageIds.add(message.messageId);
    }
  }

  const retainedAssistantCount = messages.filter(
    (message) => message.role === "assistant" && retainedMessageIds.has(message.messageId),
  ).length;
  const missingAssistantCount = Math.max(0, turnCount - retainedAssistantCount);
  if (missingAssistantCount > 0) {
    const fallbackAssistantMessages = messages
      .filter(
        (message) =>
          message.role === "assistant" &&
          !retainedMessageIds.has(message.messageId) &&
          (message.turnId === null || retainedTurnIds.has(message.turnId)),
      )
      .toSorted(
        (left, right) =>
          left.createdAt.localeCompare(right.createdAt) ||
          left.messageId.localeCompare(right.messageId),
      )
      .slice(0, missingAssistantCount);
    for (const message of fallbackAssistantMessages) {
      retainedMessageIds.add(message.messageId);
    }
  }

  return messages.filter((message) => retainedMessageIds.has(message.messageId));
}

export function retainProjectionActivitiesAfterRevert(
  activities: ReadonlyArray<ProjectionThreadActivity>,
  turns: ReadonlyArray<ProjectionTurn>,
  turnCount: number,
): ReadonlyArray<ProjectionThreadActivity> {
  const retainedTurnIds = new Set<string>(
    turns
      .filter(
        (turn) =>
          turn.turnId !== null &&
          turn.checkpointTurnCount !== null &&
          turn.checkpointTurnCount <= turnCount,
      )
      .flatMap((turn) => (turn.turnId === null ? [] : [turn.turnId])),
  );
  return activities.filter(
    (activity) => activity.turnId === null || retainedTurnIds.has(activity.turnId),
  );
}

export function retainProjectionProposedPlansAfterRevert(
  proposedPlans: ReadonlyArray<ProjectionThreadProposedPlan>,
  turns: ReadonlyArray<ProjectionTurn>,
  turnCount: number,
): ReadonlyArray<ProjectionThreadProposedPlan> {
  const retainedTurnIds = new Set<string>(
    turns
      .filter(
        (turn) =>
          turn.turnId !== null &&
          turn.checkpointTurnCount !== null &&
          turn.checkpointTurnCount <= turnCount,
      )
      .flatMap((turn) => (turn.turnId === null ? [] : [turn.turnId])),
  );
  return proposedPlans.filter(
    (proposedPlan) => proposedPlan.turnId === null || retainedTurnIds.has(proposedPlan.turnId),
  );
}

export function collectThreadAttachmentRelativePaths(
  threadId: string,
  messages: ReadonlyArray<ProjectionThreadMessage>,
): Set<string> {
  const threadSegment = toSafeThreadAttachmentSegment(threadId);
  if (!threadSegment) {
    return new Set();
  }
  const relativePaths = new Set<string>();
  for (const message of messages) {
    for (const attachment of message.attachments ?? []) {
      const relativePath = ownedChatImagePath(threadSegment, attachment);
      if (relativePath !== null) relativePaths.add(relativePath);
    }
  }
  return relativePaths;
}

const encodeTurnIdListJson = Schema.encodeSync(Schema.fromJsonString(Schema.Array(TurnId)));

export const makeProjectionPipelineContext = Effect.fn("makeProjectionPipelineContext")(
  function* () {
    const sql = yield* SqlClient.SqlClient;
    const eventStore = yield* OrchestrationEventStore;
    const projectionStateRepository = yield* ProjectionStateRepository;
    const projectionProjectRepository = yield* ProjectionProjectRepository;
    const projectionThreadRepository = yield* ProjectionThreadRepository;
    const projectionThreadMessageRepository = yield* ProjectionThreadMessageRepository;
    const projectionThreadProposedPlanRepository = yield* ProjectionThreadProposedPlanRepository;
    const projectionThreadActivityRepository = yield* ProjectionThreadActivityRepository;
    const activityFullOutputRepository = yield* ActivityFullOutputRepository;
    const projectionThreadSessionRepository = yield* ProjectionThreadSessionRepository;
    const projectionTurnRepository = yield* ProjectionTurnRepository;
    const projectionPendingApprovalRepository = yield* ProjectionPendingApprovalRepository;
    const threadWorkObligationRepository = yield* ThreadWorkObligationRepository;

    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const serverConfig = yield* ServerConfig;

    /**
     * Read the immutable event-stream boundary for one exact user message.
     * Client/provider clocks are not ordered with the server log, so neither
     * message timestamps nor projection row order can decide whether newer
     * user intent superseded a turn. Only the two resume prompt families are
     * synthetic descendants; scheduled tasks, browser cleanup, and resolved
     * blocker prompts still own the next work slot.
     */
    const getTurnStartCausality = Effect.fn("ProjectionPipeline.getTurnStartCausality")(
      function* (input: {
        readonly threadId: ThreadId;
        readonly messageId: MessageId;
        readonly turnId: TurnId;
        readonly lineageTurnIds?: ReadonlyArray<TurnId>;
      }) {
        const absorbedTurnIdsJson = encodeTurnIdListJson(
          input.lineageTurnIds !== undefined && input.lineageTurnIds.length > 0
            ? input.lineageTurnIds
            : [input.turnId],
        );
        const rows = yield* sql<{
          readonly sequence: number;
          readonly interactionMode: string | null;
          readonly hasLaterRealUserTurn: number;
          readonly hasLaterUserInterrupt: number;
        }>`
          SELECT
            source.sequence AS sequence,
            json_extract(source.payload_json, '$.interactionMode') AS "interactionMode",
            EXISTS (
              SELECT 1
              -- Pin the migration 072 partial expression index so cold-boot
              -- backfill answers later-turn checks from the index without
              -- scanning orchestration_events payload pages.
              FROM orchestration_events AS later INDEXED BY idx_orch_events_turn_start_message
              WHERE later.aggregate_kind = 'thread'
                AND later.stream_id = source.stream_id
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
                AND later.sequence > source.sequence
                AND json_extract(later.payload_json, '$.messageId') NOT LIKE
                  'agent-auto-resume-message:%'
                AND json_extract(later.payload_json, '$.messageId') NOT LIKE
                  'startup-auto-resume-message:%'
                AND json_extract(later.payload_json, '$.messageId') NOT GLOB
                  ${`${PROJECT_STORAGE_CLEANUP_MESSAGE_ID_PREFIX}*`}
                AND ${notTextingNudge(sql, sql`json_extract(later.payload_json, '$.messageId')`)}
                -- Grok follow-ups emit turn-start-requested then get delivered
                -- into the in-flight turn. That is not newer intent that
                -- supersedes a restart resume (observed 2026-08-28 on
                -- e526d4c2: queued aisle-board notes blocked auto-resume).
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
                    AND absorbed.turn_id IN (SELECT value FROM json_each(${absorbedTurnIdsJson}))
                )
                -- Out-of-order deliveries consumed by a distinct earlier turn
                -- before this turn's lineage started (for example, a follow-up
                -- steered into an earlier turn or a promoted turn) do not
                -- supersede this turn.
                AND NOT EXISTS (
                  SELECT 1
                  FROM projection_turns AS earlier_turn
                  WHERE earlier_turn.thread_id = later.stream_id
                    AND earlier_turn.turn_id IS NOT NULL
                    AND earlier_turn.row_id < (
                      SELECT MIN(lineage.row_id)
                      FROM projection_turns AS lineage
                      WHERE lineage.thread_id = later.stream_id
                        AND lineage.turn_id IN (SELECT value FROM json_each(${absorbedTurnIdsJson}))
                    )
                    AND (
                      earlier_turn.pending_message_id IS NULL
                      OR earlier_turn.pending_message_id <> ${input.messageId}
                      OR ${confirmedRecoveryChain(sql, sql`${input.turnId}`)}
                    )
                    AND (
                      earlier_turn.pending_message_id =
                        json_extract(later.payload_json, '$.messageId')
                      OR EXISTS (
                        SELECT 1
                        FROM projection_thread_activities AS earlier_absorbed
                        WHERE earlier_absorbed.turn_id = earlier_turn.turn_id
                          AND earlier_absorbed.kind = 'message.delivered'
                          AND earlier_absorbed.thread_id = later.stream_id
                          AND json_extract(earlier_absorbed.payload_json, '$.messageId') =
                            json_extract(later.payload_json, '$.messageId')
                      )
                    )
                )
            ) AS "hasLaterRealUserTurn",
            EXISTS (
              SELECT 1
              FROM orchestration_events AS interrupted
              WHERE interrupted.aggregate_kind = 'thread'
                AND interrupted.stream_id = source.stream_id
                AND interrupted.event_type = 'thread.turn-interrupt-requested'
                AND interrupted.sequence > source.sequence
                AND ${interruptAppliesToTurns(
                  sql,
                  "interrupted",
                  sql`SELECT value FROM json_each(${absorbedTurnIdsJson})`,
                )}
            ) AS "hasLaterUserInterrupt"
          FROM orchestration_events AS source INDEXED BY idx_orch_events_turn_start_message
          WHERE source.aggregate_kind = 'thread'
            AND source.stream_id = ${input.threadId}
            AND source.event_type = 'thread.turn-start-requested'
            AND json_extract(source.payload_json, '$.messageId') = ${input.messageId}
          ORDER BY source.sequence DESC
          LIMIT 1
        `.pipe(
          Effect.mapError(toPersistenceSqlError("ProjectionPipeline.getTurnStartCausality:query")),
        );
        const row = rows[0];
        return row === undefined
          ? null
          : {
              sequence: row.sequence,
              interactionMode: row.interactionMode,
              hasLaterRealUserTurn: row.hasLaterRealUserTurn === 1,
              hasLaterUserInterrupt: row.hasLaterUserInterrupt === 1,
            };
      },
    );

    /**
     * Resolve the causal user message for a projected turn.
     *
     * Normal user- or continuation-launched turns carry `pendingMessageId`.
     * Provider-initiated reactive turns (for example, Antigravity or Claude
     * waking up autonomously when a background task or subagent finishes) have
     * `pendingMessageId = null`, so they inherit causality from the most recent
     * prior bound turn on the same thread. Threads with no prior bound turn
     * still fail closed.
     */
    const resolveTurnCausalSource = Effect.fn("ProjectionPipeline.resolveTurnCausalSource")(
      function* (input: {
        readonly threadId: ThreadId;
        readonly turnId: TurnId;
        readonly pendingMessageId: MessageId | null;
      }) {
        if (input.pendingMessageId !== null) {
          return {
            sourceMessageId: input.pendingMessageId,
            lineageTurnIds: [input.turnId] as ReadonlyArray<TurnId>,
            isReactiveTurn: false,
          } as const;
        }
        const rows = yield* sql<{
          readonly currentRowId: number;
          readonly priorRowId: number | null;
          readonly priorPendingMessageId: string | null;
        }>`
          SELECT
            current_turn.row_id AS "currentRowId",
            prior_turn.row_id AS "priorRowId",
            prior_turn.pending_message_id AS "priorPendingMessageId"
          FROM projection_turns AS current_turn
          LEFT JOIN projection_turns AS prior_turn
            ON prior_turn.row_id = (
              SELECT candidate.row_id
              FROM projection_turns AS candidate
              WHERE candidate.thread_id = current_turn.thread_id
                AND candidate.turn_id IS NOT NULL
                AND candidate.turn_id <> current_turn.turn_id
                AND candidate.pending_message_id IS NOT NULL
                AND candidate.row_id < current_turn.row_id
              ORDER BY candidate.row_id DESC
              LIMIT 1
            )
          WHERE current_turn.thread_id = ${input.threadId}
            AND current_turn.turn_id = ${input.turnId}
          LIMIT 1
        `.pipe(
          Effect.mapError(
            toPersistenceSqlError("ProjectionPipeline.resolveTurnCausalSource:query"),
          ),
        );
        const match = rows[0];
        if (
          match === undefined ||
          match.priorRowId === null ||
          match.priorPendingMessageId === null
        ) {
          return null;
        }
        const lineageRows = yield* sql<{ readonly turnId: string }>`
          SELECT turn_id AS "turnId"
          FROM projection_turns
          WHERE thread_id = ${input.threadId}
            AND turn_id IS NOT NULL
            AND row_id >= ${match.priorRowId}
            AND row_id <= ${match.currentRowId}
        `.pipe(
          Effect.mapError(
            toPersistenceSqlError("ProjectionPipeline.resolveTurnCausalSource:lineage"),
          ),
        );
        const lineageTurnIds = lineageRows.map((row) => TurnId.make(row.turnId));
        return {
          sourceMessageId: MessageId.make(match.priorPendingMessageId),
          lineageTurnIds: lineageTurnIds.length > 0 ? lineageTurnIds : [input.turnId],
          isReactiveTurn: true,
        } as const;
      },
    );

    const refreshPendingApprovalSummary = Effect.fn("refreshPendingApprovalSummary")(function* (
      threadId: ThreadId,
    ) {
      yield* sql`
          UPDATE projection_threads
          SET pending_approval_count = COALESCE((
            SELECT COUNT(*)
            FROM projection_pending_approvals
            WHERE projection_pending_approvals.thread_id = ${threadId}
              AND projection_pending_approvals.status = 'pending'
          ), 0)
          WHERE thread_id = ${threadId}
        `.pipe(
        Effect.mapError(
          toPersistenceSqlError("ProjectionPipeline.refreshPendingApprovalSummary:query"),
        ),
      );
    });

    const refreshPendingUserInputSummary = Effect.fn("refreshPendingUserInputSummary")(function* (
      threadId: ThreadId,
    ) {
      yield* sql`
          UPDATE projection_threads
          SET pending_user_input_count = (
            SELECT COUNT(*) FROM (${openUserInputActivityIds(sql, threadId)})
          )
          WHERE thread_id = ${threadId}
        `.pipe(
        Effect.mapError(
          toPersistenceSqlError("ProjectionPipeline.refreshPendingUserInputSummary:query"),
        ),
      );
    });

    const refreshActionableProposedPlanSummary = Effect.fn("refreshActionableProposedPlanSummary")(
      function* (threadId: ThreadId) {
        // The thread waits on its newest plan while that plan is neither
        // implemented nor closed — the rule in @t3tools/shared/proposedPlans.
        // A Build or Agent message from the person implements the plan, so
        // an older plan is history and a later housekeeping or Plan-mode turn
        // without a plan of its own no longer hides the one still waiting.
        yield* sql`
          UPDATE projection_threads
          SET has_actionable_proposed_plan = COALESCE((
            SELECT CASE
              WHEN newest.implemented_at IS NULL AND newest.closed_at IS NULL THEN 1
              ELSE 0
            END
            FROM projection_thread_proposed_plans AS newest
            WHERE newest.thread_id = projection_threads.thread_id
            ORDER BY newest.created_at DESC, newest.plan_id DESC
            LIMIT 1
          ), 0)
          WHERE thread_id = ${threadId}
        `.pipe(
          Effect.mapError(
            toPersistenceSqlError("ProjectionPipeline.refreshActionableProposedPlanSummary:query"),
          ),
        );
      },
    );

    const refreshBackgroundTaskSummary = Effect.fn("refreshBackgroundTaskSummary")(function* (
      threadId: ThreadId,
    ) {
      yield* refreshProjectionThreadBackgroundTasks(sql, threadId).pipe(
        Effect.mapError(
          toPersistenceSqlError("ProjectionPipeline.refreshBackgroundTaskSummary:query"),
        ),
      );
    });

    // The obligation repository refreshes these columns on every mutation, so
    // this is the safety net for shell reads that follow event application:
    // it re-derives the same denormalized pending-work columns in the same
    // transaction as the rest of the shell summary.
    const refreshPendingWorkSummary = Effect.fn("refreshPendingWorkSummary")(function* (
      threadId: ThreadId,
    ) {
      yield* refreshProjectionThreadPendingWork(sql, threadId).pipe(
        Effect.mapError(
          toPersistenceSqlError("ProjectionPipeline.refreshPendingWorkSummary:query"),
        ),
      );
    });

    const refreshThreadShellSummary = Effect.fn("refreshThreadShellSummary")(function* (
      threadId: ThreadId,
    ) {
      yield* sql`
          UPDATE projection_threads
          SET latest_user_message_at = (
            SELECT MAX(message.created_at)
            FROM projection_thread_messages AS message
            WHERE message.thread_id = ${threadId}
              AND message.role = 'user'
          )
          WHERE thread_id = ${threadId}
        `.pipe(
        Effect.mapError(
          toPersistenceSqlError("ProjectionPipeline.refreshThreadShellSummary:messages"),
        ),
      );
      yield* refreshPendingApprovalSummary(threadId);
      yield* refreshPendingUserInputSummary(threadId);
      yield* refreshActionableProposedPlanSummary(threadId);
      yield* refreshPendingWorkSummary(threadId);
      yield* refreshBackgroundTaskSummary(threadId);
    });

    const refreshThreadShellSummaries = Effect.fn("refreshThreadShellSummaries")(function* (
      threadIds: ReadonlySet<string>,
    ) {
      yield* Effect.forEach(
        threadIds,
        (threadId) => refreshThreadShellSummary(ThreadId.make(threadId)),
        { concurrency: 1 },
      );
    });

    /**
     * A synthetic resume turn completing is itself the durable receipt that
     * its supervising obligation succeeded. Normally the scheduler observes
     * the same turn and performs this transition, but the provider lifecycle
     * and the supervisor fiber are independent streams: production has seen a
     * completed AGENT_STOP turn while its old startup-resume row remained
     * `executing`, leaving the shell stuck on "Auto-resuming thread…".
     *
     * Reconcile the exact owner from the synthetic source message. Requiring a
     * completed turn with finalized assistant output preserves the retry path
     * for empty upstream completions, while the compare-and-set makes this
     * safe to race with the scheduler's normal completion.
     */
    const completeResumeOwnerForTurn = Effect.fn("completeResumeOwnerForTurn")(function* (input: {
      readonly threadId: ThreadId;
      readonly turnId: TurnId;
      readonly occurredAt: string;
    }) {
      const turn = yield* projectionTurnRepository.getByTurnId({
        threadId: input.threadId,
        turnId: input.turnId,
      });
      if (
        Option.isNone(turn) ||
        turn.value.state !== "completed" ||
        turn.value.pendingMessageId === null
      ) {
        return;
      }

      const startupSourceTurnId = startupResumeSourceTurnId({
        threadId: input.threadId,
        messageId: turn.value.pendingMessageId,
      });
      const continuationSourceTurnId = agentContinuationSourceTurnId({
        threadId: input.threadId,
        messageId: turn.value.pendingMessageId,
      });
      const owner =
        startupSourceTurnId !== null
          ? { sourceTurnId: startupSourceTurnId, kind: "startup-resume" as const }
          : continuationSourceTurnId !== null
            ? {
                sourceTurnId: continuationSourceTurnId,
                kind: "agent-continuation" as const,
              }
            : null;
      if (owner === null) return;

      // Retirement only needs this turn's output. Loading and decoding a busy
      // thread's entire activity history here blocks the projection transaction.
      const messages = yield* sql<{
        readonly text: string;
        readonly attachmentCount: number | null;
      }>`
        SELECT text, json_array_length(attachments_json) AS "attachmentCount"
        FROM projection_thread_messages
        WHERE thread_id = ${input.threadId}
          AND turn_id = ${input.turnId}
          AND role = 'assistant'
          AND is_streaming = 0
      `.pipe(
        Effect.mapError(
          toPersistenceSqlError("ProjectionPipeline.completeResumeOwnerForTurn:messages"),
        ),
      );
      let producedOutput = messages.some(
        (message) => message.text.trim().length > 0 || (message.attachmentCount ?? 0) > 0,
      );
      if (!producedOutput) {
        const activities = yield* sql`
          SELECT 1
          FROM projection_thread_activities
            INDEXED BY idx_projection_thread_activities_turn_kind
          WHERE thread_id = ${input.threadId}
            AND turn_id = ${input.turnId}
            AND (
              kind GLOB 'tool.*'
              OR kind GLOB 'task.*'
              OR kind GLOB 'reasoning.*'
              OR kind GLOB 'turn.plan.*'
              OR kind GLOB 'approval.*'
              OR kind GLOB 'user-input.*'
            )
          LIMIT 1
        `.pipe(
          Effect.mapError(
            toPersistenceSqlError("ProjectionPipeline.completeResumeOwnerForTurn:activities"),
          ),
        );
        producedOutput = activities.length > 0;
      }
      if (!producedOutput) return;

      const obligation = yield* threadWorkObligationRepository.getByKey({
        threadId: input.threadId,
        ...owner,
      });
      if (
        Option.isNone(obligation) ||
        obligation.value.state === "completed" ||
        obligation.value.state === "cancelled"
      ) {
        return;
      }
      // Housekeeping must never fail the projection it rides on. This runs
      // inside the `thread.session.set` transaction that settles the turn;
      // when the transition below aborted (live 2026-09-02: the obligation
      // table's timestamp trigger rejected a provider's 27-character
      // microsecond stamp), the whole command rolled back, the session stayed
      // "running", and the thread showed "Working" after its reply had
      // finished with no way to auto-continue. The owner row is retired again
      // by the boot-time reconcile, so a missed retirement here is recoverable;
      // a stranded turn is not.
      yield* threadWorkObligationRepository
        .transition({
          obligationId: obligation.value.obligationId,
          expectedState: obligation.value.state,
          expectedAttempt: obligation.value.attempt,
          state: "completed",
          nextAttemptAt: null,
          claimedAt: null,
          leaseExpiresAt: null,
          blockedReason: null,
          updatedAt: input.occurredAt,
        })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("resume owner could not be retired on turn completion", {
              threadId: input.threadId,
              turnId: input.turnId,
              obligationId: obligation.value.obligationId,
              cause,
            }),
          ),
        );
    });

    const isSettingsOnlyTurn = Effect.fn("ProjectionPipeline.isSettingsOnlyTurn")(
      function* (input: {
        readonly threadId: ThreadId;
        readonly turnId: TurnId;
        readonly sourceMessageId: MessageId;
        readonly sourceText: string;
        readonly messages: ReadonlyArray<ProjectionThreadMessage>;
      }) {
        const activities = yield* sql<{ readonly kind: string; readonly messageId: string | null }>`
        SELECT kind, CASE WHEN kind = 'message.delivered' THEN
          json_extract(payload_json, '$.messageId') END AS "messageId"
        FROM projection_thread_activities
        WHERE turn_id = ${input.turnId} AND thread_id = ${input.threadId}
          AND (kind = 'message.delivered' OR kind GLOB 'tool.*' OR kind GLOB 'task.*')
      `.pipe(Effect.mapError(toPersistenceSqlError("ProjectionPipeline.isSettingsOnlyTurn:query")));
        return isControlOnlyAgentTurn({
          activities: activities.map(({ kind, messageId }) => ({
            kind,
            turnId: input.turnId,
            payload: { messageId },
          })),
          sourceTurnId: input.turnId,
          sourceUserMessageId: input.sourceMessageId,
          sourceUserMessageText: input.sourceText,
          messages: input.messages,
        });
      },
    );

    return {
      sql,
      eventStore,
      projectionStateRepository,
      projectionProjectRepository,
      projectionThreadRepository,
      projectionThreadMessageRepository,
      projectionThreadProposedPlanRepository,
      projectionThreadActivityRepository,
      activityFullOutputRepository,
      projectionThreadSessionRepository,
      projectionTurnRepository,
      projectionPendingApprovalRepository,
      threadWorkObligationRepository,
      fileSystem,
      path,
      serverConfig,
      getTurnStartCausality,
      resolveTurnCausalSource,
      refreshPendingApprovalSummary,
      refreshPendingUserInputSummary,
      refreshActionableProposedPlanSummary,
      refreshBackgroundTaskSummary,
      refreshPendingWorkSummary,
      refreshThreadShellSummary,
      refreshThreadShellSummaries,
      completeResumeOwnerForTurn,
      isSettingsOnlyTurn,
    };
  },
);

export type ProjectionPipelineContext = Effect.Success<
  ReturnType<typeof makeProjectionPipelineContext>
>;
