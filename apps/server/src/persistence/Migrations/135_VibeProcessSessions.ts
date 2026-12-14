import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Ownership must outlive its item until detached children have stopped.
  // Commit the stop request with the board mutation, even on a rapid requeue.
  yield* sql`
    CREATE TABLE vibe_process_sessions (
      token TEXT PRIMARY KEY,
      epoch TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      item_id TEXT,
      release_id TEXT,
      worktree TEXT NOT NULL,
      checkout TEXT,
      started INTEGER NOT NULL,
      roots TEXT NOT NULL DEFAULT '',
      launcher TEXT,
      evidence TEXT,
      snapshot TEXT NOT NULL DEFAULT '[]',
      interrupted TEXT NOT NULL DEFAULT '[]',
      stopping INTEGER NOT NULL DEFAULT 0,
      retiring INTEGER NOT NULL DEFAULT 0,
      notice TEXT,
      delivered INTEGER NOT NULL DEFAULT 0,
      settled INTEGER NOT NULL DEFAULT 0,
      CHECK ((item_id IS NULL) <> (release_id IS NULL))
    )
  `;
  yield* sql`CREATE INDEX vibe_process_item ON vibe_process_sessions(item_id, settled)`;
  yield* sql`CREATE INDEX vibe_process_release ON vibe_process_sessions(release_id, settled)`;
  yield* sql`CREATE INDEX vibe_process_live ON vibe_process_sessions(settled, thread_id)`;

  // A late delivery can still clear a dispatch warning. Keep that worker alive.
  yield* sql`
    CREATE TRIGGER vibe_process_pause AFTER UPDATE ON vibe_items
    WHEN (NEW.status NOT IN ('working','reviewing') AND NEW.status IS NOT OLD.status
          AND NOT (NEW.status='needs-you' AND NEW.attention_kind IS 'dispatch-failed'))
      OR OLD.worker_thread_id IS NOT NEW.worker_thread_id
    BEGIN
      UPDATE vibe_process_sessions SET stopping=1,
        retiring=CASE WHEN NEW.status IN ('ready-to-release','merging','done') AND stopping=0
          THEN 1 ELSE retiring END
      WHERE item_id=OLD.item_id AND settled=0
        AND (NEW.status NOT IN ('working','reviewing') OR thread_id=OLD.worker_thread_id);
    END
  `;
  yield* sql`
    CREATE TRIGGER vibe_process_interrupt AFTER INSERT ON vibe_pending_interrupts BEGIN
      UPDATE vibe_process_sessions SET stopping=1 WHERE thread_id=NEW.thread_id AND settled=0;
    END
  `;
  yield* sql`
    CREATE TRIGGER vibe_process_delete AFTER DELETE ON vibe_items BEGIN
      UPDATE vibe_process_sessions SET stopping=1 WHERE item_id=OLD.item_id AND settled=0;
      DELETE FROM vibe_process_sessions WHERE item_id=OLD.item_id AND settled=1;
    END
  `;
  // One Deploy session may cover several items. Only its release can retire it.
  yield* sql`
    CREATE TRIGGER vibe_process_deploy AFTER UPDATE ON vibe_releases
    WHEN NEW.deploy_status IS NOT 'running' OR NEW.deploy_thread_id IS NOT OLD.deploy_thread_id
    BEGIN
      UPDATE vibe_process_sessions SET stopping=1,
        retiring=CASE WHEN NEW.deploy_status='succeeded' AND stopping=0 THEN 1 ELSE retiring END
      WHERE release_id=OLD.release_id AND settled=0;
    END
  `;
  yield* sql`
    CREATE TRIGGER vibe_process_release_delete AFTER DELETE ON vibe_releases BEGIN
      UPDATE vibe_process_sessions SET stopping=1 WHERE release_id=OLD.release_id AND settled=0;
      DELETE FROM vibe_process_sessions WHERE release_id=OLD.release_id AND settled=1;
    END
  `;
});
