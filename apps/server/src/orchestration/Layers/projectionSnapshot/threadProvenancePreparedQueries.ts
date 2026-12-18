import { ACTION_APPROVAL_RESPONSE_MESSAGE_ID_PREFIX } from "@t3tools/shared/actionApproval";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import * as SqlSchema from "effect/unstable/sql/SqlSchema";

import {
  ProjectionOldestTurnRowSchema,
  ProjectionRequestRaisedLookupInput,
  ProjectionRequestRaisedRowSchema,
  ProjectionSideChatParentRowSchema,
  ProjectionTurnInputRowSchema,
  ProjectionTurnInputsLookupInput,
  ProjectionTurnSpanRowSchema,
  ProjectionTurnTriggerAsOfLookupInput,
  ProjectionTurnTriggerRowSchema,
  ProjectionWorkOriginCandidateRowSchema,
  ProjectionWorkOriginLookupInput,
  ProjectionWorkSenderRowSchema,
  ProjectionWorkSendersLookupInput,
  ThreadIdLookupInput,
  TURN_INPUT_SHORT_TEXT_CHARS,
  TURN_PROVENANCE_MESSAGE_SCAN_LIMIT,
  TURN_PROVENANCE_ORIGIN_CANDIDATES,
  TURN_PROVENANCE_REQUEST_SCAN_LIMIT,
  TURN_PROVENANCE_SENDER_LIMIT,
  TURN_PROVENANCE_TURN_LIMIT,
} from "./rowSchemas.ts";

export function makeThreadProvenancePreparedQueries(sql: SqlClient.SqlClient) {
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

  return {
    getTurnTriggerRow,
    listTurnSpansUpTo,
    listTurnInputsUpTo,
    listWorkOriginCandidatesUpTo,
    getOldestScannedTurn,
    getRequestRaisedAt,
    listWorkSendersSince,
    getSideChatParentRow,
  };
}
