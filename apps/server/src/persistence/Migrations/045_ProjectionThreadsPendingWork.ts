import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Denormalizes each thread's most relevant active work obligation onto
 * projection_threads so shell snapshots and refetches can expose pending
 * server-side work (agent continuations, startup resumes, retries) to clients
 * without joining thread_work_obligations per read.
 *
 * The backfill seeds the columns for threads that already have active
 * obligations at upgrade time; afterwards the obligation repository and the
 * projection pipeline keep them fresh on every transition.
 *
 * The backfill statement is this migration's own frozen copy of the refresh as
 * it was then. The live refresh (PendingWorkProjection.ts) writes columns that
 * later migrations add, so calling it from here would fail when upgrading a
 * database older than this migration.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(projection_threads)
  `;

  const missing = (name: string) => !columns.some((column) => column.name === name);
  if (missing("pending_work_kind")) {
    yield* sql`
      ALTER TABLE projection_threads
      ADD COLUMN pending_work_kind TEXT
    `;
  }
  if (missing("pending_work_state")) {
    yield* sql`
      ALTER TABLE projection_threads
      ADD COLUMN pending_work_state TEXT
    `;
  }
  if (missing("pending_work_since")) {
    yield* sql`
      ALTER TABLE projection_threads
      ADD COLUMN pending_work_since TEXT
    `;
  }

  const threadsWithActiveWork = yield* sql<{ readonly threadId: string }>`
    SELECT DISTINCT thread_id AS "threadId"
    FROM thread_work_obligations
    WHERE state NOT IN ('completed', 'cancelled')
  `;
  for (const { threadId } of threadsWithActiveWork) {
    yield* sql`
      WITH pick AS (
        SELECT kind, state, created_at
        FROM thread_work_obligations
        WHERE thread_id = ${threadId}
          AND state NOT IN ('completed', 'cancelled')
        ORDER BY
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
        pending_work_since = (SELECT created_at FROM pick)
      WHERE thread_id = ${threadId}
    `;
  }
});
