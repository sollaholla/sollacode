import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { runMigrations } from "../Migrations.ts";
import * as NodeSqliteClient from "../NodeSqliteClient.ts";

it.layer(NodeSqliteClient.layerMemory())("133_VibeDeployQueuePolicy", (it) => {
  it.effect(
    "preserves approvals, deploy order, success and archived attempts with legacy defaults",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 132 });
        const now = "2026-12-01T00:00:00Z";
        yield* sql`INSERT INTO vibe_boards (project_id,status,max_concurrent_agents,target_grade,max_review_rounds,created_at,updated_at)
        VALUES ('project','running',1,'A',6,${now},${now})`;
        yield* sql`INSERT INTO vibe_releases (release_id,project_id,status,created_at,deploy_status,deploy_execution_json,deploy_attempt_order,ever_deployed)
        VALUES ('release','project','shipped',${now},'queued','{}',7,1)`;
        yield* sql`INSERT INTO vibe_deploy_attempts (release_id,deploy_status) VALUES ('release','succeeded')`;
        yield* runMigrations({ toMigrationInclusive: 133 });
        const rows =
          yield* sql`SELECT deploy_queue_policy,auto_deploy_settle_minutes,deploy_not_before,
        r.deployed_commit,carried_by,a.deployed_commit AS archived,deploy_execution_json,deploy_attempt_order,ever_deployed,
        r.deploy_status,a.deploy_status AS previous FROM vibe_boards JOIN vibe_releases r USING(project_id)
        JOIN vibe_deploy_attempts a USING(release_id)`;
        assert.deepStrictEqual(
          rows.map((row) => ({ ...row })),
          [
            {
              deploy_queue_policy: "every",
              auto_deploy_settle_minutes: 0,
              deploy_not_before: null,
              deployed_commit: null,
              carried_by: null,
              archived: null,
              deploy_execution_json: "{}",
              deploy_attempt_order: 7,
              ever_deployed: 1,
              deploy_status: "queued",
              previous: "succeeded",
            },
          ],
        );
      }),
  );
});
