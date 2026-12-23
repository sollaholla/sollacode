import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Which limit holds a piece of work and which chats fill it, as JSON
 * (`OrchestrationThreadSlotWait`): on the work itself, and denormalized as
 * `pendingWork.slotWait` beside the other pending-work columns by
 * refreshProjectionThreadPendingWork. No backfill: the scheduler writes it on
 * its next drain after start-up.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const work = yield* sql<{ readonly name: string }>`PRAGMA table_info(thread_work_obligations)`;
  if (!work.some((column) => column.name === "slot_wait_json")) {
    yield* sql`ALTER TABLE thread_work_obligations ADD COLUMN slot_wait_json TEXT`;
  }
  const threads = yield* sql<{ readonly name: string }>`PRAGMA table_info(projection_threads)`;
  if (!threads.some((column) => column.name === "pending_work_slot_wait_json")) {
    yield* sql`ALTER TABLE projection_threads ADD COLUMN pending_work_slot_wait_json TEXT`;
  }
});
