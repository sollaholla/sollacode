import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * What a thread's still-pending work is waiting for (`pendingWork.waitingFor`),
 * denormalized beside the other pending-work columns by
 * refreshProjectionThreadPendingWork. No backfill: the scheduler stamps the
 * marker on its next drain after start-up, which refreshes the column.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(projection_threads)`;
  if (!columns.some((column) => column.name === "pending_work_waiting_for")) {
    yield* sql`ALTER TABLE projection_threads ADD COLUMN pending_work_waiting_for TEXT`;
  }
});
