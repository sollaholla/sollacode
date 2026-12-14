import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // A worker waiting on an owner question must keep its live provider CLI and
  // pending AskUserQuestion interaction alive so the owner can answer it.
  yield* sql`DROP TRIGGER IF EXISTS vibe_process_pause`;
  yield* sql`
    CREATE TRIGGER vibe_process_pause AFTER UPDATE ON vibe_items
    WHEN (NEW.status NOT IN ('working','reviewing') AND NEW.status IS NOT OLD.status
          AND NOT (NEW.status='needs-you' AND NEW.attention_kind IN ('dispatch-failed','owner-question')))
      OR OLD.worker_thread_id IS NOT NEW.worker_thread_id
    BEGIN
      UPDATE vibe_process_sessions SET stopping=1,
        retiring=CASE WHEN NEW.status IN ('ready-to-release','merging','done') AND stopping=0
          THEN 1 ELSE retiring END
      WHERE item_id=OLD.item_id AND settled=0
        AND (NEW.status NOT IN ('working','reviewing') OR thread_id=OLD.worker_thread_id);
    END
  `;
});
