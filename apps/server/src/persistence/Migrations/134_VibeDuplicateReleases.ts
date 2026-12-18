import {
  VibeDeployedCommit,
  VibeItemId,
  VibeReleaseId,
  VibeReleaseMemberOutcome,
} from "@t3tools/contracts";
import { vibeReleaseDeployScopeKey } from "@t3tools/shared/vibe";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";

const Landing = Schema.Struct({
  releaseId: VibeReleaseId,
  workspaceRoot: Schema.NullOr(Schema.String),
  baseBranch: Schema.NullOr(Schema.String),
  itemIds: Schema.fromJsonString(Schema.Array(VibeItemId)),
  commits: Schema.fromJsonString(Schema.Array(VibeDeployedCommit)),
  outcomes: Schema.fromJsonString(Schema.Array(VibeReleaseMemberOutcome)),
});
const decode = Schema.decodeUnknownOption(Landing);

// Match the complete landed membership. Two independent items can fast-forward
// to the same SHA, and a standalone deployment has no item provenance.
function landingKey(row: typeof Landing.Type) {
  const ids = new Set(row.itemIds);
  const commits = new Set(row.commits);
  if (!ids.size || !commits.size || ids.size !== row.itemIds.length) return null;
  const pairs = new Map<string, string>();
  if (!row.outcomes.length && ids.size === 1 && commits.size === 1) {
    pairs.set(row.itemIds[0]!, row.commits[0]!);
  } else {
    for (const outcome of row.outcomes) {
      if (!ids.delete(outcome.itemId)) return null;
      if (outcome.status === "landed") {
        if (!commits.has(outcome.commit)) return null;
        pairs.set(outcome.itemId, outcome.commit);
      }
    }
    if (ids.size || new Set(pairs.values()).size !== commits.size) return null;
  }
  return JSON.stringify([
    vibeReleaseDeployScopeKey(row),
    [...pairs].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  ]);
}

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE vibe_items ADD COLUMN accepted_release_id TEXT`;
  yield* sql`ALTER TABLE vibe_releases ADD COLUMN duplicate_of TEXT`;
  // Keep ordering and grouping in SQLite. Only one page of bounded provenance
  // JSON crosses into the server, even when old attempts prevent pruning.
  yield* sql`CREATE TEMP TABLE vibe_landing_order (
    seq INTEGER PRIMARY KEY, project_id TEXT NOT NULL, release_id TEXT NOT NULL, landing TEXT
  )`;
  yield* sql`INSERT INTO vibe_landing_order (project_id,release_id)
    SELECT project_id,release_id FROM vibe_releases
    WHERE status = 'shipped' AND project_id IN (
      SELECT project_id FROM vibe_releases WHERE status = 'shipped' AND deploy_status = 'queued'
    )
    AND length(CAST(release_id AS BLOB)) BETWEEN 1 AND 512
    ORDER BY COALESCE(shipped_at, created_at) DESC, created_at DESC, release_id DESC`;
  let cursor = 0;
  while (true) {
    const rows = yield* sql<{ seq: number; releaseId: string }>`
      SELECT o.seq, r.release_id AS "releaseId", workspace_root AS "workspaceRoot", base_branch AS "baseBranch",
        item_ids_json AS "itemIds", landed_commits_json AS commits, member_outcomes_json AS outcomes
      FROM vibe_landing_order o JOIN vibe_releases r ON r.release_id = o.release_id
      WHERE o.seq > ${cursor}
        AND (workspace_root IS NULL OR length(CAST(workspace_root AS BLOB)) <= 32768)
        AND (base_branch IS NULL OR length(CAST(base_branch AS BLOB)) <= 4096)
        AND length(CAST(item_ids_json AS BLOB)) BETWEEN 3 AND 131072
        AND length(CAST(landed_commits_json AS BLOB)) BETWEEN 3 AND 65536
        AND length(CAST(member_outcomes_json AS BLOB)) BETWEEN 2 AND 262144
      ORDER BY o.seq LIMIT 16`;
    if (!rows.length) break;
    for (const raw of rows) {
      cursor = raw.seq;
      const decoded = decode(raw);
      if (Option.isNone(decoded) || decoded.value.releaseId !== raw.releaseId) continue;
      const key = landingKey(decoded.value);
      if (key) yield* sql`UPDATE vibe_landing_order SET landing = ${key} WHERE seq = ${cursor}`;
    }
  }
  yield* sql`UPDATE vibe_releases AS r SET duplicate_of = twins.newest, deploy_status = NULL,
      deploy_not_before = NULL, deploy_execution_json = NULL
    FROM (
      SELECT release_id, first_value(release_id) OVER (
        PARTITION BY project_id, landing ORDER BY seq
      ) AS newest
      FROM vibe_landing_order WHERE landing IS NOT NULL
    ) AS twins
    WHERE r.release_id = twins.release_id AND r.release_id <> twins.newest AND r.deploy_status = 'queued'`;
  yield* sql`DROP TABLE temp.vibe_landing_order`;
  yield* sql`CREATE INDEX idx_vibe_releases_duplicate_of ON vibe_releases(project_id, duplicate_of)
    WHERE duplicate_of IS NOT NULL`;
});
