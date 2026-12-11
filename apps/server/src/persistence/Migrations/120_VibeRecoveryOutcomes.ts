import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE vibe_pending_interrupts ADD COLUMN next_attempt_at TEXT`;
  yield* sql`ALTER TABLE vibe_pending_interrupts ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0`;
  yield* sql`ALTER TABLE vibe_pending_interrupts ADD COLUMN failed INTEGER NOT NULL DEFAULT 0`;
  yield* sql`ALTER TABLE vibe_pending_interrupts ADD COLUMN failed_epoch TEXT`;
  yield* sql`CREATE UNIQUE INDEX idx_vibe_interrupts_command ON vibe_pending_interrupts(command_id)`;
  yield* sql`CREATE INDEX idx_vibe_interrupts_due ON vibe_pending_interrupts(next_attempt_at)`;
  yield* sql`
    CREATE TABLE vibe_deploy_holds (
      release_id TEXT PRIMARY KEY REFERENCES vibe_releases(release_id) ON DELETE CASCADE,
      item_id TEXT NOT NULL REFERENCES vibe_items(item_id) ON DELETE CASCADE
    )
  `;
  yield* sql`CREATE INDEX idx_vibe_deploy_holds_item ON vibe_deploy_holds(item_id)`;
  yield* sql`
    INSERT OR IGNORE INTO vibe_deploy_holds (release_id, item_id)
    SELECT release.release_id, item.item_id
    FROM vibe_items AS item
    JOIN vibe_releases AS release ON release.project_id = item.project_id
      AND release.release_id = json_extract(item.deploy_recovery_json, '$.releaseId')
    WHERE item.merge_priority = 1 AND item.status <> 'done'
    ORDER BY
      CASE WHEN json_extract(item.deploy_recovery_json, '$.capacityHold') = 1 THEN 1 ELSE 0 END,
      item.updated_at DESC,
      item.item_id ASC
  `;
  yield* sql`
    INSERT OR IGNORE INTO vibe_deploy_holds (release_id, item_id)
    SELECT release.release_id, item.item_id
    FROM vibe_items AS item
    JOIN vibe_releases AS release ON release.project_id = item.project_id
    WHERE item.merge_priority = 1 AND item.status <> 'done'
      AND json_extract(item.deploy_recovery_json, '$.capacityHold') = 1
      AND release.deploy_status IN ('failed', 'queued', 'running')
      AND release.deploy_completed_at >= item.created_at
  `;
});
