import {
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  OrchestrationProposedPlanId,
  ThreadId,
} from "@t3tools/contracts";
import { ACTIVE_TURN_WORK_SOURCE_PREFIX } from "../../agentModeContinuation.ts";
import { HELD_MESSAGE_PREFIX } from "@t3tools/shared/heldMessages";
import { ACTION_APPROVAL_RESPONSE_MESSAGE_ID_PREFIX } from "@t3tools/shared/actionApproval";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as SqlSchema from "effect/unstable/sql/SqlSchema";

import { openUserInputActivityIds } from "../../../persistence/OpenUserInputActivities.ts";
import {
  ProjectionThreadMessageDbRowSchema,
  ProjectionThreadProposedPlanDbRowSchema,
  ProjectionThreadActivityDbRowSchema,
  ProjectionThreadSessionDbRowSchema,
  ProjectionCheckpointDbRowSchema,
  ProjectionLatestTurnDbRowSchema,
  ProjectionLatestToolDbRowSchema,
  ThreadIdLookupInput,
  ThreadActivityWindowLookupInput,
  ThreadMessageWindowLookupInput,
  HeldMessageObligationRow,
  ThreadCheckpointWindowLookupInput,
  ThreadMessageHistoryLookupInput,
  ThreadActivityHistoryLookupInput,
  ThreadHistoryCountsRowSchema,
  ThreadTaskLookupInput,
  ThreadActivityLookupInput,
  ThreadMessageLookupInput,
  ProjectionTurnTriggerRowSchema,
  ProjectionTurnInputRowSchema,
  ProjectionTurnInputsLookupInput,
  ProjectionTurnTriggerAsOfLookupInput,
  ProjectionTurnSpanRowSchema,
  ProjectionWorkOriginCandidateRowSchema,
  ProjectionWorkOriginLookupInput,
  ProjectionOldestTurnRowSchema,
  ProjectionRequestRaisedLookupInput,
  ProjectionRequestRaisedRowSchema,
  ProjectionWorkSenderRowSchema,
  ProjectionWorkSendersLookupInput,
  ProjectionSideChatParentRowSchema,
  ProjectionTaskTitleRowSchema,
  FullThreadDiffContextLookupInput,
  ProjectionFullThreadDiffContextRowSchema,
  TURN_PROVENANCE_TURN_LIMIT,
  TURN_PROVENANCE_MESSAGE_SCAN_LIMIT,
  TURN_PROVENANCE_ORIGIN_CANDIDATES,
  TURN_PROVENANCE_REQUEST_SCAN_LIMIT,
  TURN_PROVENANCE_SENDER_LIMIT,
  TURN_INPUT_SHORT_TEXT_CHARS,
} from "./rowSchemas.ts";

export function makeThreadPreparedQueries(sql: SqlClient.SqlClient) {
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

  return {
    getTurnTriggerRow,
    listTurnSpansUpTo,
    listTurnInputsUpTo,
    listWorkOriginCandidatesUpTo,
    getOldestScannedTurn,
    getRequestRaisedAt,
    listWorkSendersSince,
    getSideChatParentRow,
    listThreadMessageRowsByThread,
    listRecentThreadMessageRowsByThread,
    listHeldMessageObligationRows,
    listOlderThreadMessageRows,
    listThreadProposedPlanRowsByThread,
    listThreadActivityRowsByThread,
    getLatestClientModelSelectionRow,
    listRecentThreadActivityRowsByThread,
    listOpenUserInputRows,
    listOlderThreadActivityRows,
    listThreadTaskLifecycleRows,
    listLatestThreadTaskListRows,
    getThreadHistoryCountsRow,
    getThreadActivityRowById,
    getThreadMessageRowById,
    listThreadMessageRowsByIds,
    buildFtsOrQueryForTerms,
    listThreadAssistantMessageRowsMentioning,
    listAnyAssistantMessageRowsMentioning,
    listAnyFileToolActivityRowsMentioning,
    getLatestTaskTitleRow,
    getThreadSessionRowByThread,
    getLatestTurnRowByThread,
    listLatestToolRowsByThread,
    getThreadSourceProposedPlanRow,
    listCheckpointRowsByThread,
    listRecentCheckpointRowsByThread,
    getFullThreadDiffContextRow,
  };
}

export type ThreadPreparedQueries = ReturnType<typeof makeThreadPreparedQueries>;
