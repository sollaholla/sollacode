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
