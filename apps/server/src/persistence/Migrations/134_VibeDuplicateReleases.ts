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
  queued: Schema.Number,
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
  const projects = yield* sql<{ project_id: string }>`
    SELECT DISTINCT project_id FROM vibe_releases WHERE status = 'shipped' AND deploy_status = 'queued'`;
  for (const project of projects) {
    const newest = new Map<string, VibeReleaseId>();
    const rows = yield* sql`
      SELECT release_id AS "releaseId", workspace_root AS "workspaceRoot", base_branch AS "baseBranch",
        item_ids_json AS "itemIds", landed_commits_json AS commits, member_outcomes_json AS outcomes,
        deploy_status IS 'queued' AS queued
      FROM vibe_releases WHERE project_id = ${project.project_id} AND status = 'shipped'
        AND length(CAST(item_ids_json AS BLOB)) BETWEEN 3 AND 131072
        AND length(CAST(landed_commits_json AS BLOB)) BETWEEN 3 AND 65536
        AND length(CAST(member_outcomes_json AS BLOB)) BETWEEN 2 AND 262144
      ORDER BY COALESCE(shipped_at, created_at) DESC, created_at DESC, release_id DESC`;
    for (const raw of rows) {
      const decoded = decode(raw);
      if (Option.isNone(decoded)) continue;
      const row = decoded.value;
      if (row.releaseId !== raw.releaseId) continue;
      const key = landingKey(row);
      if (!key) continue;
      const twin = newest.get(key);
      if (!twin) newest.set(key, row.releaseId);
      else if (row.queued) {
        yield* sql`UPDATE vibe_releases SET duplicate_of = ${twin}, deploy_status = NULL,
          deploy_not_before = NULL, deploy_execution_json = NULL
          WHERE release_id = ${row.releaseId} AND project_id = ${project.project_id} AND deploy_status = 'queued'`;
      }
    }
  }
});
