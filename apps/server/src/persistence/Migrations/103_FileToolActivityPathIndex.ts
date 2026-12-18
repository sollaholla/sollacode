import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Adds a compact FTS5 trigram index (`projection_thread_file_tool_fts`) over
 * only file-tool path metadata in `projection_thread_activities` (skipping
 * non-tool rows, shell command executions, web searches, and large tool
 * outputs). This eliminates synchronous full-table activity scans when
 * `/api/view/*` verifies whether an outside-workspace file was referenced by
 * a file tool.
 */
const EXTRACTED_FILE_TOOL_PATHS_SQL = (prefix: string) => `
  CASE
    WHEN ${prefix}kind IN ('tool.started', 'tool.updated', 'tool.completed')
      AND json_valid(${prefix}payload_json)
      AND COALESCE(json_extract(${prefix}payload_json, '$.itemType'), '') NOT IN (
        'command_execution',
        'collab_agent_tool_call',
        'web_search'
      )
    THEN TRIM(
      COALESCE(substr(json_extract(${prefix}payload_json, '$.path'), 1, 1024), '') || ' ' ||
      COALESCE(substr(json_extract(${prefix}payload_json, '$.filePath'), 1, 1024), '') || ' ' ||
      COALESCE(substr(json_extract(${prefix}payload_json, '$.file_path'), 1, 1024), '') || ' ' ||
      COALESCE(substr(json_extract(${prefix}payload_json, '$.savedPath'), 1, 1024), '') || ' ' ||
      COALESCE(substr(json_extract(${prefix}payload_json, '$.saved_path'), 1, 1024), '') || ' ' ||
      COALESCE(substr(json_extract(${prefix}payload_json, '$.absolutePath'), 1, 1024), '') || ' ' ||
      COALESCE(substr(json_extract(${prefix}payload_json, '$.absolute_path'), 1, 1024), '') || ' ' ||
      COALESCE(substr(json_extract(${prefix}payload_json, '$.detail'), 1, 2048), '') || ' ' ||
      COALESCE(substr(json_extract(${prefix}payload_json, '$.input'), 1, 2048), '') || ' ' ||
      COALESCE(substr(json_extract(${prefix}payload_json, '$.arguments'), 1, 2048), '') || ' ' ||
      COALESCE(substr(json_extract(${prefix}payload_json, '$.data.path'), 1, 1024), '') || ' ' ||
      COALESCE(substr(json_extract(${prefix}payload_json, '$.data.filePath'), 1, 1024), '') || ' ' ||
      COALESCE(substr(json_extract(${prefix}payload_json, '$.data.file_path'), 1, 1024), '') || ' ' ||
      COALESCE(substr(json_extract(${prefix}payload_json, '$.data.savedPath'), 1, 1024), '') || ' ' ||
      COALESCE(substr(json_extract(${prefix}payload_json, '$.data.saved_path'), 1, 1024), '') || ' ' ||
      COALESCE(substr(json_extract(${prefix}payload_json, '$.data.absolutePath'), 1, 1024), '') || ' ' ||
      COALESCE(substr(json_extract(${prefix}payload_json, '$.data.absolute_path'), 1, 1024), '') || ' ' ||
      COALESCE(substr(json_extract(${prefix}payload_json, '$.data.params'), 1, 1024), '') || ' ' ||
      COALESCE(substr(json_extract(${prefix}payload_json, '$.data.rawInput'), 1, 2048), '') || ' ' ||
      COALESCE(substr(json_extract(${prefix}payload_json, '$.data.item'), 1, 2048), '')
    )
    ELSE ''
  END
`;

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE VIRTUAL TABLE IF NOT EXISTS projection_thread_file_tool_fts
    USING fts5(
      paths,
      tokenize='trigram'
    )
  `;

  yield* sql.unsafe(`
    CREATE TRIGGER IF NOT EXISTS trg_projection_thread_file_tool_fts_ai
    AFTER INSERT ON projection_thread_activities
    WHEN new.kind IN ('tool.started', 'tool.updated', 'tool.completed')
      AND length(${EXTRACTED_FILE_TOOL_PATHS_SQL("new.")}) > 0
    BEGIN
      INSERT INTO projection_thread_file_tool_fts(rowid, paths)
      VALUES (new.rowid, ${EXTRACTED_FILE_TOOL_PATHS_SQL("new.")});
    END
  `);

  yield* sql`
    CREATE TRIGGER IF NOT EXISTS trg_projection_thread_file_tool_fts_ad
    AFTER DELETE ON projection_thread_activities
    BEGIN
      DELETE FROM projection_thread_file_tool_fts WHERE rowid = old.rowid;
    END
  `;

  yield* sql.unsafe(`
    CREATE TRIGGER IF NOT EXISTS trg_projection_thread_file_tool_fts_au
    AFTER UPDATE OF kind, payload_json ON projection_thread_activities
    BEGIN
      DELETE FROM projection_thread_file_tool_fts WHERE rowid = old.rowid;
      INSERT INTO projection_thread_file_tool_fts(rowid, paths)
      SELECT new.rowid, ${EXTRACTED_FILE_TOOL_PATHS_SQL("new.")}
      WHERE new.kind IN ('tool.started', 'tool.updated', 'tool.completed')
        AND length(${EXTRACTED_FILE_TOOL_PATHS_SQL("new.")}) > 0;
    END
  `);

  yield* sql`DELETE FROM projection_thread_file_tool_fts`;

  yield* sql.unsafe(`
    INSERT INTO projection_thread_file_tool_fts(rowid, paths)
    SELECT rowid, ${EXTRACTED_FILE_TOOL_PATHS_SQL("")}
    FROM projection_thread_activities
    WHERE kind IN ('tool.started', 'tool.updated', 'tool.completed')
      AND length(${EXTRACTED_FILE_TOOL_PATHS_SQL("")}) > 0
  `);
});
