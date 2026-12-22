import {
  IsoDateTime,
  ThreadId,
  TurnId,
  VmAgentDelegationId,
  VmAgentId,
  VmAgentTaskId,
  VmAgentTaskRunId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as SqlSchema from "effect/unstable/sql/SqlSchema";

import { isInUnbrokenSyntheticLineage } from "../confirmedRecoveryChain.ts";
import { toPersistenceSqlError } from "../Errors.ts";
import { STOPPED_BEFORE_SEND_REASON } from "../Services/ThreadWorkObligations.ts";
import {
  VmAgentScheduledSideChatStore,
  type ActiveScheduledRunProvenance,
  type ScheduledSideChatCleanupCandidate,
  type VmAgentScheduledSideChatRecord,
  type VmAgentScheduledSideChatStoreShape,
} from "../Services/VmAgentScheduledSideChats.ts";

const ScheduledSideChatRecordSchema = Schema.Struct({
  threadId: ThreadId,
  parentThreadId: ThreadId,
  vmAgentId: VmAgentId,
  scheduleTaskId: VmAgentTaskId,
  scheduleRunId: VmAgentTaskRunId,
  sourceKind: Schema.Literals(["side-chat", "delegation"]),
  delegationId: Schema.NullOr(VmAgentDelegationId),
  createdAt: IsoDateTime,
  autoArchivedAt: Schema.NullOr(IsoDateTime),
  restoredAt: Schema.NullOr(IsoDateTime),
});

const CleanupCandidateSchema = Schema.Struct({
  threadId: ThreadId,
  parentThreadId: ThreadId,
  completedTurnId: TurnId,
  completedAt: IsoDateTime,
  updatedAt: IsoDateTime,
});

/**
 * Shared eligibility SQL predicate used both when selecting cleanup candidates
 * and when atomically rechecking a candidate inside `OrchestrationEngine`'s
 * `thread.archive` transaction. Losing eligibility at any point preserves the
 * side chat.
 */
function eligibleScheduledSideChats(sql: SqlClient.SqlClient) {
  return sql`
    FROM vm_agent_scheduled_side_chats AS sc
    INNER JOIN projection_threads AS thread
      ON thread.thread_id = sc.thread_id
    LEFT JOIN projection_thread_sessions AS session
      ON session.thread_id = thread.thread_id
    INNER JOIN projection_turns AS latest_turn
      ON latest_turn.thread_id = thread.thread_id
      AND latest_turn.turn_id = thread.latest_turn_id
    LEFT JOIN vm_agent_delegations AS delegation
      ON sc.delegation_id IS NOT NULL
      AND delegation.delegation_id = sc.delegation_id
    WHERE sc.restored_at IS NULL
      AND thread.deleted_at IS NULL
      AND thread.archived_at IS NULL
      AND thread.is_side_chat = 1
      AND thread.side_chat_parent_thread_id = sc.parent_thread_id
      AND thread.pinned_at IS NULL
      AND thread.pending_approval_count = 0
      AND thread.pending_user_input_count = 0
      AND thread.has_actionable_proposed_plan = 0
      AND thread.pending_work_state IS NULL
      AND thread.background_task_count = 0
      AND (
        session.thread_id IS NULL
        OR (
          session.status IN ('idle', 'ready', 'stopped', 'interrupted')
          AND session.active_turn_id IS NULL
        )
      )
      AND latest_turn.state = 'completed'
      AND latest_turn.completed_at IS NOT NULL
      AND julianday(latest_turn.completed_at) IS NOT NULL
      AND (
        thread.latest_user_message_at IS NULL
        OR (
          julianday(thread.latest_user_message_at) IS NOT NULL
          AND julianday(thread.latest_user_message_at) <= julianday(latest_turn.completed_at)
        )
      )
      AND NOT EXISTS (
        SELECT 1 FROM projection_turns AS active_turn
        WHERE active_turn.thread_id = thread.thread_id
          AND active_turn.state IN ('pending', 'running')
      )
      AND NOT EXISTS (
        SELECT 1 FROM thread_work_obligations AS work
        WHERE work.thread_id = thread.thread_id
          AND (
            work.state NOT IN ('completed', 'cancelled')
            OR work.blocked_reason = ${STOPPED_BEFORE_SEND_REASON}
          )
      )
      AND (
        sc.source_kind = 'side-chat'
        OR (
          sc.source_kind = 'delegation'
          AND sc.delegation_id IS NOT NULL
          AND delegation.delegation_id IS NOT NULL
          AND delegation.status = 'completed'
          AND NOT EXISTS (
            SELECT 1 FROM vm_agent_delegation_messages AS dmsg
            WHERE dmsg.delegation_id = delegation.delegation_id
              AND dmsg.delivery = 'pending'
          )
        )
      )
  `;
}

/**
 * Atomic transactional recheck run inside `OrchestrationEngine` before
 * committing a scheduled side-chat archive command.
 */
export const canArchiveScheduledSideChatCandidate = Effect.fn(
  "canArchiveScheduledSideChatCandidate",
)(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly threadId: ThreadId;
    readonly expectedParentThreadId: ThreadId;
    readonly expectedCompletedTurnId: TurnId;
    readonly expectedCompletedAt: IsoDateTime;
    readonly expectedUpdatedAt: IsoDateTime;
  },
) {
  const rows = yield* sql`
    SELECT 1
    ${eligibleScheduledSideChats(sql)}
      AND sc.thread_id = ${input.threadId}
      AND sc.parent_thread_id = ${input.expectedParentThreadId}
      AND latest_turn.turn_id = ${input.expectedCompletedTurnId}
      AND latest_turn.completed_at = ${input.expectedCompletedAt}
      AND thread.updated_at = ${input.expectedUpdatedAt}
  `;
  return rows.length === 1;
});

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const mapError = (operation: string) =>
    Effect.mapError(toPersistenceSqlError(`VmAgentScheduledSideChatStore.${operation}:query`));

  const getByThreadIdRow = SqlSchema.findOneOption({
    Request: Schema.Struct({ threadId: ThreadId }),
    Result: ScheduledSideChatRecordSchema,
    execute: ({ threadId }) => sql`
      SELECT
        thread_id AS "threadId",
        parent_thread_id AS "parentThreadId",
        vm_agent_id AS "vmAgentId",
        schedule_task_id AS "scheduleTaskId",
        schedule_run_id AS "scheduleRunId",
        source_kind AS "sourceKind",
        delegation_id AS "delegationId",
        created_at AS "createdAt",
        auto_archived_at AS "autoArchivedAt",
        restored_at AS "restoredAt"
      FROM vm_agent_scheduled_side_chats
      WHERE thread_id = ${threadId}
    `,
  });

  const listCleanupCandidateRows = SqlSchema.findAll({
    Request: Schema.Struct({
      parentThreadId: ThreadId,
      scheduleTaskId: VmAgentTaskId,
    }),
    Result: CleanupCandidateSchema,
    execute: ({ parentThreadId, scheduleTaskId }) => sql`
      SELECT
        sc.thread_id AS "threadId",
        sc.parent_thread_id AS "parentThreadId",
        latest_turn.turn_id AS "completedTurnId",
        latest_turn.completed_at AS "completedAt",
        thread.updated_at AS "updatedAt"
      ${eligibleScheduledSideChats(sql)}
        AND sc.parent_thread_id = ${parentThreadId}
        AND sc.schedule_task_id = ${scheduleTaskId}
      ORDER BY
        julianday(latest_turn.completed_at) DESC,
        latest_turn.completed_at DESC,
        julianday(thread.updated_at) DESC,
        sc.created_at DESC,
        sc.thread_id DESC
    `,
  });

  const resolveActiveScheduledRunProvenance: VmAgentScheduledSideChatStoreShape["resolveActiveScheduledRunProvenance"] =
    (sourceThreadId) =>
      Effect.gen(function* () {
        // Case 1: sourceThreadId is a custom agent's persistent parent thread.
        const [agentRow] = yield* sql<{ readonly vmAgentId: VmAgentId }>`
          SELECT vm_agent_id AS "vmAgentId"
          FROM vm_agents
          WHERE thread_id = ${sourceThreadId}
          LIMIT 1
        `;
        if (agentRow) {
          const [runRow] = yield* sql<{
            readonly runId: VmAgentTaskRunId;
            readonly taskId: VmAgentTaskId;
            readonly messageId: string;
          }>`
            SELECT
              run.run_id AS "runId",
              run.task_id AS "taskId",
              run.message_id AS "messageId"
            FROM vm_agent_task_runs AS run
            INNER JOIN vm_agent_tasks AS task ON task.task_id = run.task_id
            WHERE run.vm_agent_id = ${agentRow.vmAgentId}
              AND run.status = 'running'
              AND run.message_id IS NOT NULL
              AND task.delegation_id IS NULL
              AND task.schedule_json IS NOT NULL
            ORDER BY run.created_at DESC
            LIMIT 1
          `;
          if (!runRow) {
            return Option.none<ActiveScheduledRunProvenance>();
          }

          // Confirm the currently active turn on the parent thread belongs to
          // this scheduled run (either root turn or unbroken synthetic resume).
          const [activeTurnRow] = yield* sql<{ readonly activeTurnId: string | null }>`
            SELECT COALESCE(
              (
                SELECT session.active_turn_id
                FROM projection_thread_sessions AS session
                WHERE session.thread_id = ${sourceThreadId}
                LIMIT 1
              ),
              (
                SELECT turn.turn_id
                FROM projection_turns AS turn
                WHERE turn.thread_id = ${sourceThreadId}
                  AND turn.state = 'running'
                  AND turn.turn_id IS NOT NULL
                ORDER BY turn.row_id DESC
                LIMIT 1
              )
            ) AS "activeTurnId"
          `;
          const activeTurnId = activeTurnRow?.activeTurnId ?? null;
          if (activeTurnId !== null) {
            const [matched] = yield* sql<{ readonly ok: number }>`
              SELECT 1 AS "ok"
              WHERE ${isInUnbrokenSyntheticLineage(sql, {
                threadId: sql`${sourceThreadId}`,
                sourceMessageId: sql`${runRow.messageId}`,
                candidateTurnId: sql`${activeTurnId}`,
              })}
            `;
            if (!matched) {
              return Option.none<ActiveScheduledRunProvenance>();
            }
          } else {
            const [matched] = yield* sql<{ readonly ok: number }>`
              SELECT 1 AS "ok"
              WHERE (
                EXISTS (
                  SELECT 1 FROM projection_turns AS pt
                  WHERE pt.thread_id = ${sourceThreadId}
                    AND pt.state IN ('pending', 'running')
                    AND pt.pending_message_id = ${runRow.messageId}
                )
                OR (
                  SELECT msg.message_id
                  FROM projection_thread_messages AS msg
                  WHERE msg.thread_id = ${sourceThreadId}
                    AND msg.role = 'user'
                    AND COALESCE(msg.voice_transcript, 0) = 0
                  ORDER BY msg.created_at DESC, msg.message_id DESC
                  LIMIT 1
                ) = ${runRow.messageId}
              )
              AND NOT EXISTS (
                SELECT 1 FROM projection_turns AS pt
                WHERE pt.thread_id = ${sourceThreadId}
                  AND pt.state IN ('pending', 'running')
                  AND pt.pending_message_id IS NOT NULL
                  AND pt.pending_message_id <> ${runRow.messageId}
                  AND pt.pending_message_id NOT LIKE 'startup-auto-resume-message:' || ${sourceThreadId} || ':%'
                  AND pt.pending_message_id NOT LIKE 'agent-auto-resume-message:' || ${sourceThreadId} || ':%'
                  AND pt.pending_message_id <> 'active-turn-recovery-delivery:' || ${sourceThreadId} || ':' || ${runRow.messageId}
              )
            `;
            if (!matched) {
              return Option.none<ActiveScheduledRunProvenance>();
            }
          }

          return Option.some<ActiveScheduledRunProvenance>({
            vmAgentId: agentRow.vmAgentId,
            parentThreadId: sourceThreadId,
            scheduleTaskId: runRow.taskId,
            scheduleRunId: runRow.runId,
          });
        }

        // Case 2: sourceThreadId is an existing schedule-generated side chat
        // spawning a sibling side chat hoisted to the same parent thread.
        const [sideChatRow] = yield* sql<{
          readonly vmAgentId: VmAgentId;
          readonly parentThreadId: ThreadId;
          readonly scheduleTaskId: VmAgentTaskId;
          readonly scheduleRunId: VmAgentTaskRunId;
        }>`
          SELECT
            sc.vm_agent_id AS "vmAgentId",
            sc.parent_thread_id AS "parentThreadId",
            sc.schedule_task_id AS "scheduleTaskId",
            sc.schedule_run_id AS "scheduleRunId"
          FROM vm_agent_scheduled_side_chats AS sc
          INNER JOIN projection_threads AS thread
            ON thread.thread_id = sc.thread_id
          WHERE sc.thread_id = ${sourceThreadId}
            AND thread.deleted_at IS NULL
            AND thread.archived_at IS NULL
            AND thread.is_side_chat = 1
            AND thread.side_chat_parent_thread_id = sc.parent_thread_id
          LIMIT 1
        `;
        if (!sideChatRow) {
          return Option.none<ActiveScheduledRunProvenance>();
        }

        // Ensure the latest user turn on the spawning side chat was agent-driven
        // rather than a manual human follow-up inside the side chat.
        const [latestUserMessage] = yield* sql<{
          readonly senderThreadId: string | null;
          readonly inputOrigin: string | null;
        }>`
          SELECT
            sender_thread_id AS "senderThreadId",
            input_origin AS "inputOrigin"
          FROM projection_thread_messages
          WHERE thread_id = ${sourceThreadId}
            AND role = 'user'
            AND COALESCE(voice_transcript, 0) = 0
          ORDER BY created_at DESC, message_id DESC
          LIMIT 1
        `;
        if (
          !latestUserMessage ||
          (latestUserMessage.senderThreadId === null &&
            latestUserMessage.inputOrigin !== "agent-loop")
        ) {
          return Option.none<ActiveScheduledRunProvenance>();
        }

        return Option.some<ActiveScheduledRunProvenance>({
          vmAgentId: sideChatRow.vmAgentId,
          parentThreadId: sideChatRow.parentThreadId,
          scheduleTaskId: sideChatRow.scheduleTaskId,
          scheduleRunId: sideChatRow.scheduleRunId,
        });
      }).pipe(mapError("resolveActiveScheduledRunProvenance"));

  const record: VmAgentScheduledSideChatStoreShape["record"] = (input) =>
    sql`
      INSERT OR IGNORE INTO vm_agent_scheduled_side_chats (
        thread_id,
        parent_thread_id,
        vm_agent_id,
        schedule_task_id,
        schedule_run_id,
        source_kind,
        delegation_id,
        created_at,
        auto_archived_at,
        restored_at
      ) VALUES (
        ${input.threadId},
        ${input.parentThreadId},
        ${input.vmAgentId},
        ${input.scheduleTaskId},
        ${input.scheduleRunId},
        ${input.sourceKind},
        ${input.delegationId},
        ${input.createdAt},
        NULL,
        NULL
      )
    `.pipe(Effect.asVoid, mapError("record"));

  const getByThreadId: VmAgentScheduledSideChatStoreShape["getByThreadId"] = (threadId) =>
    getByThreadIdRow({ threadId }).pipe(
      mapError("getByThreadId"),
      Effect.map(Option.map((row): VmAgentScheduledSideChatRecord => row)),
    );

  const listCleanupCandidates: VmAgentScheduledSideChatStoreShape["listCleanupCandidates"] = (
    input,
  ) =>
    listCleanupCandidateRows(input).pipe(
      mapError("listCleanupCandidates"),
      Effect.map((rows): ReadonlyArray<ScheduledSideChatCleanupCandidate> => rows),
    );

  return {
    resolveActiveScheduledRunProvenance,
    record,
    getByThreadId,
    listCleanupCandidates,
  } satisfies VmAgentScheduledSideChatStoreShape;
});

export const VmAgentScheduledSideChatStoreLive = Layer.effect(VmAgentScheduledSideChatStore, make);
