import type { OrchestrationEvent } from "@t3tools/contracts";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import type { Fragment } from "effect/unstable/sql/Statement";

/**
 * Whether an event is a person stopping the turn. An interrupt with
 * `keepQueuedMessages` is not: it ends one agent run and says nothing about the
 * rest of the chat.
 */
export const isPersonStop = (event: OrchestrationEvent) =>
  event.type === "thread.turn-interrupt-requested" && event.payload.keepQueuedMessages !== true;

/** {@link isPersonStop} for a stored `thread.turn-interrupt-requested` row, `event` being its alias. */
export const interruptIsPersonStop = (sql: SqlClient.SqlClient, event: string) =>
  sql`json_extract(${sql(event)}.payload_json, '$.keepQueuedMessages') IS NOT 1`;

/**
 * The stored-event form, for work that belongs to `turnIds` (a subquery or
 * list): a person's Stop always counts, and an interrupt with
 * `keepQueuedMessages` only when it ended one of those turns. `event` is the
 * alias of a `thread.turn-interrupt-requested` row.
 */
export const interruptAppliesToTurns = (
  sql: SqlClient.SqlClient,
  event: string,
  turnIds: Fragment,
) =>
  sql`(
    ${interruptIsPersonStop(sql, event)}
    OR json_extract(${sql(event)}.payload_json, '$.turnId') IN (${turnIds})
  )`;

/**
 * Whether a person stopped one turn, as a condition over stored events. `turn`
 * is the alias of its `projection_turns` row.
 *
 * An interrupt that names the turn always counts. Any other Stop, or a client
 * ending the session, counts when this turn was the one running: a message
 * queued behind a stopped turn was not stopped with it. A session stop the
 * server sent to clear a stale session never counts. The server stamps these
 * times itself, so they can be compared.
 */
export const personStoppedTurn = (sql: SqlClient.SqlClient, turn: string) =>
  sql`EXISTS (
    SELECT 1
    FROM orchestration_events AS stop INDEXED BY idx_orch_events_stream_type_sequence
    WHERE stop.aggregate_kind = 'thread'
      AND stop.stream_id = ${sql(turn)}.thread_id
      AND stop.event_type IN ('thread.turn-interrupt-requested', 'thread.session-stop-requested')
      AND (
        (
          stop.event_type = 'thread.turn-interrupt-requested'
          AND json_extract(stop.payload_json, '$.turnId') = ${sql(turn)}.turn_id
        )
        OR (
          CASE stop.event_type
            WHEN 'thread.session-stop-requested' THEN stop.actor_kind = 'client'
            ELSE ${interruptIsPersonStop(sql, "stop")}
          END
          AND (
            stop.occurred_at >= COALESCE(${sql(turn)}.started_at, ${sql(turn)}.requested_at)
            -- Stopped while the provider was still starting it.
            OR (
              stop.occurred_at >= ${sql(turn)}.requested_at
              AND NOT EXISTS (
                SELECT 1
                FROM projection_turns AS running
                WHERE running.thread_id = ${sql(turn)}.thread_id
                  AND running.turn_id IS NOT NULL
                  AND running.turn_id != ${sql(turn)}.turn_id
                  AND running.started_at <= stop.occurred_at
                  AND (running.completed_at IS NULL OR running.completed_at >= stop.occurred_at)
              )
            )
          )
        )
      )
  )`;
