import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { runMigrations } from "../Migrations.ts";
import * as NodeSqliteClient from "../NodeSqliteClient.ts";

it.layer(NodeSqliteClient.layerMemory())("136_VibePreInstallDrain", (it) => {
  it.effect("keeps releases and archived attempts, with no drain recorded", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 135 });
      const now = "2026-12-14T00:00:00Z";
      yield* sql`INSERT INTO vibe_boards (project_id,status,max_concurrent_agents,target_grade,max_review_rounds,created_at,updated_at)
        VALUES ('project','running',1,'A',6,${now},${now})`;
      yield* sql`INSERT INTO vibe_releases (release_id,project_id,status,created_at,deploy_status,deploy_summary)
        VALUES ('release','project','shipped',${now},'queued','Earlier')`;
      yield* sql`INSERT INTO vibe_deploy_attempts (release_id,deploy_status) VALUES ('release','failed')`;
      yield* runMigrations({ toMigrationInclusive: 136 });
      const rows =
        yield* sql`SELECT r.deploy_status, r.deploy_summary, r.deploy_drain_json AS current,
        a.deploy_status AS previous, a.deploy_drain_json AS archived
        FROM vibe_releases r JOIN vibe_deploy_attempts a USING(release_id)`;
      assert.deepStrictEqual(
        rows.map((row) => ({ ...row })),
        [
          {
            deploy_status: "queued",
            deploy_summary: "Earlier",
            current: null,
            previous: "failed",
            archived: null,
          },
        ],
      );
      yield* sql`INSERT INTO vibe_deploy_drains (project_id, started_at) VALUES ('project', ${now})`;
      const duplicate = yield* sql`INSERT INTO vibe_deploy_drains (project_id, started_at)
        VALUES ('project', '2026-12-14T01:00:00Z')`.pipe(Effect.result);
      assert.strictEqual(duplicate._tag, "Failure", "one open drain per project");
      const oversized =
        yield* sql`UPDATE vibe_releases SET deploy_drain_json = ${"x".repeat(65537)}`.pipe(
          Effect.result,
        );
      assert.strictEqual(oversized._tag, "Failure");
    }),
  );
});
