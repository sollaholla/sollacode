import { MessageId, ThreadId } from "@t3tools/contracts";
import { HELD_MESSAGE_PREFIX } from "@t3tools/shared/heldMessages";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import * as SqlSchema from "effect/unstable/sql/SqlSchema";

import { ACTIVE_TURN_WORK_SOURCE_PREFIX } from "../../agentModeContinuation.ts";
import {
  HeldMessageObligationRow,
  ProjectionThreadMessageDbRowSchema,
  ThreadIdLookupInput,
  ThreadMessageHistoryLookupInput,
  ThreadMessageLookupInput,
  ThreadMessageWindowLookupInput,
} from "./rowSchemas.ts";

export function makeThreadMessagePreparedQueries(sql: SqlClient.SqlClient) {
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
    execute: ({ threadId, limit, excludeVoiceTranscripts }) =>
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
            ${excludeVoiceTranscripts ? sql`AND voice_transcript = 0` : sql``}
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

  return {
    listThreadMessageRowsByThread,
    listRecentThreadMessageRowsByThread,
    listHeldMessageObligationRows,
    listOlderThreadMessageRows,
    getThreadMessageRowById,
    listThreadMessageRowsByIds,
    buildFtsOrQueryForTerms,
    listThreadAssistantMessageRowsMentioning,
    listAnyAssistantMessageRowsMentioning,
  };
}
