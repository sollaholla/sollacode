import { assert, it } from "@effect/vitest";
import { CommandId, EventId, MessageId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { shouldAutoScheduleLegacyCompaction } from "../../persistence/DatabaseCompaction.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../../persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../../persistence/Layers/OrchestrationEventStore.ts";
import { ProjectionThreadActivityRepositoryLive } from "../../persistence/Layers/ProjectionThreadActivities.ts";
import { runMigrations } from "../../persistence/Migrations.ts";
import * as NodeSqliteClient from "../../persistence/NodeSqliteClient.ts";
import { OrchestrationCommandReceiptRepository } from "../../persistence/Services/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStore } from "../../persistence/Services/OrchestrationEventStore.ts";
import { ProjectionThreadActivityRepository } from "../../persistence/Services/ProjectionThreadActivities.ts";
import { createEmptyReadModel, projectEvent } from "../projector.ts";
import { runEventStoreRetentionPass } from "./EventStoreRetentionCompaction.ts";

const SqlLive = NodeSqliteClient.layerMemory();
const RepoLayer = Layer.mergeAll(
  SqlLive,
  OrchestrationEventStoreLive.pipe(Layer.provide(SqlLive)),
  OrchestrationCommandReceiptRepositoryLive.pipe(Layer.provide(SqlLive)),
  ProjectionThreadActivityRepositoryLive.pipe(Layer.provide(SqlLive)),
);

const layer = it.layer(RepoLayer);
const encodeJson = Schema.encodeSync(Schema.UnknownFromJsonString);
const decodeJson = Schema.decodeUnknownSync(Schema.UnknownFromJsonString);

layer("EventStoreRetentionCompaction & bounded storage", (it) => {
  it.effect(
    "prunes superseded ephemeral telemetry and tool.updated on append and coalesces streaming messages with identical replay",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const eventStore = yield* OrchestrationEventStore;
        const activityRepo = yield* ProjectionThreadActivityRepository;
        yield* runMigrations({});

        const threadId = ThreadId.make("thread-bounded-1");
        const messageId = MessageId.make("msg-stream-1");

        // Create thread first so projector replay builds a full model.
        const createdEvent = yield* eventStore.append({
          type: "thread.created",
          eventId: EventId.make("ev-create"),
          aggregateKind: "thread",
          aggregateId: threadId,
          occurredAt: "2026-12-01T00:00:00.000Z",
          commandId: CommandId.make("cmd-create"),
          causationEventId: null,
          correlationId: CommandId.make("cmd-create"),
          metadata: {},
          payload: {
            threadId,
            projectId: "proj-1" as never,
            title: "Bounded thread",
            modelSelection: { instanceId: "codex" as never, model: "gpt-5" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdAt: "2026-12-01T00:00:00.000Z",
            updatedAt: "2026-12-01T00:00:00.000Z",
          },
        });

        // Append 3 context-window.updated telemetry events; only the latest should remain.
        for (let i = 1; i <= 3; i += 1) {
          yield* eventStore.append({
            type: "thread.activity-appended",
            eventId: EventId.make(`ev-ctx-${i}`),
            aggregateKind: "thread",
            aggregateId: threadId,
            occurredAt: `2026-12-01T00:00:0${i}.000Z`,
            commandId: CommandId.make(`cmd-ctx-${i}`),
            causationEventId: null,
            correlationId: null,
            metadata: {},
            payload: {
              threadId,
              activity: {
                id: EventId.make(`act-ctx-${i}`),
                tone: "info",
                kind: "context-window.updated",
                summary: `ctx ${i}`,
                payload: { usedTokens: i * 100 },
                turnId: null,
                createdAt: `2026-12-01T00:00:0${i}.000Z`,
              },
            },
          });
        }

        const ctxRows = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count
          FROM orchestration_events
          WHERE stream_id = ${threadId}
            AND event_type = 'thread.activity-appended'
            AND json_extract(payload_json, '$.activity.kind') = 'context-window.updated'
        `;
        assert.equal(ctxRows[0]?.count, 1);

        // Append tool.updated frames followed by tool.completed for call-99; tool.updated should prune.
        for (let i = 1; i <= 3; i += 1) {
          yield* eventStore.append({
            type: "thread.activity-appended",
            eventId: EventId.make(`ev-tool-u-${i}`),
            aggregateKind: "thread",
            aggregateId: threadId,
            occurredAt: `2026-12-01T00:00:1${i}.000Z`,
            commandId: CommandId.make(`cmd-tool-u-${i}`),
            causationEventId: null,
            correlationId: null,
            metadata: {},
            payload: {
              threadId,
              activity: {
                id: EventId.make(`act-tool-u-${i}`),
                tone: "tool",
                kind: "tool.updated",
                summary: `progress ${i}`,
                payload: { data: { toolCallId: "call-99", chunk: i } },
                turnId: null,
                createdAt: `2026-12-01T00:00:1${i}.000Z`,
              },
            },
          });
        }
        yield* eventStore.append({
          type: "thread.activity-appended",
          eventId: EventId.make("ev-tool-done"),
          aggregateKind: "thread",
          aggregateId: threadId,
          occurredAt: "2026-12-01T00:00:19.000Z",
          commandId: CommandId.make("cmd-tool-done"),
          causationEventId: null,
          correlationId: null,
          metadata: {},
          payload: {
            threadId,
            activity: {
              id: EventId.make("act-tool-done"),
              tone: "tool",
              kind: "tool.completed",
              summary: "done",
              payload: { data: { toolCallId: "call-99", ok: true } },
              turnId: null,
              createdAt: "2026-12-01T00:00:19.000Z",
            },
          },
        });
        const remainingToolUpdates = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count
          FROM orchestration_events
          WHERE stream_id = ${threadId}
            AND json_extract(payload_json, '$.activity.kind') = 'tool.updated'
        `;
        assert.equal(remainingToolUpdates[0]?.count, 0);

        // Stream 3 chunks then finalize with empty text ("") just like live providers do.
        const rawEvents = [
          createdEvent,
          yield* eventStore.append({
            type: "thread.message-sent",
            eventId: EventId.make("ev-msg-1"),
            aggregateKind: "thread",
            aggregateId: threadId,
            occurredAt: "2026-12-01T00:01:00.000Z",
            commandId: CommandId.make("cmd-msg-1"),
            causationEventId: null,
            correlationId: null,
            metadata: {},
            payload: {
              threadId,
              messageId,
              role: "assistant",
              text: "Hello, ",
              turnId: null,
              streaming: true,
              createdAt: "2026-12-01T00:01:00.000Z",
              updatedAt: "2026-12-01T00:01:00.000Z",
            },
          }),
          yield* eventStore.append({
            type: "thread.message-sent",
            eventId: EventId.make("ev-msg-2"),
            aggregateKind: "thread",
            aggregateId: threadId,
            occurredAt: "2026-12-01T00:01:01.000Z",
            commandId: CommandId.make("cmd-msg-2"),
            causationEventId: null,
            correlationId: null,
            metadata: {},
            payload: {
              threadId,
              messageId,
              role: "assistant",
              text: "bounded world!",
              turnId: null,
              streaming: true,
              createdAt: "2026-12-01T00:01:01.000Z",
              updatedAt: "2026-12-01T00:01:01.000Z",
            },
          }),
          yield* eventStore.append({
            type: "thread.message-sent",
            eventId: EventId.make("ev-msg-final"),
            aggregateKind: "thread",
            aggregateId: threadId,
            occurredAt: "2026-12-01T00:01:02.000Z",
            commandId: CommandId.make("cmd-msg-final"),
            causationEventId: null,
            correlationId: null,
            metadata: {},
            payload: {
              threadId,
              messageId,
              role: "assistant",
              text: "",
              turnId: null,
              streaming: false,
              createdAt: "2026-12-01T00:01:02.000Z",
              updatedAt: "2026-12-01T00:01:02.000Z",
            },
          }),
        ];

        // Only 1 finalized row should remain in SQLite for msg-stream-1.
        const msgRowCount = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count
          FROM orchestration_events
          WHERE stream_id = ${threadId}
            AND event_type = 'thread.message-sent'
            AND json_extract(payload_json, '$.messageId') = ${messageId}
        `;
        assert.equal(msgRowCount[0]?.count, 1);

        // Cold replay from persisted SQLite events must yield exact same message as live replay.
        let liveModel = createEmptyReadModel("2026-12-01T00:00:00.000Z");
        for (const ev of rawEvents) {
          liveModel = yield* projectEvent(liveModel, ev);
        }
        let replayedModel = createEmptyReadModel("2026-12-01T00:00:00.000Z");
        const storedEvents = yield* Stream.runCollect(eventStore.readFromSequence(0, 100));
        for (const ev of storedEvents) {
          replayedModel = yield* projectEvent(replayedModel, ev);
        }
        const liveMsg = liveModel.threads[0]?.messages[0];
        const replayedMsg = replayedModel.threads[0]?.messages[0];
        assert.equal(replayedMsg?.text, "Hello, bounded world!");
        assert.equal(replayedMsg?.text, liveMsg?.text);
        assert.equal(replayedMsg?.createdAt, "2026-12-01T00:01:00.000Z");
        assert.equal(replayedMsg?.streaming, false);

        // ProjectionThreadActivityRepository.deleteSupersededEphemeralTelemetry keeps only the kept activityId.
        for (let i = 1; i <= 3; i += 1) {
          yield* activityRepo.upsert({
            activityId: EventId.make(`proj-ctx-${i}`),
            threadId,
            turnId: null,
            tone: "info",
            kind: "context-window.updated",
            summary: `ctx ${i}`,
            payload: { usedTokens: i },
            sequence: i,
            createdAt: `2026-12-01T00:00:0${i}.000Z`,
          });
        }
        yield* activityRepo.deleteSupersededEphemeralTelemetry({
          threadId,
          kind: "context-window.updated",
          keepActivityId: EventId.make("proj-ctx-3"),
        });
        const remainingProj = yield* activityRepo.listByThreadId({ threadId });
        assert.deepEqual(
          remainingProj.map((entry) => entry.activityId),
          [EventId.make("proj-ctx-3")],
        );
      }),
  );

  it.effect(
    "backfills legacy streaming chunks, superseded telemetry/tool updates across both tables, and expired receipts with durable cursor and indexes",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const receipts = yield* OrchestrationCommandReceiptRepository;
        const activityRepo = yield* ProjectionThreadActivityRepository;
        yield* runMigrations({});

        const threadId = ThreadId.make("thread-legacy-1");
        const insertRawEvent = (streamVersion: number, eventType: string, payload: unknown) =>
          sql`
            INSERT INTO orchestration_events (
              event_id, aggregate_kind, stream_id, stream_version, event_type,
              occurred_at, actor_kind, payload_json, metadata_json
            )
            VALUES (
              ${`legacy-ev-${streamVersion}`}, 'thread', ${threadId}, ${streamVersion}, ${eventType},
              '2026-11-01T00:00:00.000Z', 'provider', ${encodeJson(payload)}, '{}'
            )
          `;

        // Seed legacy unpruned telemetry, tool.updated, and streaming message deltas directly via SQL.
        yield* insertRawEvent(1, "thread.activity-appended", {
          threadId,
          activity: {
            id: "a1",
            tone: "info",
            kind: "provider.usage.updated",
            summary: "u1",
            payload: {},
            turnId: null,
            createdAt: "2026-11-01T00:00:01.000Z",
          },
        });
        yield* insertRawEvent(2, "thread.activity-appended", {
          threadId,
          activity: {
            id: "a2",
            tone: "info",
            kind: "provider.usage.updated",
            summary: "u2",
            payload: {},
            turnId: null,
            createdAt: "2026-11-01T00:00:02.000Z",
          },
        });
        yield* insertRawEvent(3, "thread.activity-appended", {
          threadId,
          activity: {
            id: "tu1",
            tone: "tool",
            kind: "tool.updated",
            summary: "step 1",
            payload: { data: { toolCallId: "tc-legacy" } },
            turnId: null,
            createdAt: "2026-11-01T00:00:03.000Z",
          },
        });
        yield* insertRawEvent(4, "thread.activity-appended", {
          threadId,
          activity: {
            id: "tc1",
            tone: "tool",
            kind: "tool.completed",
            summary: "done",
            payload: { data: { toolCallId: "tc-legacy" } },
            turnId: null,
            createdAt: "2026-11-01T00:00:04.000Z",
          },
        });
        yield* insertRawEvent(5, "thread.message-sent", {
          threadId,
          messageId: "m-legacy",
          role: "assistant",
          text: "Part A ",
          turnId: null,
          streaming: true,
          createdAt: "2026-11-01T00:00:05.000Z",
          updatedAt: "2026-11-01T00:00:05.000Z",
        });
        yield* insertRawEvent(6, "thread.message-sent", {
          threadId,
          messageId: "m-legacy",
          role: "assistant",
          text: "Part B",
          turnId: null,
          streaming: true,
          createdAt: "2026-11-01T00:00:06.000Z",
          updatedAt: "2026-11-01T00:00:06.000Z",
        });
        yield* insertRawEvent(7, "thread.message-sent", {
          threadId,
          messageId: "m-legacy",
          role: "assistant",
          text: "",
          turnId: null,
          streaming: false,
          createdAt: "2026-11-01T00:00:07.000Z",
          updatedAt: "2026-11-01T00:00:07.000Z",
        });

        // Seed legacy projection_thread_activities rows (ephemeral telemetry + superseded tool.updated + active tool.updated).
        yield* activityRepo.upsert({
          activityId: EventId.make("p-usage-1"),
          threadId,
          turnId: null,
          tone: "info",
          kind: "provider.usage.updated",
          summary: "u1",
          payload: {},
          sequence: 1,
          createdAt: "2026-11-01T00:00:01.000Z",
        });
        yield* activityRepo.upsert({
          activityId: EventId.make("p-usage-2"),
          threadId,
          turnId: null,
          tone: "info",
          kind: "provider.usage.updated",
          summary: "u2",
          payload: {},
          sequence: 2,
          createdAt: "2026-11-01T00:00:02.000Z",
        });
        yield* activityRepo.upsert({
          activityId: EventId.make("p-tu-1"),
          threadId,
          turnId: null,
          tone: "tool",
          kind: "tool.updated",
          summary: "progress 1",
          payload: { data: { toolCallId: "tc-legacy" } },
          sequence: 3,
          createdAt: "2026-11-01T00:00:03.000Z",
        });
        yield* activityRepo.upsert({
          activityId: EventId.make("p-tc-1"),
          threadId,
          turnId: null,
          tone: "tool",
          kind: "tool.completed",
          summary: "done",
          payload: { data: { toolCallId: "tc-legacy" } },
          sequence: 4,
          createdAt: "2026-11-01T00:00:04.000Z",
        });
        yield* activityRepo.upsert({
          activityId: EventId.make("p-tu-live"),
          threadId,
          turnId: null,
          tone: "tool",
          kind: "tool.updated",
          summary: "in-flight tool without completion",
          payload: { data: { toolCallId: "tc-still-running" } },
          sequence: 5,
          createdAt: "2026-11-01T00:00:05.000Z",
        });

        yield* receipts.upsert({
          commandId: CommandId.make("cmd-old"),
          aggregateKind: "thread",
          aggregateId: threadId,
          acceptedAt: "2020-01-01T00:00:00.000Z",
          resultSequence: 1,
          status: "accepted",
          error: null,
        });
        yield* receipts.upsert({
          commandId: CommandId.make("cmd-recent"),
          aggregateKind: "thread",
          aggregateId: threadId,
          acceptedAt: "2099-01-01T00:00:00.000Z",
          resultSequence: 2,
          status: "accepted",
          error: null,
        });

        yield* TestClock.setTime(Date.parse("2026-12-18T00:00:00.000Z"));
        const stats = yield* runEventStoreRetentionPass({
          batchLimit: 50,
          batchPauseMs: 0,
        });

        assert.equal(stats.prunedEphemeralEventRows, 1);
        assert.equal(stats.prunedEphemeralProjectionRows, 1);
        assert.equal(stats.prunedToolUpdateEventRows, 1);
        assert.equal(stats.prunedToolUpdateProjectionRows, 1);
        assert.equal(stats.coalescedMessages, 1);
        assert.equal(stats.prunedStreamingMessageRows, 2);
        assert.equal(stats.prunedReceipts, 1);
        assert.equal(stats.backfillCompleted, true);

        const remainingProjectionIds = (yield* activityRepo.listByThreadId({ threadId })).map(
          (entry) => entry.activityId,
        );
        assert.deepEqual(remainingProjectionIds, [
          EventId.make("p-usage-2"),
          EventId.make("p-tc-1"),
          EventId.make("p-tu-live"),
        ]);

        const msgRow = yield* sql<{ readonly payloadJson: string }>`
          SELECT payload_json AS "payloadJson"
          FROM orchestration_events
          WHERE stream_id = ${threadId}
            AND event_type = 'thread.message-sent'
        `;
        assert.equal(msgRow.length, 1);
        const parsed = decodeJson(msgRow[0]!.payloadJson) as {
          text: string;
          createdAt: string;
          streaming: boolean;
        };
        assert.equal(parsed.text, "Part A Part B");
        assert.equal(parsed.createdAt, "2026-11-01T00:00:05.000Z");
        assert.equal(parsed.streaming, false);

        // Second pass skips completed historical backfill cleanly via durable cursor.
        const secondPass = yield* runEventStoreRetentionPass({
          batchLimit: 50,
          batchPauseMs: 0,
        });
        assert.equal(secondPass.backfillCompleted, true);
        assert.equal(secondPass.prunedEphemeralEventRows, 0);
        assert.equal(secondPass.prunedToolUpdateProjectionRows, 0);
        assert.equal(secondPass.prunedReceipts, 0);

        // Verify query plans use Migration 153 partial indexes.
        const receiptPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT command_id
          FROM orchestration_command_receipts
          WHERE status IN ('accepted', 'rejected')
            AND accepted_at < '2026-12-11T00:00:00.000Z'
          ORDER BY accepted_at ASC
          LIMIT 200
        `;
        assert.include(
          receiptPlan.map((row) => row.detail).join(" "),
          "idx_orch_command_receipts_status_accepted_at",
        );

        const eventTelemetryPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT sequence
          FROM orchestration_events
          WHERE aggregate_kind = 'thread'
            AND stream_id = ${threadId}
            AND event_type = 'thread.activity-appended'
            AND json_valid(payload_json)
            AND json_extract(payload_json, '$.activity.kind') IN (
              'context-window.updated',
              'provider.usage.updated'
            )
            AND json_extract(payload_json, '$.activity.kind') = 'context-window.updated'
            AND sequence < 100
        `;
        assert.include(
          eventTelemetryPlan.map((row) => row.detail).join(" "),
          "idx_orch_events_ephemeral_telemetry",
        );

        const projToolCompletedPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT 1
          FROM projection_thread_activities
          WHERE thread_id = ${threadId}
            AND kind = 'tool.completed'
            AND json_valid(payload_json)
            AND json_extract(payload_json, '$.data.toolCallId') IS NOT NULL
            AND json_extract(payload_json, '$.data.toolCallId') = 'tc-legacy'
        `;
        assert.include(
          projToolCompletedPlan.map((row) => row.detail).join(" "),
          "idx_projection_thread_activities_tool_completed_call",
        );
      }),
  );

  it.effect(
    "auto-schedules one-time legacy auto_vacuum upgrade only when dead pages are large and disk headroom exists",
    () =>
      Effect.sync(() => {
        const baseStatus = {
          fileBytes: 12 * 1024 ** 3,
          walBytes: 0,
          pageSize: 4096,
          pageCount: (12 * 1024 ** 3) / 4096,
          freePageCount: (2 * 1024 ** 3) / 4096,
          liveBytes: 10 * 1024 ** 3,
          reclaimableBytes: 2 * 1024 ** 3,
          autoVacuum: "none" as const,
          availableDiskBytes: 25 * 1024 ** 3,
          requiredFreeBytes: 15 * 1024 ** 3,
          estimatedSeconds: 30,
          scheduled: null,
          lastResult: null,
        };
        assert.equal(shouldAutoScheduleLegacyCompaction(baseStatus), true);
        // Already incremental auto_vacuum -> no startup rewrite needed.
        assert.equal(
          shouldAutoScheduleLegacyCompaction({
            ...baseStatus,
            autoVacuum: "incremental",
            reclaimableBytes: 4 * 1024 ** 3,
          }),
          false,
        );
        // Insufficient free disk headroom for rewrite -> skip safely.
        assert.equal(
          shouldAutoScheduleLegacyCompaction({
            ...baseStatus,
            availableDiskBytes: 5 * 1024 ** 3,
          }),
          false,
        );
      }),
  );
});
