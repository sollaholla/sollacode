import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Schema-only migration for scheduled side-chat retention and side-chat pinning.
 *
 * Adds:
 * - `projection_threads.pinned_at` so users can pin side chats to keep them visible.
 * - `vm_agent_delegations.origin_schedule_task_id` / `origin_schedule_run_id` so
 *   ephemeral delegations preserve schedule provenance across restarts before dispatch.
 * - `vm_agent_scheduled_side_chats` to record confirmed schedule-generated side chats,
 *   auto-archive timestamps, and user restore timestamps (exempting restored chats).
 *
 * Intentionally performs zero live data cleanup, deletion, or backfill.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const threadColumns = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(projection_threads)
  `;
  if (!threadColumns.some((column) => column.name === "pinned_at")) {
    yield* sql`
      ALTER TABLE projection_threads
      ADD COLUMN pinned_at TEXT
    `;
  }

  const delegationColumns = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(vm_agent_delegations)
  `;
  if (!delegationColumns.some((column) => column.name === "origin_schedule_task_id")) {
    yield* sql`
      ALTER TABLE vm_agent_delegations
      ADD COLUMN origin_schedule_task_id TEXT
    `;
  }
  if (!delegationColumns.some((column) => column.name === "origin_schedule_run_id")) {
    yield* sql`
      ALTER TABLE vm_agent_delegations
      ADD COLUMN origin_schedule_run_id TEXT
    `;
  }

  yield* sql`
    CREATE TABLE IF NOT EXISTS vm_agent_scheduled_side_chats (
      thread_id TEXT PRIMARY KEY,
      parent_thread_id TEXT NOT NULL,
      vm_agent_id TEXT NOT NULL,
      schedule_task_id TEXT NOT NULL,
      schedule_run_id TEXT NOT NULL,
      source_kind TEXT NOT NULL,
      delegation_id TEXT,
      created_at TEXT NOT NULL,
      auto_archived_at TEXT,
      restored_at TEXT
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_vm_agent_scheduled_side_chats_parent_schedule
    ON vm_agent_scheduled_side_chats(parent_thread_id, schedule_task_id, created_at DESC)
  `;
});
