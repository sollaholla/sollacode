import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Adds separate Advisor and Reviewer model selections on Vibe boards and
 * persists active Advisor consultation state on Vibe items.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const boardColumns = yield* sql<{ readonly name: string }>`PRAGMA table_info(vibe_boards)`;
  const boardColumnNames = new Set(boardColumns.map((column) => column.name));
  if (!boardColumnNames.has("advisor_model_selection_json")) {
    yield* sql`ALTER TABLE vibe_boards ADD COLUMN advisor_model_selection_json TEXT`;
  }
  if (!boardColumnNames.has("reviewer_model_selection_json")) {
    yield* sql`ALTER TABLE vibe_boards ADD COLUMN reviewer_model_selection_json TEXT`;
  }

  const itemColumns = yield* sql<{ readonly name: string }>`PRAGMA table_info(vibe_items)`;
  const itemColumnNames = new Set(itemColumns.map((column) => column.name));
  if (!itemColumnNames.has("advisor_thread_id")) {
    yield* sql`ALTER TABLE vibe_items ADD COLUMN advisor_thread_id TEXT`;
  }
  if (!itemColumnNames.has("advisor_prompt_message_id")) {
    yield* sql`ALTER TABLE vibe_items ADD COLUMN advisor_prompt_message_id TEXT`;
  }
  if (!itemColumnNames.has("advisor_prompt_dispatched_at")) {
    yield* sql`ALTER TABLE vibe_items ADD COLUMN advisor_prompt_dispatched_at TEXT`;
  }
  if (!itemColumnNames.has("advisor_prompt_attempts")) {
    yield* sql`ALTER TABLE vibe_items ADD COLUMN advisor_prompt_attempts INTEGER NOT NULL DEFAULT 0`;
  }
  if (!itemColumnNames.has("advisor_reason")) {
    yield* sql`ALTER TABLE vibe_items ADD COLUMN advisor_reason TEXT`;
  }
});
