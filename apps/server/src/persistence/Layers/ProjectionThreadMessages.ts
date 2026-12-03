import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as SqlSchema from "effect/unstable/sql/SqlSchema";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import {
  ChatAttachment,
  MessageId,
  ThreadId,
  OrchestrationMessageInputOrigin,
  VmAgentDelegationId,
} from "@t3tools/contracts";

import { toPersistenceSqlError } from "../Errors.ts";
import {
  GetProjectionThreadMessageInput,
  ProjectionThreadMessageRepository,
  type ProjectionThreadMessageRepositoryShape,
  DeleteProjectionThreadMessageInput,
  DeleteProjectionThreadMessagesInput,
  ListProjectionThreadMessagesInput,
  ProjectionThreadMessage,
} from "../Services/ProjectionThreadMessages.ts";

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

function toProjectionThreadMessage(
  row: Schema.Schema.Type<typeof ProjectionThreadMessageDbRowSchema>,
): ProjectionThreadMessage {
  return {
    messageId: row.messageId,
    threadId: row.threadId,
    turnId: row.turnId,
    role: row.role,
    text: row.text,
    ...(row.inputOrigin !== null ? { inputOrigin: row.inputOrigin } : {}),
    ...(row.senderThreadId != null ? { senderThreadId: row.senderThreadId } : {}),
    ...(row.senderThreadTitle != null ? { senderThreadTitle: row.senderThreadTitle } : {}),
    ...(row.delegationId !== null ? { delegationId: row.delegationId } : {}),
    ...(row.voiceTranscript === 1 ? { voiceTranscript: true } : {}),
    ...(row.replyToMessageId != null
      ? { replyTo: { messageId: row.replyToMessageId, excerpt: row.replyToExcerpt ?? "" } }
      : {}),
    isStreaming: row.isStreaming === 1,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    ...(row.attachments !== null ? { attachments: row.attachments } : {}),
  };
}

const makeProjectionThreadMessageRepository = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const upsertProjectionThreadMessageRow = SqlSchema.void({
    Request: ProjectionThreadMessage,
    execute: (row) => {
      const nextAttachmentsJson =
        row.attachments !== undefined ? JSON.stringify(row.attachments) : null;
      return sql`
        INSERT INTO projection_thread_messages (
          message_id,
          thread_id,
          turn_id,
          role,
          text,
          input_origin,
          sender_thread_id,
          sender_thread_title,
          delegation_id,
          voice_transcript,
          reply_to_message_id,
          reply_to_excerpt,
          attachments_json,
          is_streaming,
          created_at,
          updated_at
        )
        VALUES (
          ${row.messageId},
          ${row.threadId},
          ${row.turnId},
          ${row.role},
          ${row.text},
          ${row.inputOrigin ?? null},
          ${row.senderThreadId ?? null},
          ${row.senderThreadTitle ?? null},
          ${row.delegationId ?? null},
          ${row.voiceTranscript === true ? 1 : 0},
          ${row.replyTo?.messageId ?? null},
          ${row.replyTo?.excerpt ?? null},
          COALESCE(
            ${nextAttachmentsJson},
            (
              SELECT attachments_json
              FROM projection_thread_messages
              WHERE message_id = ${row.messageId}
            )
          ),
          ${row.isStreaming ? 1 : 0},
          ${row.createdAt},
          ${row.updatedAt}
        )
        ON CONFLICT (message_id)
        DO UPDATE SET
          thread_id = excluded.thread_id,
          turn_id = excluded.turn_id,
          role = excluded.role,
          text = excluded.text,
          sender_thread_id = COALESCE(excluded.sender_thread_id, projection_thread_messages.sender_thread_id),
          sender_thread_title = COALESCE(excluded.sender_thread_title, projection_thread_messages.sender_thread_title),
          input_origin = COALESCE(excluded.input_origin, projection_thread_messages.input_origin),
          delegation_id = COALESCE(
            excluded.delegation_id,
            projection_thread_messages.delegation_id
          ),
          voice_transcript = MAX(
            excluded.voice_transcript,
            projection_thread_messages.voice_transcript
          ),
          reply_to_message_id = COALESCE(
            excluded.reply_to_message_id,
            projection_thread_messages.reply_to_message_id
          ),
          reply_to_excerpt = COALESCE(
            excluded.reply_to_excerpt,
            projection_thread_messages.reply_to_excerpt
          ),
          attachments_json = COALESCE(
            excluded.attachments_json,
            projection_thread_messages.attachments_json
          ),
          is_streaming = excluded.is_streaming,
          created_at = excluded.created_at,
          updated_at = excluded.updated_at
      `;
    },
  });

  const getProjectionThreadMessageRow = SqlSchema.findOneOption({
    Request: GetProjectionThreadMessageInput,
    Result: ProjectionThreadMessageDbRowSchema,
    execute: ({ messageId }) =>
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
        WHERE message_id = ${messageId}
        LIMIT 1
      `,
  });

  const listProjectionThreadMessageRows = SqlSchema.findAll({
    Request: ListProjectionThreadMessagesInput,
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

  const deleteProjectionThreadMessageRows = SqlSchema.void({
    Request: DeleteProjectionThreadMessagesInput,
    execute: ({ threadId }) =>
      sql`
        DELETE FROM projection_thread_messages
        WHERE thread_id = ${threadId}
      `,
  });

  const deleteProjectionThreadMessageRow = SqlSchema.void({
    Request: DeleteProjectionThreadMessageInput,
    execute: ({ threadId, messageId }) =>
      sql`
        DELETE FROM projection_thread_messages
        WHERE thread_id = ${threadId} AND message_id = ${messageId}
      `,
  });

  const upsert: ProjectionThreadMessageRepositoryShape["upsert"] = (row) =>
    upsertProjectionThreadMessageRow(row).pipe(
      Effect.mapError(toPersistenceSqlError("ProjectionThreadMessageRepository.upsert:query")),
    );

  const getByMessageId: ProjectionThreadMessageRepositoryShape["getByMessageId"] = (input) =>
    getProjectionThreadMessageRow(input).pipe(
      Effect.mapError(
        toPersistenceSqlError("ProjectionThreadMessageRepository.getByMessageId:query"),
      ),
      Effect.map(Option.map(toProjectionThreadMessage)),
    );

  const listByThreadId: ProjectionThreadMessageRepositoryShape["listByThreadId"] = (input) =>
    listProjectionThreadMessageRows(input).pipe(
      Effect.mapError(
        toPersistenceSqlError("ProjectionThreadMessageRepository.listByThreadId:query"),
      ),
      Effect.map((rows) => rows.map(toProjectionThreadMessage)),
    );

  const deleteByThreadId: ProjectionThreadMessageRepositoryShape["deleteByThreadId"] = (input) =>
    deleteProjectionThreadMessageRows(input).pipe(
      Effect.mapError(
        toPersistenceSqlError("ProjectionThreadMessageRepository.deleteByThreadId:query"),
      ),
    );

  const deleteByMessageId: ProjectionThreadMessageRepositoryShape["deleteByMessageId"] = (input) =>
    deleteProjectionThreadMessageRow(input).pipe(
      Effect.mapError(
        toPersistenceSqlError("ProjectionThreadMessageRepository.deleteByMessageId:query"),
      ),
    );

  return {
    upsert,
    getByMessageId,
    listByThreadId,
    deleteByThreadId,
    deleteByMessageId,
  } satisfies ProjectionThreadMessageRepositoryShape;
});

export const ProjectionThreadMessageRepositoryLive = Layer.effect(
  ProjectionThreadMessageRepository,
  makeProjectionThreadMessageRepository,
);
