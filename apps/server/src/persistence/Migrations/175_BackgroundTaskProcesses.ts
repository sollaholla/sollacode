import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Adds what lets a restarted server say which background tasks are still
 * running: the processes of each open task, and what a chat's agent has not
 * been told yet. Processes are kept as numbers and start times only, never as
 * command lines, which can hold secrets.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS background_task_processes (
      thread_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      processes_json TEXT NOT NULL,
      PRIMARY KEY (thread_id, task_id)
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS background_task_notices (
      thread_id TEXT PRIMARY KEY,
      tasks_json TEXT NOT NULL
    ) WITHOUT ROWID
  `;
});
