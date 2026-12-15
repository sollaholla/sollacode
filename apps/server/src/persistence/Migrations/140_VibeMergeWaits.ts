import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Durable merge-wait dependencies between sibling items on the same Vibe board.
  // `seq` preserves deterministic FIFO order when multiple waiters unblock together.
  yield* sql`
    CREATE TABLE vibe_merge_waits (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id TEXT NOT NULL,
      item_id TEXT NOT NULL UNIQUE,
      target_item_id TEXT NOT NULL,
      target_item_title TEXT NOT NULL,
      reason TEXT,
      state TEXT NOT NULL CHECK (state IN ('waiting', 'ready')),
      resolution TEXT CHECK (
        resolution IS NULL OR resolution IN ('merged', 'done', 'deleted', 'cancelled', 'cleared')
      ),
      merged_commit TEXT,
      merged_branch TEXT,
      requested_at TEXT NOT NULL,
      ready_at TEXT,
      CHECK (item_id <> target_item_id)
    )
  `;
  yield* sql`
    CREATE INDEX vibe_merge_waits_project_state_seq
    ON vibe_merge_waits(project_id, state, ready_at, seq)
  `;
  yield* sql`
    CREATE INDEX vibe_merge_waits_target
    ON vibe_merge_waits(target_item_id)
  `;

  // Keep a worker process session alive while its turn winds down into `waiting-merge`,
  // matching `waiting-resource`, `owner-question`, and `dispatch-failed`.
  yield* sql`DROP TRIGGER IF EXISTS vibe_process_pause`;
  yield* sql`
    CREATE TRIGGER vibe_process_pause AFTER UPDATE ON vibe_items
    WHEN (NEW.status NOT IN ('working','reviewing','waiting-resource','waiting-merge') AND NEW.status IS NOT OLD.status
          AND NOT (NEW.status='needs-you' AND NEW.attention_kind IN ('dispatch-failed','owner-question')))
      OR OLD.worker_thread_id IS NOT NEW.worker_thread_id
    BEGIN
      UPDATE vibe_process_sessions SET stopping=1,
        retiring=CASE WHEN NEW.status IN ('ready-to-release','merging','done') AND stopping=0
          THEN 1 ELSE retiring END
      WHERE item_id=OLD.item_id AND settled=0
        AND (NEW.status NOT IN ('working','reviewing','waiting-resource','waiting-merge') OR thread_id=OLD.worker_thread_id);
    END
  `;

  // Remove a waiter's own merge-wait row automatically if the waiting item leaves
  // `waiting-merge` or is deleted. Rows targeting a deleted item are intentionally
  // preserved so reconciliation can wake/surface the waiting item clearly.
  yield* sql`
    CREATE TRIGGER vibe_merge_wait_item_leave AFTER UPDATE ON vibe_items
    WHEN NEW.status <> 'waiting-merge' AND NEW.status IS NOT OLD.status
    BEGIN
      DELETE FROM vibe_merge_waits WHERE item_id = OLD.item_id;
    END
  `;
  yield* sql`
    CREATE TRIGGER vibe_merge_wait_item_delete AFTER DELETE ON vibe_items
    BEGIN
      DELETE FROM vibe_merge_waits WHERE item_id = OLD.item_id;
    END
  `;
});
