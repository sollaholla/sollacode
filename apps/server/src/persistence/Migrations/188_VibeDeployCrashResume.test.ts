import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import * as NodeSqliteClient from "../NodeSqliteClient.ts";
import Migration0188 from "./188_VibeDeployCrashResume.ts";

it.layer(NodeSqliteClient.layerMemory())("188_VibeDeployCrashResume", (it) => {
  it.effect("gives existing deploys an unused crash-resume budget, and can run twice", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const crashColumns = sql<{ readonly name: string }>`
        SELECT name FROM pragma_table_info('vibe_releases')
        WHERE name LIKE 'deploy_crash_%' ORDER BY name
      `.pipe(Effect.map((rows) => rows.map((row) => row.name)));

      yield* runMigrations({ toMigrationInclusive: 187 });
      assert.deepStrictEqual(yield* crashColumns, []);
      yield* sql`
        INSERT INTO vibe_releases
          (release_id, project_id, base_branch, status, auto_approved, item_ids_json,
           item_titles_json, landed_commits_json, created_at, deploy_status)
        VALUES ('release-1', 'project-1', 'main', 'shipped', 0, '[]', '[]', '[]',
          '2026-12-29T09:00:00.000Z', 'running')
      `;

      yield* runMigrations({ toMigrationInclusive: 188 });
      yield* Migration0188;
      assert.deepStrictEqual(yield* crashColumns, [
        "deploy_crash_resumed_at",
        "deploy_crash_resumes",
      ]);
      assert.deepStrictEqual(
        yield* sql`
          SELECT deploy_status AS status, deploy_crash_resumes AS resumes,
            deploy_crash_resumed_at AS "resumedAt"
          FROM vibe_releases
        `,
        [{ status: "running", resumes: 0, resumedAt: null }],
      );
    }),
  );
});
