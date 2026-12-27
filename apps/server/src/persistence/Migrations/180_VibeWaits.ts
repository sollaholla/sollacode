import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/** Lets a Vibe ticket wait for a chat or a time as well as for another ticket. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = new Set(
    (yield* sql<{ readonly name: string }>`PRAGMA table_info(vibe_merge_waits)`).map(
      ({ name }) => name,
    ),
  );
  // `target_item_id` is NOT NULL, so a wait for a chat or a time stores `wait:chat` or `wait:time`.
  if (!columns.has("kind")) {
    yield* sql`ALTER TABLE vibe_merge_waits ADD COLUMN kind TEXT NOT NULL DEFAULT 'item'`;
  }
  if (!columns.has("chat_thread_id")) {
    yield* sql`ALTER TABLE vibe_merge_waits ADD COLUMN chat_thread_id TEXT`;
  }
  // NULL for a chat on this computer.
  if (!columns.has("chat_environment_id")) {
    yield* sql`ALTER TABLE vibe_merge_waits ADD COLUMN chat_environment_id TEXT`;
  }
  if (!columns.has("chat_computer")) {
    yield* sql`ALTER TABLE vibe_merge_waits ADD COLUMN chat_computer TEXT`;
  }
  if (!columns.has("until_at")) {
    yield* sql`ALTER TABLE vibe_merge_waits ADD COLUMN until_at TEXT`;
  }
  if (!columns.has("latest_at")) {
    yield* sql`ALTER TABLE vibe_merge_waits ADD COLUMN latest_at TEXT`;
  }
  if (!columns.has("set_by_json")) {
    yield* sql`ALTER TABLE vibe_merge_waits ADD COLUMN set_by_json TEXT`;
  }
  if (!columns.has("criteria_json")) {
    yield* sql`ALTER TABLE vibe_merge_waits ADD COLUMN criteria_json TEXT`;
  }
  // How a wait ended where `resolution`, whose CHECK is fixed, has no word for it.
  if (!columns.has("outcome")) {
    yield* sql`ALTER TABLE vibe_merge_waits ADD COLUMN outcome TEXT`;
  }

  // A wait for a chat or a time outlives a move back to the queue, such as a board pause.
  // A Builder's wait for another ticket still ends there, and its resume note says to set it again.
  yield* sql`DROP TRIGGER IF EXISTS vibe_merge_wait_item_leave`;
  yield* sql`
    CREATE TRIGGER vibe_merge_wait_item_leave AFTER UPDATE ON vibe_items
    WHEN NEW.status <> 'waiting-merge' AND NEW.status IS NOT OLD.status
    BEGIN
      DELETE FROM vibe_merge_waits
      WHERE item_id = OLD.item_id AND (NEW.status <> 'queued' OR kind = 'item');
    END
  `;

  // Messages other chats sent a Builder while its ticket waited. The ticket's next Builder prompt
  // carries them, and `carried_by` names it, so each arrives once whatever a restart cuts short.
  yield* sql`
    CREATE TABLE IF NOT EXISTS vibe_held_messages (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      message_id TEXT NOT NULL UNIQUE,
      item_id TEXT NOT NULL,
      sender_thread_id TEXT NOT NULL,
      sender_title TEXT,
      text TEXT NOT NULL,
      waited_for TEXT NOT NULL,
      created_at TEXT NOT NULL,
      carried_by TEXT,
      carried_thread_id TEXT
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS vibe_held_messages_item ON vibe_held_messages(item_id, seq)
  `;
  yield* sql`
    CREATE TRIGGER IF NOT EXISTS vibe_held_messages_item_delete AFTER DELETE ON vibe_items
    BEGIN
      DELETE FROM vibe_held_messages WHERE item_id = OLD.item_id;
    END
  `;
});
