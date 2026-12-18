import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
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
 * 2. Prunes superseded `tool.updated` rows in `orchestration_events` once a
 *    later `tool.completed` exists for the same `(stream_id, toolCallId)`.
 * 3. Atomically coalesces historical streaming `thread.message-sent` chunks into
 *    their finalized (`streaming: false`) row using the exact replay fold rule.
 * 4. Prunes completed (`accepted`/`rejected`) `orchestration_command_receipts`
 *    older than the retention horizon (default 7 days).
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
  readonly coalescedMessages: number;
  readonly prunedStreamingMessageRows: number;
  readonly prunedReceipts: number;
}

const DEFAULT_START_DELAY_MS = 60_000;
const DEFAULT_INTERVAL_MS = 6 * 60 * 60 * 1_000;
const DEFAULT_BATCH_LIMIT = 200;
const DEFAULT_BATCH_PAUSE_MS = 150;
const DEFAULT_MAX_BATCHES_PER_PASS = 25;
export const DEFAULT_COMMAND_RECEIPT_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;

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
    let coalescedMessages = 0;
    let prunedStreamingMessageRows = 0;
    let prunedReceipts = 0;

    // 1. Prune superseded ephemeral telemetry in orchestration_events.
    for (let batch = 0; batch < maxBatches; batch += 1) {
      const deleted = yield* sql<{ readonly sequence: number }>`
        DELETE FROM orchestration_events
        WHERE sequence IN (
          SELECT e.sequence
          FROM orchestration_events e
          WHERE e.aggregate_kind = 'thread'
            AND e.event_type = 'thread.activity-appended'
            AND json_extract(e.payload_json, '$.activity.kind') IN (
              'context-window.updated',
              'provider.usage.updated'
            )
            AND EXISTS (
              SELECT 1
              FROM orchestration_events newer
              WHERE newer.aggregate_kind = 'thread'
                AND newer.stream_id = e.stream_id
                AND newer.event_type = 'thread.activity-appended'
                AND newer.sequence > e.sequence
                AND json_extract(newer.payload_json, '$.activity.kind') =
                    json_extract(e.payload_json, '$.activity.kind')
            )
          LIMIT ${batchLimit}
        )
        RETURNING sequence
      `;
      prunedEphemeralEventRows += deleted.length;
      if (deleted.length < batchLimit) break;
      if (batchPauseMs > 0) yield* Effect.sleep(Duration.millis(batchPauseMs));
    }

    // 2. Prune superseded ephemeral telemetry in projection_thread_activities.
    for (let batch = 0; batch < maxBatches; batch += 1) {
      const deleted = yield* sql<{ readonly activityId: string }>`
        DELETE FROM projection_thread_activities
        WHERE rowid IN (
          SELECT a.rowid
          FROM projection_thread_activities a
          WHERE a.kind IN ('context-window.updated', 'provider.usage.updated')
            AND EXISTS (
              SELECT 1
              FROM projection_thread_activities newer
              WHERE newer.thread_id = a.thread_id
                AND newer.kind = a.kind
                AND newer.rowid > a.rowid
            )
          LIMIT ${batchLimit}
        )
        RETURNING activity_id AS "activityId"
      `;
      prunedEphemeralProjectionRows += deleted.length;
      if (deleted.length < batchLimit) break;
      if (batchPauseMs > 0) yield* Effect.sleep(Duration.millis(batchPauseMs));
    }

    // 3. Prune superseded tool.updated rows in orchestration_events once tool.completed landed.
    for (let batch = 0; batch < maxBatches; batch += 1) {
      const deleted = yield* sql<{ readonly sequence: number }>`
        DELETE FROM orchestration_events
        WHERE sequence IN (
          SELECT e.sequence
          FROM orchestration_events e
          WHERE e.aggregate_kind = 'thread'
            AND e.event_type = 'thread.activity-appended'
            AND json_extract(e.payload_json, '$.activity.kind') = 'tool.updated'
            AND json_extract(e.payload_json, '$.activity.payload.data.toolCallId') IS NOT NULL
            AND EXISTS (
              SELECT 1
              FROM orchestration_events done
              WHERE done.aggregate_kind = 'thread'
                AND done.stream_id = e.stream_id
                AND done.event_type = 'thread.activity-appended'
                AND done.sequence > e.sequence
                AND json_extract(done.payload_json, '$.activity.kind') = 'tool.completed'
                AND json_extract(done.payload_json, '$.activity.payload.data.toolCallId') =
                    json_extract(e.payload_json, '$.activity.payload.data.toolCallId')
            )
          LIMIT ${batchLimit}
        )
        RETURNING sequence
      `;
      prunedToolUpdateEventRows += deleted.length;
      if (deleted.length < batchLimit) break;
      if (batchPauseMs > 0) yield* Effect.sleep(Duration.millis(batchPauseMs));
    }

    // 4. Coalesce historical streaming thread.message-sent rows into their finalized row.
    const messageGroupLimit = Math.min(batchLimit, 50);
    for (let batch = 0; batch < maxBatches; batch += 1) {
      const groups = yield* sql<{
        readonly streamId: string;
        readonly messageId: string;
        readonly finalSequence: number;
      }>`
        SELECT
          final_row.stream_id AS "streamId",
          json_extract(final_row.payload_json, '$.messageId') AS "messageId",
          MAX(final_row.sequence) AS "finalSequence"
        FROM orchestration_events final_row
        WHERE final_row.aggregate_kind = 'thread'
          AND final_row.event_type = 'thread.message-sent'
          AND json_extract(final_row.payload_json, '$.streaming') = 0
          AND json_extract(final_row.payload_json, '$.messageId') IS NOT NULL
          AND EXISTS (
            SELECT 1
            FROM orchestration_events prior
            WHERE prior.aggregate_kind = 'thread'
              AND prior.stream_id = final_row.stream_id
              AND prior.event_type = 'thread.message-sent'
              AND prior.sequence < final_row.sequence
              AND json_extract(prior.payload_json, '$.messageId') =
                  json_extract(final_row.payload_json, '$.messageId')
              AND json_extract(prior.payload_json, '$.streaming') = 1
          )
        GROUP BY final_row.stream_id, json_extract(final_row.payload_json, '$.messageId')
        LIMIT ${messageGroupLimit}
      `;
      if (groups.length === 0) break;

      for (const group of groups) {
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
                AND sequence <= ${group.finalSequence}
                AND json_extract(payload_json, '$.messageId') = ${group.messageId}
              ORDER BY sequence ASC
            `;
            if (rows.length < 2) return 0;
            const parsed: Array<MessageSentRowPayload> = [];
            for (const row of rows) {
              let value: unknown;
              try {
                value = JSON.parse(row.payloadJson);
              } catch {
                return 0;
              }
              if (!isMessageSentRowPayload(value)) return 0;
              parsed.push(value);
            }
            const finalPayload = parsed.at(-1)!;
            if (finalPayload.streaming) return 0;
            const priorPayloads = parsed.slice(0, -1);
            if (!priorPayloads.some((chunk) => chunk.streaming)) return 0;

            const coalesced = coalesceMessageSentPayloads(priorPayloads, finalPayload);
            yield* sql`
              UPDATE orchestration_events
              SET payload_json = ${JSON.stringify(coalesced)}
              WHERE sequence = ${group.finalSequence}
            `;
            const deleted = yield* sql<{ readonly sequence: number }>`
              DELETE FROM orchestration_events
              WHERE aggregate_kind = 'thread'
                AND stream_id = ${group.streamId}
                AND event_type = 'thread.message-sent'
                AND sequence < ${group.finalSequence}
                AND json_extract(payload_json, '$.messageId') = ${group.messageId}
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

      if (groups.length < messageGroupLimit) break;
      if (batchPauseMs > 0) yield* Effect.sleep(Duration.millis(batchPauseMs));
    }

    // 5. Prune completed command receipts older than retentionMs.
    const nowMs = yield* Clock.currentTimeMillis;
    const cutoffIso = new Date(Math.max(0, nowMs - retentionMs)).toISOString();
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
      prunedStreamingMessageRows +
      prunedReceipts;
    if (total > 0) {
      yield* Effect.logInfo("event store retention compaction pass reclaimed rows", {
        prunedEphemeralEventRows,
        prunedEphemeralProjectionRows,
        prunedToolUpdateEventRows,
        coalescedMessages,
        prunedStreamingMessageRows,
        prunedReceipts,
      });
    }

    return {
      prunedEphemeralEventRows,
      prunedEphemeralProjectionRows,
      prunedToolUpdateEventRows,
      coalescedMessages,
      prunedStreamingMessageRows,
      prunedReceipts,
    } satisfies EventStoreRetentionPassStats;
  }).pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logWarning("event store retention compaction pass failed", {
            cause: Cause.pretty(cause),
          }).pipe(
            Effect.as({
              prunedEphemeralEventRows: 0,
              prunedEphemeralProjectionRows: 0,
              prunedToolUpdateEventRows: 0,
              coalescedMessages: 0,
              prunedStreamingMessageRows: 0,
              prunedReceipts: 0,
            } satisfies EventStoreRetentionPassStats),
          ),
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
