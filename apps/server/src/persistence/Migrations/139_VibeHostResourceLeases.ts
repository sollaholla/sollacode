import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    ALTER TABLE vibe_boards
    ADD COLUMN host_resources_json TEXT NOT NULL DEFAULT '[]'
  `;

  // Host-wide FIFO lease table for owner-configured heavy resources.
  // `seq` defines strict host-wide request order across projects.
  yield* sql`
    CREATE TABLE vibe_resource_leases (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      lease_id TEXT NOT NULL UNIQUE,
      resource_key TEXT NOT NULL,
      resource_name TEXT NOT NULL,
      project_id TEXT NOT NULL,
      item_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('waiting', 'granted', 'held')),
      process_token TEXT,
      holder_epoch TEXT,
      process_observed INTEGER NOT NULL DEFAULT 0,
      requested_at TEXT NOT NULL,
      granted_at TEXT,
      UNIQUE (resource_key, item_id)
    )
  `;
  yield* sql`
    CREATE INDEX vibe_resource_leases_resource_seq
    ON vibe_resource_leases(resource_key, state, seq)
  `;
  yield* sql`
    CREATE INDEX vibe_resource_leases_item
    ON vibe_resource_leases(item_id)
  `;
  yield* sql`
    CREATE INDEX vibe_resource_leases_process
    ON vibe_resource_leases(process_token)
    WHERE process_token IS NOT NULL
  `;

  // Keep a worker process session alive while its turn winds down into `waiting-resource`,
  // just as `owner-question` and `dispatch-failed` do.
  yield* sql`DROP TRIGGER IF EXISTS vibe_process_pause`;
  yield* sql`
    CREATE TRIGGER vibe_process_pause AFTER UPDATE ON vibe_items
    WHEN (NEW.status NOT IN ('working','reviewing','waiting-resource') AND NEW.status IS NOT OLD.status
          AND NOT (NEW.status='needs-you' AND NEW.attention_kind IN ('dispatch-failed','owner-question')))
      OR OLD.worker_thread_id IS NOT NEW.worker_thread_id
    BEGIN
      UPDATE vibe_process_sessions SET stopping=1,
        retiring=CASE WHEN NEW.status IN ('ready-to-release','merging','done') AND stopping=0
          THEN 1 ELSE retiring END
      WHERE item_id=OLD.item_id AND settled=0
        AND (NEW.status NOT IN ('working','reviewing','waiting-resource') OR thread_id=OLD.worker_thread_id);
    END
  `;

  // Release resource leases/waits atomically when an item leaves active work or is deleted,
  // unless a held lease still has an unsettled tracked process session that must finish stopping
  // before the next waiter can be promoted.
  yield* sql`
    CREATE TRIGGER vibe_resource_lease_item_leave AFTER UPDATE ON vibe_items
    WHEN NEW.status NOT IN ('working','waiting-resource') AND NEW.status IS NOT OLD.status
    BEGIN
      DELETE FROM vibe_resource_leases
      WHERE item_id = OLD.item_id
        AND (
          state <> 'held'
          OR process_token IS NULL
          OR NOT EXISTS (
            SELECT 1 FROM vibe_process_sessions p
            WHERE p.token = vibe_resource_leases.process_token
              AND p.settled = 0
          )
        );
    END
  `;
  yield* sql`
    CREATE TRIGGER vibe_resource_lease_item_delete AFTER DELETE ON vibe_items
    BEGIN
      DELETE FROM vibe_resource_leases WHERE item_id = OLD.item_id;
    END
  `;
});
