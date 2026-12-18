import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Vibe boards: a project's agentic kanban board.
 *
 * One board per project, its items, the progress notes agents leave on them,
 * and every review round. Items and their notes and reviews cascade with the
 * board; a board itself is kept when its project is removed so re-adding the
 * folder does not lose it (the scheduler skips boards with no live project).
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS vibe_boards (
      project_id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      max_concurrent_agents INTEGER NOT NULL,
      target_grade TEXT NOT NULL,
      max_review_rounds INTEGER NOT NULL,
      model_selection_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS vibe_items (
      item_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      status TEXT NOT NULL,
      position REAL NOT NULL,
      worker_thread_id TEXT,
      workspace_kind TEXT,
      branch TEXT,
      base_branch TEXT,
      worktree_path TEXT,
      review_round INTEGER NOT NULL DEFAULT 0,
      review_round_limit INTEGER NOT NULL,
      active_review_id TEXT,
      prompt_seq INTEGER NOT NULL DEFAULT 0,
      prompt_text TEXT,
      prompt_message_id TEXT,
      prompt_dispatched_at TEXT,
      prompt_attempts INTEGER NOT NULL DEFAULT 0,
      resume_note TEXT,
      submitted_summary TEXT,
      submitted_at TEXT,
      attention_kind TEXT,
      attention_message TEXT,
      attention_at TEXT,
      merged_commit TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      started_at TEXT,
      completed_at TEXT,
      FOREIGN KEY (project_id) REFERENCES vibe_boards(project_id) ON DELETE CASCADE
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_vibe_items_project_status_position
    ON vibe_items(project_id, status, position)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_vibe_items_status
    ON vibe_items(status)
  `;
  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_vibe_items_worker_thread
    ON vibe_items(worker_thread_id)
    WHERE worker_thread_id IS NOT NULL
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS vibe_item_notes (
      note_id TEXT PRIMARY KEY,
      item_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      text TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (item_id) REFERENCES vibe_items(item_id) ON DELETE CASCADE
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_vibe_item_notes_item_created
    ON vibe_item_notes(item_id, created_at)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS vibe_reviews (
      review_id TEXT PRIMARY KEY,
      item_id TEXT NOT NULL,
      round INTEGER NOT NULL,
      reviewer_thread_id TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL,
      target_grade TEXT NOT NULL,
      grades_json TEXT NOT NULL,
      summary TEXT,
      workspace_fingerprint TEXT,
      prompt_message_id TEXT NOT NULL,
      prompt_dispatched_at TEXT,
      prompt_attempts INTEGER NOT NULL DEFAULT 0,
      nudged_at TEXT,
      created_at TEXT NOT NULL,
      completed_at TEXT,
      FOREIGN KEY (item_id) REFERENCES vibe_items(item_id) ON DELETE CASCADE
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_vibe_reviews_item_round
    ON vibe_reviews(item_id, round)
  `;
});
