import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { coalesceMessageSentPayloads } from "../../persistence/Layers/OrchestrationEventStore.ts";
import { OrchestrationCommandReceiptRepository } from "../../persistence/Services/OrchestrationCommandReceipts.ts";

/**
 * Background retention and lossless backfill compaction for `state.sqlite`.
 *
 * Complements the write-path pruning in `OrchestrationEventStore` and
 * `ProjectionThreadActivities` so pre-existing bloat in long-lived databases is
 * steadily reclaimed without disrupting active chat sessions:
 * 1. Prunes superseded ephemeral telemetry (`context-window.updated`,
 *    `provider.usage.updated`) in both `orchestration_events` and
 *    `projection_thread_activities`, keeping the newest row per `(thread, kind)`.
 * 2. Prunes superseded `tool.updated` rows in BOTH `orchestration_events` and
 *    `projection_thread_activities` once a `tool.completed` exists for the same
 *    `(thread, toolCallId)`.
 * 3. Atomically coalesces historical streaming `thread.message-sent` chunks into
 *    their finalized (`streaming: false`) row using the exact replay fold rule.
 * 4. Prunes completed (`accepted`/`rejected`) `orchestration_command_receipts`
 *    older than the retention horizon (default 7 days) via the partial index on
 *    `(status, accepted_at)`.
 *
 * Progress across historical tables is recorded in the durable single-row cursor
 * `event_store_retention_compaction_state` (Migration 152) so restarts resume
 * without rescanning from row 0, and once the historical backfill completes,
 * periodic passes only run bounded indexed receipt pruning.
 */
export interface EventStoreRetentionCompactionOptions {
  readonly startDelayMs?: number;
  readonly intervalMs?: number;
  readonly batchLimit?: number;
  readonly batchPauseMs?: number;
  readonly receiptRetentionMs?: number;
  readonly maxBatchesPerPass?: number;
}

export interface EventStoreRetentionPassStats {
  readonly prunedEphemeralEventRows: number;
  readonly prunedEphemeralProjectionRows: number;
  readonly prunedToolUpdateEventRows: number;
  readonly prunedToolUpdateProjectionRows: number;
  readonly coalescedMessages: number;
  readonly prunedStreamingMessageRows: number;
  readonly prunedReceipts: number;
  readonly backfillCompleted: boolean;
}

const DEFAULT_START_DELAY_MS = 60_000;
const DEFAULT_INTERVAL_MS = 6 * 60 * 60 * 1_000;
const DEFAULT_BATCH_LIMIT = 200;
const DEFAULT_BATCH_PAUSE_MS = 150;
const DEFAULT_MAX_BATCHES_PER_PASS = 25;
export const DEFAULT_COMMAND_RECEIPT_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;

const decodeUnknownJsonOption = Schema.decodeUnknownOption(Schema.UnknownFromJsonString);
const encodeUnknownJsonSync = Schema.encodeSync(Schema.UnknownFromJsonString);

interface MessageSentRowPayload {
  readonly threadId: string;
  readonly messageId: string;
  readonly role: string;
  readonly text: string;
  readonly textMode?: "append" | "replace" | undefined;
  readonly attachments?: ReadonlyArray<unknown> | undefined;
  readonly turnId: string | null;
  readonly streaming: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

function isMessageSentRowPayload(value: unknown): value is MessageSentRowPayload {
  if (value === null || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.messageId === "string" &&
    typeof candidate.text === "string" &&
    typeof candidate.streaming === "boolean" &&
    typeof candidate.createdAt === "string" &&
    typeof candidate.updatedAt === "string"
  );
}

interface RetentionCursorRow {
  readonly ephemeralEventSequence: number;
  readonly ephemeralProjectionRowid: number;
  readonly toolUpdateEventSequence: number;
  readonly toolUpdateProjectionRowid: number;
  readonly messageCoalesceSequence: number;
  readonly completedAt: string | null;
}

const EMPTY_STATS: EventStoreRetentionPassStats = {
  prunedEphemeralEventRows: 0,
  prunedEphemeralProjectionRows: 0,
  prunedToolUpdateEventRows: 0,
  prunedToolUpdateProjectionRows: 0,
  coalescedMessages: 0,
  prunedStreamingMessageRows: 0,
  prunedReceipts: 0,
  backfillCompleted: false,
};

export const runEventStoreRetentionPass = (
  options?: Pick<
    EventStoreRetentionCompactionOptions,
    "batchLimit" | "batchPauseMs" | "receiptRetentionMs" | "maxBatchesPerPass"
  >,
): Effect.Effect<
  EventStoreRetentionPassStats,
  never,
  SqlClient.SqlClient | OrchestrationCommandReceiptRepository
> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const receipts = yield* OrchestrationCommandReceiptRepository;
    const batchLimit = Math.max(1, options?.batchLimit ?? DEFAULT_BATCH_LIMIT);
    const batchPauseMs = Math.max(0, options?.batchPauseMs ?? DEFAULT_BATCH_PAUSE_MS);
    const maxBatches = Math.max(1, options?.maxBatchesPerPass ?? DEFAULT_MAX_BATCHES_PER_PASS);
    const retentionMs = Math.max(
      0,
      options?.receiptRetentionMs ?? DEFAULT_COMMAND_RECEIPT_RETENTION_MS,
    );

    let prunedEphemeralEventRows = 0;
    let prunedEphemeralProjectionRows = 0;
    let prunedToolUpdateEventRows = 0;
    let prunedToolUpdateProjectionRows = 0;
    let coalescedMessages = 0;
    let prunedStreamingMessageRows = 0;
    let prunedReceipts = 0;

    // Load or initialize the durable single-row cursor.
    const cursorRows = yield* sql<RetentionCursorRow>`
      SELECT
        ephemeral_event_sequence AS "ephemeralEventSequence",
        ephemeral_projection_rowid AS "ephemeralProjectionRowid",
        tool_update_event_sequence AS "toolUpdateEventSequence",
        tool_update_projection_rowid AS "toolUpdateProjectionRowid",
        message_coalesce_sequence AS "messageCoalesceSequence",
        completed_at AS "completedAt"
      FROM event_store_retention_compaction_state
      WHERE id = 1
    `;
    let cursor: RetentionCursorRow = cursorRows[0] ?? {
      ephemeralEventSequence: 0,
      ephemeralProjectionRowid: 0,
      toolUpdateEventSequence: 0,
      toolUpdateProjectionRowid: 0,
      messageCoalesceSequence: 0,
      completedAt: null,
    };
    if (cursorRows.length === 0) {
      yield* sql`
        INSERT OR IGNORE INTO event_store_retention_compaction_state (
          id,
          ephemeral_event_sequence,
          ephemeral_projection_rowid,
          tool_update_event_sequence,
          tool_update_projection_rowid,
          message_coalesce_sequence,
          completed_at
        )
        VALUES (1, 0, 0, 0, 0, 0, NULL)
      `;
    }

    const persistCursor = (patch: Partial<RetentionCursorRow>) => {
      cursor = { ...cursor, ...patch };
      return sql`
        UPDATE event_store_retention_compaction_state
        SET
          ephemeral_event_sequence = ${cursor.ephemeralEventSequence},
          ephemeral_projection_rowid = ${cursor.ephemeralProjectionRowid},
          tool_update_event_sequence = ${cursor.toolUpdateEventSequence},
          tool_update_projection_rowid = ${cursor.toolUpdateProjectionRowid},
          message_coalesce_sequence = ${cursor.messageCoalesceSequence},
          completed_at = ${cursor.completedAt}
        WHERE id = 1
      `;
    };

    let backfillCompleted = cursor.completedAt !== null;

    if (!backfillCompleted) {
      let allPhasesDrained = true;

      // 1. Prune historical superseded ephemeral telemetry in orchestration_events
      //    using idx_orch_events_ephemeral_telemetry and advancing the sequence cursor.
      let ephemeralEventsDrained = false;
      for (let batch = 0; batch < maxBatches; batch += 1) {
        const candidates = yield* sql<{
          readonly sequence: number;
          readonly streamId: string;
          readonly kind: string;
        }>`
          SELECT
            e.sequence AS "sequence",
            e.stream_id AS "streamId",
            json_extract(e.payload_json, '$.activity.kind') AS "kind"
          FROM orchestration_events e
          WHERE e.aggregate_kind = 'thread'
            AND e.event_type = 'thread.activity-appended'
            AND json_valid(e.payload_json)
            AND json_extract(e.payload_json, '$.activity.kind') IN (
              'context-window.updated',
              'provider.usage.updated'
            )
            AND e.sequence > ${cursor.ephemeralEventSequence}
          ORDER BY e.sequence ASC
          LIMIT ${batchLimit}
        `;
        if (candidates.length === 0) {
          ephemeralEventsDrained = true;
          break;
        }
        const nextSequence = candidates.at(-1)!.sequence;
        const deleted = yield* sql<{ readonly sequence: number }>`
          DELETE FROM orchestration_events
          WHERE sequence IN (
            SELECT e.sequence
            FROM orchestration_events e
            WHERE e.aggregate_kind = 'thread'
              AND e.event_type = 'thread.activity-appended'
              AND json_valid(e.payload_json)
              AND json_extract(e.payload_json, '$.activity.kind') IN (
                'context-window.updated',
                'provider.usage.updated'
              )
              AND e.sequence > ${cursor.ephemeralEventSequence}
              AND e.sequence <= ${nextSequence}
              AND EXISTS (
                SELECT 1
                FROM orchestration_events newer
                WHERE newer.aggregate_kind = 'thread'
                  AND newer.stream_id = e.stream_id
                  AND newer.event_type = 'thread.activity-appended'
                  AND json_valid(newer.payload_json)
                  AND json_extract(newer.payload_json, '$.activity.kind') IN (
                    'context-window.updated',
                    'provider.usage.updated'
                  )
                  AND json_extract(newer.payload_json, '$.activity.kind') =
                      json_extract(e.payload_json, '$.activity.kind')
                  AND newer.sequence > e.sequence
              )
          )
          RETURNING sequence
        `;
        prunedEphemeralEventRows += deleted.length;
        yield* persistCursor({ ephemeralEventSequence: nextSequence });
        if (candidates.length < batchLimit) {
          ephemeralEventsDrained = true;
          break;
        }
        if (batchPauseMs > 0) yield* Effect.sleep(Duration.millis(batchPauseMs));
      }
      if (!ephemeralEventsDrained) allPhasesDrained = false;

      // 2. Prune historical superseded ephemeral telemetry in projection_thread_activities
      //    leveraging idx_projection_thread_activities_thread_kind_created_id.
      let ephemeralProjectionDrained = false;
      for (let batch = 0; batch < maxBatches; batch += 1) {
        const candidates = yield* sql<{ readonly rowid: number }>`
          SELECT a.rowid AS "rowid"
          FROM projection_thread_activities a
          WHERE a.kind IN ('context-window.updated', 'provider.usage.updated')
            AND a.rowid > ${cursor.ephemeralProjectionRowid}
          ORDER BY a.rowid ASC
          LIMIT ${batchLimit}
        `;
        if (candidates.length === 0) {
          ephemeralProjectionDrained = true;
          break;
        }
        const nextRowid = candidates.at(-1)!.rowid;
        const deleted = yield* sql<{ readonly activityId: string }>`
          DELETE FROM projection_thread_activities
          WHERE rowid IN (
            SELECT a.rowid
            FROM projection_thread_activities a
            WHERE a.kind IN ('context-window.updated', 'provider.usage.updated')
              AND a.rowid > ${cursor.ephemeralProjectionRowid}
              AND a.rowid <= ${nextRowid}
              AND EXISTS (
                SELECT 1
                FROM projection_thread_activities newer
                WHERE newer.thread_id = a.thread_id
                  AND newer.kind = a.kind
                  AND (
                    newer.created_at > a.created_at
                    OR (newer.created_at = a.created_at AND newer.activity_id > a.activity_id)
                  )
              )
          )
          RETURNING activity_id AS "activityId"
        `;
        prunedEphemeralProjectionRows += deleted.length;
        yield* persistCursor({ ephemeralProjectionRowid: nextRowid });
        if (candidates.length < batchLimit) {
          ephemeralProjectionDrained = true;
          break;
        }
        if (batchPauseMs > 0) yield* Effect.sleep(Duration.millis(batchPauseMs));
      }
      if (!ephemeralProjectionDrained) allPhasesDrained = false;

      // 3. Prune historical superseded tool.updated rows in projection_thread_activities
      //    once a matching tool.completed exists, pairing Migration 106's
      //    idx_projection_thread_activities_tool_call with Migration 152's
      //    idx_projection_thread_activities_tool_completed_call.
      let toolUpdateProjectionDrained = false;
      for (let batch = 0; batch < maxBatches; batch += 1) {
        const candidates = yield* sql<{ readonly rowid: number }>`
          SELECT a.rowid AS "rowid"
          FROM projection_thread_activities a
          WHERE a.kind = 'tool.updated'
            AND json_valid(a.payload_json)
            AND json_extract(a.payload_json, '$.data.toolCallId') IS NOT NULL
            AND a.rowid > ${cursor.toolUpdateProjectionRowid}
          ORDER BY a.rowid ASC
          LIMIT ${batchLimit}
        `;
        if (candidates.length === 0) {
          toolUpdateProjectionDrained = true;
          break;
        }
        const nextRowid = candidates.at(-1)!.rowid;
        const deleted = yield* sql<{ readonly activityId: string }>`
          DELETE FROM projection_thread_activities
          WHERE rowid IN (
            SELECT a.rowid
            FROM projection_thread_activities a
            WHERE a.kind = 'tool.updated'
              AND json_valid(a.payload_json)
              AND json_extract(a.payload_json, '$.data.toolCallId') IS NOT NULL
              AND a.rowid > ${cursor.toolUpdateProjectionRowid}
              AND a.rowid <= ${nextRowid}
              AND EXISTS (
                SELECT 1
                FROM projection_thread_activities done
                WHERE done.thread_id = a.thread_id
                  AND done.kind = 'tool.completed'
                  AND json_valid(done.payload_json)
                  AND json_extract(done.payload_json, '$.data.toolCallId') IS NOT NULL
                  AND json_extract(done.payload_json, '$.data.toolCallId') =
                      json_extract(a.payload_json, '$.data.toolCallId')
              )
          )
          RETURNING activity_id AS "activityId"
        `;
        prunedToolUpdateProjectionRows += deleted.length;
        yield* persistCursor({ toolUpdateProjectionRowid: nextRowid });
        if (candidates.length < batchLimit) {
          toolUpdateProjectionDrained = true;
          break;
        }
        if (batchPauseMs > 0) yield* Effect.sleep(Duration.millis(batchPauseMs));
      }
      if (!toolUpdateProjectionDrained) allPhasesDrained = false;

      // 4. Prune historical superseded tool.updated rows in orchestration_events
      //    using idx_orch_events_tool_updated + idx_orch_events_tool_completed.
      let toolUpdateEventsDrained = false;
      for (let batch = 0; batch < maxBatches; batch += 1) {
        const candidates = yield* sql<{ readonly sequence: number }>`
          SELECT e.sequence AS "sequence"
          FROM orchestration_events e
          WHERE e.aggregate_kind = 'thread'
            AND e.event_type = 'thread.activity-appended'
            AND json_valid(e.payload_json)
            AND json_extract(e.payload_json, '$.activity.kind') = 'tool.updated'
            AND json_extract(e.payload_json, '$.activity.payload.data.toolCallId') IS NOT NULL
            AND e.sequence > ${cursor.toolUpdateEventSequence}
          ORDER BY e.sequence ASC
          LIMIT ${batchLimit}
        `;
        if (candidates.length === 0) {
          toolUpdateEventsDrained = true;
          break;
        }
        const nextSequence = candidates.at(-1)!.sequence;
        const deleted = yield* sql<{ readonly sequence: number }>`
          DELETE FROM orchestration_events
          WHERE sequence IN (
            SELECT e.sequence
            FROM orchestration_events e
            WHERE e.aggregate_kind = 'thread'
              AND e.event_type = 'thread.activity-appended'
              AND json_valid(e.payload_json)
              AND json_extract(e.payload_json, '$.activity.kind') = 'tool.updated'
              AND json_extract(e.payload_json, '$.activity.payload.data.toolCallId') IS NOT NULL
              AND e.sequence > ${cursor.toolUpdateEventSequence}
              AND e.sequence <= ${nextSequence}
              AND EXISTS (
                SELECT 1
                FROM orchestration_events done
                WHERE done.aggregate_kind = 'thread'
                  AND done.stream_id = e.stream_id
                  AND done.event_type = 'thread.activity-appended'
                  AND json_valid(done.payload_json)
                  AND json_extract(done.payload_json, '$.activity.kind') = 'tool.completed'
                  AND json_extract(done.payload_json, '$.activity.payload.data.toolCallId') IS NOT NULL
                  AND json_extract(done.payload_json, '$.activity.payload.data.toolCallId') =
                      json_extract(e.payload_json, '$.activity.payload.data.toolCallId')
                  AND done.sequence > e.sequence
              )
          )
          RETURNING sequence
        `;
        prunedToolUpdateEventRows += deleted.length;
        yield* persistCursor({ toolUpdateEventSequence: nextSequence });
        if (candidates.length < batchLimit) {
          toolUpdateEventsDrained = true;
          break;
        }
        if (batchPauseMs > 0) yield* Effect.sleep(Duration.millis(batchPauseMs));
      }
      if (!toolUpdateEventsDrained) allPhasesDrained = false;

      // 5. Coalesce historical streaming thread.message-sent rows into their
      //    finalized row using idx_orch_events_message_sent_id and cursor advancement.
      const messageBatchLimit = Math.min(batchLimit, 100);
      let messagesDrained = false;
      for (let batch = 0; batch < maxBatches; batch += 1) {
        const finalizedRows = yield* sql<{
          readonly sequence: number;
          readonly streamId: string;
          readonly messageId: string;
        }>`
          SELECT
            e.sequence AS "sequence",
            e.stream_id AS "streamId",
            json_extract(e.payload_json, '$.messageId') AS "messageId"
          FROM orchestration_events e
          WHERE e.aggregate_kind = 'thread'
            AND e.event_type = 'thread.message-sent'
            AND json_valid(e.payload_json)
            AND json_extract(e.payload_json, '$.messageId') IS NOT NULL
            AND json_extract(e.payload_json, '$.streaming') = 0
            AND e.sequence > ${cursor.messageCoalesceSequence}
          ORDER BY e.sequence ASC
          LIMIT ${messageBatchLimit}
        `;
        if (finalizedRows.length === 0) {
          messagesDrained = true;
          break;
        }
        const nextSequence = finalizedRows.at(-1)!.sequence;

        for (const group of finalizedRows) {
          const deletedForGroup = yield* sql.withTransaction(
            Effect.gen(function* () {
              const rows = yield* sql<{
                readonly sequence: number;
                readonly payloadJson: string;
              }>`
                SELECT sequence, payload_json AS "payloadJson"
                FROM orchestration_events
                WHERE aggregate_kind = 'thread'
                  AND stream_id = ${group.streamId}
                  AND event_type = 'thread.message-sent'
                  AND json_valid(payload_json)
                  AND json_extract(payload_json, '$.messageId') IS NOT NULL
                  AND json_extract(payload_json, '$.messageId') = ${group.messageId}
                  AND sequence <= ${group.sequence}
                ORDER BY sequence ASC
              `;
              if (rows.length < 2) return 0;
              const parsed: Array<MessageSentRowPayload> = [];
              for (const row of rows) {
                const decoded = decodeUnknownJsonOption(row.payloadJson);
                if (Option.isNone(decoded) || !isMessageSentRowPayload(decoded.value)) {
                  return 0;
                }
                parsed.push(decoded.value);
              }
              const finalPayload = parsed.at(-1)!;
              if (finalPayload.streaming) return 0;
              const priorPayloads = parsed.slice(0, -1);
              if (!priorPayloads.some((chunk) => chunk.streaming)) return 0;

              const coalesced = coalesceMessageSentPayloads(priorPayloads, finalPayload);
              const coalescedJson = encodeUnknownJsonSync(coalesced);
              yield* sql`
                UPDATE orchestration_events
                SET payload_json = ${coalescedJson}
                WHERE sequence = ${group.sequence}
              `;
              const deleted = yield* sql<{ readonly sequence: number }>`
                DELETE FROM orchestration_events
                WHERE aggregate_kind = 'thread'
                  AND stream_id = ${group.streamId}
                  AND event_type = 'thread.message-sent'
                  AND json_valid(payload_json)
                  AND json_extract(payload_json, '$.messageId') IS NOT NULL
                  AND json_extract(payload_json, '$.messageId') = ${group.messageId}
                  AND sequence < ${group.sequence}
                RETURNING sequence
              `;
              return deleted.length;
            }),
          );
          if (deletedForGroup > 0) {
            coalescedMessages += 1;
            prunedStreamingMessageRows += deletedForGroup;
          }
        }

        yield* persistCursor({ messageCoalesceSequence: nextSequence });
        if (finalizedRows.length < messageBatchLimit) {
          messagesDrained = true;
          break;
        }
        if (batchPauseMs > 0) yield* Effect.sleep(Duration.millis(batchPauseMs));
      }
      if (!messagesDrained) allPhasesDrained = false;

      if (allPhasesDrained) {
        const completedAt = DateTime.formatIso(yield* DateTime.now);
        yield* persistCursor({ completedAt });
        backfillCompleted = true;
      }
    }

    // 6. Periodically prune completed command receipts older than retentionMs
    //    via idx_orch_command_receipts_status_accepted_at.
    const cutoffIso = DateTime.formatIso(
      DateTime.subtractDuration(yield* DateTime.now, Duration.millis(retentionMs)),
    );
    for (let batch = 0; batch < maxBatches; batch += 1) {
      const deletedCount = yield* receipts
        .pruneCompletedBefore({
          olderThanIso: cutoffIso,
          limit: batchLimit,
        })
        .pipe(Effect.orElseSucceed(() => 0));
      prunedReceipts += deletedCount;
      if (deletedCount < batchLimit) break;
      if (batchPauseMs > 0) yield* Effect.sleep(Duration.millis(batchPauseMs));
    }

    const total =
      prunedEphemeralEventRows +
      prunedEphemeralProjectionRows +
      prunedToolUpdateEventRows +
      prunedToolUpdateProjectionRows +
      prunedStreamingMessageRows +
      prunedReceipts;
    if (total > 0) {
      yield* Effect.logInfo("event store retention compaction pass reclaimed rows", {
        prunedEphemeralEventRows,
        prunedEphemeralProjectionRows,
        prunedToolUpdateEventRows,
        prunedToolUpdateProjectionRows,
        coalescedMessages,
        prunedStreamingMessageRows,
        prunedReceipts,
        backfillCompleted,
      });
    }

    return {
      prunedEphemeralEventRows,
      prunedEphemeralProjectionRows,
      prunedToolUpdateEventRows,
      prunedToolUpdateProjectionRows,
      coalescedMessages,
      prunedStreamingMessageRows,
      prunedReceipts,
      backfillCompleted,
    } satisfies EventStoreRetentionPassStats;
  }).pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logWarning("event store retention compaction pass failed", {
            cause: Cause.pretty(cause),
          }).pipe(Effect.as(EMPTY_STATS)),
    ),
  );

export const makeEventStoreRetentionCompactionLayer = (
  options?: EventStoreRetentionCompactionOptions,
) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const startDelayMs = options?.startDelayMs ?? DEFAULT_START_DELAY_MS;
      const intervalMs = options?.intervalMs ?? DEFAULT_INTERVAL_MS;
      const loop = Effect.gen(function* () {
        yield* Effect.sleep(Duration.millis(startDelayMs));
        while (true) {
          yield* runEventStoreRetentionPass(options);
          yield* Effect.sleep(Duration.millis(intervalMs));
        }
      });
      yield* loop.pipe(Effect.forkScoped);
    }),
  );

export const EventStoreRetentionCompactionLive = makeEventStoreRetentionCompactionLayer();
