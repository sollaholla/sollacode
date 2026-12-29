import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Lets delegated-work runs execute side by side. The one-active-run-per-agent
 * invariant exists for the agent's own chat, which takes one turn at a time;
 * delegation runs (`delegation-task:` tasks) each drive their own worker
 * thread, so they are exempted from the unique index. Their simultaneity is
 * bounded by the delegation family's active-children ceiling and paced by the
 * thread work scheduler's automatic-turn caps.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DROP INDEX IF EXISTS idx_vm_agent_task_runs_one_active_per_agent`;
  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_vm_agent_task_runs_one_active_per_agent
    ON vm_agent_task_runs(vm_agent_id)
    WHERE status IN ('queued', 'booting', 'running')
      AND task_id NOT LIKE 'delegation-task:%'
  `;
  // A follow-up re-arms its delegation task while the worker's current run may
  // still be live; this keeps that from ever producing two live runs of one
  // delegation, which would race prompts into the same worker thread.
  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_vm_agent_task_runs_one_active_per_delegation
    ON vm_agent_task_runs(task_id)
    WHERE status IN ('queued', 'booting', 'running')
      AND task_id LIKE 'delegation-task:%'
  `;
});
