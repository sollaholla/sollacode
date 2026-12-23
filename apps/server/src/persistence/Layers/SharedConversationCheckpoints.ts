import { ThreadId, TurnId, type ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import type {
  ActiveSharedRequestRecord,
  SharedRequestReceiptRef,
} from "../../provider/sharedContextState.ts";
import { toPersistenceSqlError } from "../Errors.ts";
import {
  SharedConversationCheckpointStore,
  type SharedConversationCheckpointStoreShape,
} from "../Services/SharedConversationCheckpoints.ts";

const MAX_CHECKPOINTS_PER_INSTANCE = 64;

const StringArraySchema = Schema.Array(Schema.String);
const ReceiptArraySchema = Schema.Array(
  Schema.Struct({
    kind: Schema.String,
    toolName: Schema.String,
    receiptId: Schema.String,
    summary: Schema.String,
    recordedAt: Schema.Number,
    earlier: Schema.optional(Schema.Boolean),
  }),
);
const ImageArraySchema = Schema.Array(
  Schema.Struct({
    position: Schema.Number,
    attachmentId: Schema.String,
    messageId: Schema.optional(Schema.String),
    name: Schema.String,
    mimeType: Schema.String,
    path: Schema.String,
  }),
);

const decodeJsonOr = <A>(raw: string, schema: Schema.Decoder<A>, fallback: A): A => {
  try {
    const parsed: unknown = JSON.parse(raw);
    const decoded = Schema.decodeUnknownOption(schema)(parsed);
    return decoded._tag === "Some" ? decoded.value : fallback;
  } catch {
    return fallback;
  }
};

interface CheckpointRow {
  readonly chatId: string;
  readonly requestId: string;
  readonly workingDirectory: string;
  readonly mode: string;
  readonly isReview: number;
  readonly seq: number;
  readonly originalIntent: string;
  readonly latestSteeringJson: string;
  readonly constraintsJson: string;
  readonly decisionsJson: string;
  readonly pendingWork: string | null;
  readonly receiptsJson: string;
  readonly imagesJson: string;
  readonly parked: number;
  readonly waitSummary: string | null;
  readonly unknownOutcome: number;
  readonly unknownOutcomeReason: string | null;
  readonly updatedAt: number;
}

function rowToRecord(row: CheckpointRow): ActiveSharedRequestRecord {
  const receipts: ReadonlyArray<SharedRequestReceiptRef> = decodeJsonOr(
    row.receiptsJson,
    ReceiptArraySchema,
    [],
  );
  return {
    chatId: ThreadId.make(row.chatId),
    requestId: TurnId.make(row.requestId),
    workingDirectory: row.workingDirectory,
    mode: row.mode,
    isReview: row.isReview !== 0,
    seq: row.seq,
    originalIntent: row.originalIntent,
    latestSteering: decodeJsonOr(row.latestSteeringJson, StringArraySchema, []),
    constraints: decodeJsonOr(row.constraintsJson, StringArraySchema, []),
    decisions: decodeJsonOr(row.decisionsJson, StringArraySchema, []),
    pendingWork: row.pendingWork,
    receipts,
    images: decodeJsonOr(row.imagesJson, ImageArraySchema, []),
    parked: row.parked !== 0,
    waitSummary: row.waitSummary,
    unknownOutcome: row.unknownOutcome !== 0,
    unknownOutcomeReason: row.unknownOutcomeReason,
    summaryFailed: false,
    updatedAt: row.updatedAt,
  };
}

export function makeSharedConversationCheckpointStore(
  sql: SqlClient.SqlClient,
): SharedConversationCheckpointStoreShape {
  return {
    listByInstance: (instanceId: ProviderInstanceId) =>
      sql<CheckpointRow>`
        SELECT
          chat_id AS "chatId",
          request_id AS "requestId",
          working_directory AS "workingDirectory",
          mode,
          is_review AS "isReview",
          seq,
          original_intent AS "originalIntent",
          latest_steering_json AS "latestSteeringJson",
          constraints_json AS "constraintsJson",
          decisions_json AS "decisionsJson",
          pending_work AS "pendingWork",
          receipts_json AS "receiptsJson",
          images_json AS "imagesJson",
          parked,
          wait_summary AS "waitSummary",
          unknown_outcome AS "unknownOutcome",
          unknown_outcome_reason AS "unknownOutcomeReason",
          updated_at AS "updatedAt"
        FROM shared_conversation_checkpoints
        WHERE instance_id = ${instanceId}
        ORDER BY updated_at DESC
        LIMIT ${MAX_CHECKPOINTS_PER_INSTANCE}
      `.pipe(
        Effect.map((rows) => rows.map(rowToRecord)),
        Effect.mapError(toPersistenceSqlError("SharedConversationCheckpointStore.listByInstance")),
      ),

    upsert: (instanceId: ProviderInstanceId, record: ActiveSharedRequestRecord) =>
      sql<{ readonly chatId: string }>`
        INSERT INTO shared_conversation_checkpoints (
          instance_id,
          chat_id,
          request_id,
          working_directory,
          mode,
          is_review,
          seq,
          original_intent,
          latest_steering_json,
          constraints_json,
          decisions_json,
          pending_work,
          receipts_json,
          images_json,
          parked,
          wait_summary,
          unknown_outcome,
          unknown_outcome_reason,
          updated_at
        ) VALUES (
          ${instanceId},
          ${record.chatId},
          ${record.requestId},
          ${record.workingDirectory},
          ${record.mode},
          ${record.isReview ? 1 : 0},
          ${record.seq},
          ${record.originalIntent},
          ${JSON.stringify(record.latestSteering)},
          ${JSON.stringify(record.constraints)},
          ${JSON.stringify(record.decisions)},
          ${record.pendingWork},
          ${JSON.stringify(record.receipts)},
          ${JSON.stringify(record.images)},
          ${record.parked ? 1 : 0},
          ${record.waitSummary},
          ${record.unknownOutcome ? 1 : 0},
          ${record.unknownOutcomeReason},
          ${record.updatedAt}
        )
        ON CONFLICT(instance_id, chat_id) DO UPDATE SET
          request_id = excluded.request_id,
          working_directory = excluded.working_directory,
          mode = excluded.mode,
          is_review = excluded.is_review,
          seq = excluded.seq,
          original_intent = excluded.original_intent,
          latest_steering_json = excluded.latest_steering_json,
          constraints_json = excluded.constraints_json,
          decisions_json = excluded.decisions_json,
          pending_work = excluded.pending_work,
          receipts_json = excluded.receipts_json,
          images_json = excluded.images_json,
          parked = excluded.parked,
          wait_summary = excluded.wait_summary,
          unknown_outcome = excluded.unknown_outcome,
          unknown_outcome_reason = excluded.unknown_outcome_reason,
          updated_at = excluded.updated_at
        WHERE
          excluded.seq > shared_conversation_checkpoints.seq
          AND (excluded.request_id = shared_conversation_checkpoints.request_id
            OR excluded.updated_at >= shared_conversation_checkpoints.updated_at)
        RETURNING chat_id AS "chatId"
      `.pipe(
        // A chat works on one account at a time. What it left behind on another is out of date.
        Effect.tap(
          () =>
            sql`
            DELETE FROM shared_conversation_checkpoints
            WHERE chat_id = ${record.chatId}
              AND instance_id <> ${instanceId}
              AND updated_at <= ${record.updatedAt}
          `,
        ),
        Effect.tap(
          () =>
            sql`
            DELETE FROM shared_conversation_checkpoints
            WHERE instance_id = ${instanceId}
              AND chat_id NOT IN (
                SELECT chat_id
                FROM shared_conversation_checkpoints
                WHERE instance_id = ${instanceId}
                ORDER BY updated_at DESC
                LIMIT ${MAX_CHECKPOINTS_PER_INSTANCE}
              )
          `,
        ),
        Effect.map((rows) => rows.length === 1),
        Effect.mapError(toPersistenceSqlError("SharedConversationCheckpointStore.upsert")),
      ),

    deleteByChat: ({ instanceId, chatId, expectedRequestId }) =>
      (expectedRequestId !== undefined
        ? sql`
            DELETE FROM shared_conversation_checkpoints
            WHERE instance_id = ${instanceId}
              AND chat_id = ${chatId}
              AND request_id = ${expectedRequestId}
          `
        : sql`
            DELETE FROM shared_conversation_checkpoints
            WHERE chat_id = ${chatId}
          `
      ).pipe(
        Effect.asVoid,
        Effect.mapError(toPersistenceSqlError("SharedConversationCheckpointStore.deleteByChat")),
      ),

    hasLiveTrackedCommand: (chatId: ThreadId) =>
      sql<{ readonly found: number }>`
        SELECT 1 AS found
        FROM vibe_process_sessions
        WHERE thread_id = ${chatId}
          AND settled = 0
          AND stopping = 0
          AND retiring = 0
        LIMIT 1
      `.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.orElseSucceed(() => true),
      ),
  };
}

export const SharedConversationCheckpointStoreLive = Layer.effect(
  SharedConversationCheckpointStore,
  Effect.map(SqlClient.SqlClient, makeSharedConversationCheckpointStore),
);
