import { PENDING_WORK_WAITING_FOR_PROVIDER_CAPACITY } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/unstable/sql/SqlClient";

import { WAITING_FOR_PROVIDER_CAPACITY_REASON } from "./Services/ThreadWorkObligations.ts";

/**
 * Recomputes the denormalized pending-work columns on projection_threads from
 * thread_work_obligations for one thread.
 *
 * The surfaced obligation is the one that best explains what the thread will
 * do next, so still-waiting states (pending, sleeping, blocked, waiting-*)
 * outrank claimed/executing: while a continuation loop hands off from an
 * executing obligation to the freshly queued next one, clients must see the
 * queued successor — the executing row is already represented by the running
 * turn itself. Ties break by the scheduler's kind priority, then age.
 *
 * A `pending` pick held back for provider capacity also projects
 * `pending_work_waiting_for`, so clients can say why the work has not started,
 * and `pending_work_slot_wait_json`, which limit it is and which chats fill it.
 * Deliveries exempt from that limit go ahead of held work, and so does anything
 * the thread has already begun, so held work is only picked when no other
 * delivery is queued and nothing in the thread is running, sleeping before a
 * retry, or waiting for a sign-in, an approval, or an answer: a free slot would
 * not start it then.
 *
 * Called from every obligation mutation in ThreadWorkObligationRepository and
 * from the projection pipeline's thread shell summary refresh; both keep the
 * columns exact without clients ever joining the obligations table.
 */
export const refreshProjectionThreadPendingWork = (sql: SqlClient.SqlClient, threadId: string) =>
  sql`
    WITH live AS (
      SELECT
        kind, state, created_at, obligation_id, slot_wait_json,
        state = 'pending'
          AND blocked_reason IS ${WAITING_FOR_PROVIDER_CAPACITY_REASON} AS held_for_capacity
      FROM thread_work_obligations
      WHERE thread_id = ${threadId}
        AND state NOT IN ('completed', 'cancelled')
    ),
    pick AS (
      SELECT kind, state, created_at, held_for_capacity, slot_wait_json
      FROM live
      ORDER BY
        held_for_capacity AND EXISTS (
          SELECT 1
          FROM live AS ahead
          WHERE ahead.state <> 'pending'
            OR (ahead.kind = 'active-turn-recovery' AND NOT ahead.held_for_capacity)
        ) ASC,
        CASE WHEN state IN ('claimed', 'executing') THEN 1 ELSE 0 END ASC,
        CASE kind
          WHEN 'active-turn-recovery' THEN 1
          WHEN 'authentication-resume' THEN 2
          WHEN 'provider-retry' THEN 2
          WHEN 'agent-continuation' THEN 3
          WHEN 'startup-resume' THEN 4
          ELSE 5
        END ASC,
        created_at ASC,
        obligation_id ASC
      LIMIT 1
    )
    UPDATE projection_threads
    SET
      pending_work_kind = (SELECT kind FROM pick),
      pending_work_state = (SELECT state FROM pick),
      pending_work_since = (SELECT created_at FROM pick),
      pending_work_waiting_for = (
        SELECT ${PENDING_WORK_WAITING_FOR_PROVIDER_CAPACITY}
        FROM pick
        WHERE held_for_capacity
      ),
      pending_work_slot_wait_json = (
        SELECT slot_wait_json
        FROM pick
        WHERE held_for_capacity
      )
    WHERE thread_id = ${threadId}
  `.pipe(Effect.asVoid);
