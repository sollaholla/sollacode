import {
  CommandId,
  EventId,
  IsoDateTime,
  NonNegativeInt,
  OrchestrationActorKind,
  OrchestrationAggregateKind,
  OrchestrationEvent,
  OrchestrationEventMetadata,
  OrchestrationEventType,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { appendAgentStreamText } from "@t3tools/shared/agentMode";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as SqlSchema from "effect/unstable/sql/SqlSchema";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { toolCallIdOfToolActivityPayload } from "../../orchestration/toolRawOutputTrim.ts";

import {
  toPersistenceDecodeError,
  toPersistenceSqlError,
  type OrchestrationEventStoreError,
} from "../Errors.ts";
import {
  OrchestrationEventStore,
  type OrchestrationEventStoreShape,
} from "../Services/OrchestrationEventStore.ts";

const decodeEvent = Schema.decodeUnknownEffect(OrchestrationEvent);
const UnknownFromJsonString = Schema.fromJsonString(Schema.Unknown);
const decodeUnknownJsonOption = Schema.decodeUnknownOption(UnknownFromJsonString);
const encodeUnknownJsonSync = Schema.encodeSync(UnknownFromJsonString);
const EventMetadataFromJsonString = Schema.fromJsonString(OrchestrationEventMetadata);

const AppendEventRequestSchema = Schema.Struct({
  eventId: EventId,
  aggregateKind: OrchestrationAggregateKind,
  streamId: Schema.Union([ProjectId, ThreadId]),
  type: OrchestrationEventType,
  causationEventId: Schema.NullOr(EventId),
  correlationId: Schema.NullOr(CommandId),
  actorKind: OrchestrationActorKind,
  occurredAt: IsoDateTime,
  commandId: Schema.NullOr(CommandId),
  payloadJson: UnknownFromJsonString,
  metadataJson: EventMetadataFromJsonString,
});

const OrchestrationEventPersistedRowSchema = Schema.Struct({
  sequence: NonNegativeInt,
  eventId: EventId,
  type: OrchestrationEventType,
  aggregateKind: OrchestrationAggregateKind,
  aggregateId: Schema.Union([ProjectId, ThreadId]),
  occurredAt: IsoDateTime,
  commandId: Schema.NullOr(CommandId),
  causationEventId: Schema.NullOr(EventId),
  correlationId: Schema.NullOr(CommandId),
  payload: UnknownFromJsonString,
  metadata: EventMetadataFromJsonString,
});

const ReadFromSequenceRequestSchema = Schema.Struct({
  sequenceExclusive: NonNegativeInt,
  limit: Schema.Number,
});
const ReadThreadFromSequenceRequestSchema = Schema.Struct({
  streamId: ThreadId,
  sequenceExclusive: NonNegativeInt,
  throughSequenceInclusive: NonNegativeInt,
  limit: Schema.Number,
});
const DEFAULT_READ_FROM_SEQUENCE_LIMIT = 1_000;
const READ_PAGE_SIZE = 500;

const EPHEMERAL_TELEMETRY_ACTIVITY_KINDS = new Set<string>([
  "context-window.updated",
  "provider.usage.updated",
]);

interface MessageSentPayloadShape {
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

function isMessageSentPayloadShape(value: unknown): value is MessageSentPayloadShape {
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

/**
 * Reconstructs the exact final message payload across a sequence of prior
 * `thread.message-sent` chunks plus the terminal `streaming: false` event,
 * mirroring `apps/server/src/orchestration/projector/runtimeEvents.ts`.
 */
export function coalesceMessageSentPayloads(
  priorPayloads: ReadonlyArray<MessageSentPayloadShape>,
  finalPayload: MessageSentPayloadShape,
): MessageSentPayloadShape {
  let accText = "";
  let earliestCreatedAt = finalPayload.createdAt;
  let attachments: ReadonlyArray<unknown> | undefined = undefined;

  for (let index = 0; index < priorPayloads.length; index += 1) {
    const chunk = priorPayloads[index]!;
    if (index === 0) {
      earliestCreatedAt = chunk.createdAt;
    }
    accText =
      chunk.textMode === "replace"
        ? chunk.text
        : chunk.streaming
          ? appendAgentStreamText(accText, chunk.text)
          : chunk.text.length > 0
            ? chunk.text
            : accText;
    if (chunk.attachments !== undefined) {
      attachments = chunk.attachments;
    }
  }

  const finalText =
    finalPayload.textMode === "replace"
      ? finalPayload.text
      : finalPayload.text.length > 0
        ? finalPayload.text
        : accText;
  if (finalPayload.attachments !== undefined) {
    attachments = finalPayload.attachments;
  }

  return {
    ...finalPayload,
    text: finalText,
    createdAt: earliestCreatedAt,
    ...(attachments !== undefined ? { attachments } : {}),
  };
}

function inferActorKind(
  event: Omit<OrchestrationEvent, "sequence">,
): Schema.Schema.Type<typeof OrchestrationActorKind> {
  if (event.commandId !== null && event.commandId.startsWith("provider:")) {
    return "provider";
  }
  if (event.commandId !== null && event.commandId.startsWith("server:")) {
    return "server";
  }
  if (
    event.metadata.providerTurnId !== undefined ||
    event.metadata.providerItemId !== undefined ||
    event.metadata.adapterKey !== undefined
  ) {
    return "provider";
  }
  if (event.commandId === null) {
    return "server";
  }
  return "client";
}

function toPersistenceSqlOrDecodeError(sqlOperation: string, decodeOperation: string) {
  return (cause: unknown): OrchestrationEventStoreError =>
    Schema.isSchemaError(cause)
      ? toPersistenceDecodeError(decodeOperation)(cause)
      : toPersistenceSqlError(sqlOperation)(cause);
}

/**
 * The decider gives every event its command id as its correlation id, a
 * ~100-character string, so `correlation_id` stores it only when it differs.
 * NULL means "same as command_id", and every read maps it back. '' marks the
 * one case NULL used to mean: a command id with no correlation, which no
 * producer writes today. Rows written before this keep their full value and
 * read the same. Builds without this mapping decode NULL as no correlation
 * (nothing reads that field when a command id is present), so older builds and
 * worktrees seeded with a copy of this database still replay new rows; storing
 * '' for the common case would fail their non-empty CommandId check.
 */
const makeEventStore = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const appendEventRow = SqlSchema.findOne({
    Request: AppendEventRequestSchema,
    Result: OrchestrationEventPersistedRowSchema,
    execute: (request) =>
      sql`
        INSERT INTO orchestration_events (
          event_id,
          aggregate_kind,
          stream_id,
          stream_version,
          event_type,
          occurred_at,
          command_id,
          causation_event_id,
          correlation_id,
          actor_kind,
          payload_json,
          metadata_json
        )
        VALUES (
          ${request.eventId},
          ${request.aggregateKind},
          ${request.streamId},
          COALESCE(
            (
              SELECT stream_version + 1
              FROM orchestration_events
              WHERE aggregate_kind = ${request.aggregateKind}
                AND stream_id = ${request.streamId}
              ORDER BY stream_version DESC
              LIMIT 1
            ),
            0
          ),
          ${request.type},
          ${request.occurredAt},
          ${request.commandId},
          ${request.causationEventId},
          CASE
            WHEN ${request.correlationId} = ${request.commandId} THEN NULL
            WHEN ${request.correlationId} IS NULL AND ${request.commandId} IS NOT NULL THEN ''
            ELSE ${request.correlationId}
          END,
          ${request.actorKind},
          ${request.payloadJson},
          ${request.metadataJson}
        )
        RETURNING
          sequence,
          event_id AS "eventId",
          event_type AS "type",
          aggregate_kind AS "aggregateKind",
          stream_id AS "aggregateId",
          occurred_at AS "occurredAt",
          command_id AS "commandId",
          causation_event_id AS "causationEventId",
          CASE correlation_id WHEN '' THEN NULL ELSE COALESCE(correlation_id, command_id) END AS "correlationId",
          payload_json AS "payload",
          metadata_json AS "metadata"
      `,
  });

  const readEventRowsFromSequence = SqlSchema.findAll({
    Request: ReadFromSequenceRequestSchema,
    Result: OrchestrationEventPersistedRowSchema,
    execute: (request) =>
      sql`
        SELECT
          sequence,
          event_id AS "eventId",
          event_type AS "type",
          aggregate_kind AS "aggregateKind",
          stream_id AS "aggregateId",
          occurred_at AS "occurredAt",
          command_id AS "commandId",
          causation_event_id AS "causationEventId",
          CASE correlation_id WHEN '' THEN NULL ELSE COALESCE(correlation_id, command_id) END AS "correlationId",
          payload_json AS "payload",
          metadata_json AS "metadata"
        FROM orchestration_events
        WHERE sequence > ${request.sequenceExclusive}
        ORDER BY sequence ASC
        LIMIT ${request.limit}
      `,
  });

  const readThreadEventRowsFromSequence = SqlSchema.findAll({
    Request: ReadThreadFromSequenceRequestSchema,
    Result: OrchestrationEventPersistedRowSchema,
    execute: (request) =>
      sql`
        SELECT
          sequence,
          event_id AS "eventId",
          event_type AS "type",
          aggregate_kind AS "aggregateKind",
          stream_id AS "aggregateId",
          occurred_at AS "occurredAt",
          command_id AS "commandId",
          causation_event_id AS "causationEventId",
          CASE correlation_id WHEN '' THEN NULL ELSE COALESCE(correlation_id, command_id) END AS "correlationId",
          payload_json AS "payload",
          metadata_json AS "metadata"
        FROM orchestration_events
        WHERE aggregate_kind = 'thread'
          AND stream_id = ${request.streamId}
          AND sequence > ${request.sequenceExclusive}
          AND sequence <= ${request.throughSequenceInclusive}
        ORDER BY sequence ASC
        LIMIT ${request.limit}
      `,
  });

  const pruneSupersededThreadEvents = (
    row: Schema.Schema.Type<typeof OrchestrationEventPersistedRowSchema>,
  ) =>
    Effect.gen(function* () {
      if (row.aggregateKind !== "thread") {
        return row;
      }

      if (row.type === "thread.activity-appended") {
        const envelope =
          row.payload !== null && typeof row.payload === "object"
            ? (row.payload as { readonly activity?: unknown })
            : null;
        const activity =
          envelope?.activity !== null && typeof envelope?.activity === "object"
            ? (envelope.activity as { readonly kind?: unknown; readonly payload?: unknown })
            : null;
        const kind = typeof activity?.kind === "string" ? activity.kind : null;
        if (kind !== null && EPHEMERAL_TELEMETRY_ACTIVITY_KINDS.has(kind)) {
          yield* sql`
            DELETE FROM orchestration_events
            WHERE aggregate_kind = 'thread'
              AND stream_id = ${row.aggregateId}
              AND event_type = 'thread.activity-appended'
              AND json_valid(payload_json)
              AND json_extract(payload_json, '$.activity.kind') IN (
                'context-window.updated',
                'provider.usage.updated'
              )
              AND json_extract(payload_json, '$.activity.kind') = ${kind}
              AND sequence < ${row.sequence}
          `;
        } else if (kind === "tool.completed") {
          const toolCallId = toolCallIdOfToolActivityPayload(activity?.payload);
          if (toolCallId !== null) {
            yield* sql`
              DELETE FROM orchestration_events
              WHERE aggregate_kind = 'thread'
                AND stream_id = ${row.aggregateId}
                AND event_type = 'thread.activity-appended'
                AND json_valid(payload_json)
                AND json_extract(payload_json, '$.activity.kind') = 'tool.updated'
                AND json_extract(payload_json, '$.activity.payload.data.toolCallId') IS NOT NULL
                AND json_extract(payload_json, '$.activity.payload.data.toolCallId') = ${toolCallId}
                AND sequence < ${row.sequence}
            `;
          }
        }
        return row;
      }

      if (row.type === "thread.message-sent" && isMessageSentPayloadShape(row.payload)) {
        if (row.payload.streaming) {
          return row;
        }
        const messageId = row.payload.messageId;
        const priorRows = yield* sql<{
          readonly sequence: number;
          readonly payloadJson: string;
        }>`
          SELECT
            sequence,
            payload_json AS "payloadJson"
          FROM orchestration_events
          WHERE aggregate_kind = 'thread'
            AND stream_id = ${row.aggregateId}
            AND event_type = 'thread.message-sent'
            AND json_valid(payload_json)
            AND json_extract(payload_json, '$.messageId') IS NOT NULL
            AND json_extract(payload_json, '$.messageId') = ${messageId}
            AND sequence < ${row.sequence}
          ORDER BY sequence ASC
        `;
        if (priorRows.length === 0) {
          return row;
        }
        const priorPayloads: Array<MessageSentPayloadShape> = [];
        let hasStreamingPrior = false;
        for (const prior of priorRows) {
          const decoded = decodeUnknownJsonOption(prior.payloadJson);
          if (Option.isNone(decoded) || !isMessageSentPayloadShape(decoded.value)) {
            return row;
          }
          if (decoded.value.streaming) {
            hasStreamingPrior = true;
          }
          priorPayloads.push(decoded.value);
        }
        if (!hasStreamingPrior) {
          return row;
        }

        const coalescedPayload = coalesceMessageSentPayloads(priorPayloads, row.payload);
        const coalescedJson = encodeUnknownJsonSync(coalescedPayload);
        yield* sql`
          UPDATE orchestration_events
          SET payload_json = ${coalescedJson}
          WHERE sequence = ${row.sequence}
        `;
        yield* sql`
          DELETE FROM orchestration_events
          WHERE aggregate_kind = 'thread'
            AND stream_id = ${row.aggregateId}
            AND event_type = 'thread.message-sent'
            AND json_valid(payload_json)
            AND json_extract(payload_json, '$.messageId') IS NOT NULL
            AND json_extract(payload_json, '$.messageId') = ${messageId}
            AND sequence < ${row.sequence}
        `;
        return {
          ...row,
          payload: coalescedPayload,
        };
      }

      return row;
    });

  const append: OrchestrationEventStoreShape["append"] = (event) =>
    sql
      .withTransaction(
        appendEventRow({
          eventId: event.eventId,
          aggregateKind: event.aggregateKind,
          streamId: event.aggregateId,
          type: event.type,
          causationEventId: event.causationEventId,
          correlationId: event.correlationId,
          actorKind: inferActorKind(event),
          occurredAt: event.occurredAt,
          commandId: event.commandId,
          payloadJson: event.payload,
          metadataJson: event.metadata,
        }).pipe(Effect.flatMap(pruneSupersededThreadEvents)),
      )
      .pipe(
        Effect.mapError(
          toPersistenceSqlOrDecodeError(
            "OrchestrationEventStore.append:insert",
            "OrchestrationEventStore.append:decodeRow",
          ),
        ),
        Effect.flatMap((row) =>
          decodeEvent(row).pipe(
            Effect.mapError(toPersistenceDecodeError("OrchestrationEventStore.append:rowToEvent")),
          ),
        ),
      );

  const readFromSequence: OrchestrationEventStoreShape["readFromSequence"] = (
    sequenceExclusive,
    limit = DEFAULT_READ_FROM_SEQUENCE_LIMIT,
  ) => {
    const normalizedLimit = Math.max(0, Math.floor(limit));
    if (normalizedLimit === 0) {
      return Stream.empty;
    }
    const readPage = (
      cursor: number,
      remaining: number,
    ): Stream.Stream<OrchestrationEvent, OrchestrationEventStoreError> =>
      Stream.fromEffect(
        readEventRowsFromSequence({
          sequenceExclusive: cursor,
          limit: Math.min(remaining, READ_PAGE_SIZE),
        }).pipe(
          Effect.mapError(
            toPersistenceSqlOrDecodeError(
              "OrchestrationEventStore.readFromSequence:query",
              "OrchestrationEventStore.readFromSequence:decodeRows",
            ),
          ),
          Effect.flatMap((rows) =>
            Effect.forEach(rows, (row) =>
              decodeEvent(row).pipe(
                Effect.mapError(
                  toPersistenceDecodeError("OrchestrationEventStore.readFromSequence:rowToEvent"),
                ),
              ),
            ),
          ),
        ),
      ).pipe(
        Stream.flatMap((events) => {
          if (events.length === 0) {
            return Stream.empty;
          }
          const nextRemaining = remaining - events.length;
          if (nextRemaining <= 0) {
            return Stream.fromIterable(events);
          }
          return Stream.concat(
            Stream.fromIterable(events),
            readPage(events[events.length - 1]!.sequence, nextRemaining),
          );
        }),
      );

    return readPage(sequenceExclusive, normalizedLimit);
  };

  const readThreadEventsFromSequence: OrchestrationEventStoreShape["readThreadEventsFromSequence"] =
    (
      streamId,
      sequenceExclusive,
      limit = DEFAULT_READ_FROM_SEQUENCE_LIMIT,
      throughSequenceInclusive = Number.MAX_SAFE_INTEGER,
    ) => {
      const normalizedLimit = Math.max(0, Math.floor(limit));
      if (normalizedLimit === 0) {
        return Stream.empty;
      }
      const readPage = (
        cursor: number,
        remaining: number,
      ): Stream.Stream<OrchestrationEvent, OrchestrationEventStoreError> =>
        Stream.fromEffect(
          readThreadEventRowsFromSequence({
            streamId,
            sequenceExclusive: cursor,
            throughSequenceInclusive,
            limit: Math.min(remaining, READ_PAGE_SIZE),
          }).pipe(
            Effect.mapError(
              toPersistenceSqlOrDecodeError(
                "OrchestrationEventStore.readThreadEventsFromSequence:query",
                "OrchestrationEventStore.readThreadEventsFromSequence:decodeRows",
              ),
            ),
            Effect.flatMap((rows) =>
              Effect.forEach(rows, (row) =>
                decodeEvent(row).pipe(
                  Effect.mapError(
                    toPersistenceDecodeError(
                      "OrchestrationEventStore.readThreadEventsFromSequence:rowToEvent",
                    ),
                  ),
                ),
              ),
            ),
          ),
        ).pipe(
          Stream.flatMap((events) => {
            if (events.length === 0) {
              return Stream.empty;
            }
            const nextRemaining = remaining - events.length;
            if (nextRemaining <= 0) {
              return Stream.fromIterable(events);
            }
            return Stream.concat(
              Stream.fromIterable(events),
              readPage(events[events.length - 1]!.sequence, nextRemaining),
            );
          }),
        );

      return readPage(sequenceExclusive, normalizedLimit);
    };

  return {
    append,
    readFromSequence,
    readThreadEventsFromSequence,
    readAll: () => readFromSequence(0, Number.MAX_SAFE_INTEGER),
  } satisfies OrchestrationEventStoreShape;
});

export const OrchestrationEventStoreLive = Layer.effect(OrchestrationEventStore, makeEventStore);
