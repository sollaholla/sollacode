import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { runMigrations } from "../Migrations.ts";
import * as NodeSqliteClient from "../NodeSqliteClient.ts";
import { readProjectWorktreeFolders } from "../ProjectWorktreeFolders.ts";

it.layer(NodeSqliteClient.layerMemory())("170_VibeBackupWorktrees", (it) => {
  it.effect("lets every existing board keep using the backup, and lists recorded folders", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 169 });
      const now = "2026-12-23T00:00:00Z";
      yield* sql`INSERT INTO vibe_boards (project_id,status,max_concurrent_agents,target_grade,max_review_rounds,created_at,updated_at)
        VALUES ('project','running',1,'A',6,${now},${now})`;
      yield* runMigrations({ toMigrationInclusive: 170 });
      const boards = yield* sql<{ readonly use: number }>`
        SELECT use_backup_worktrees AS use FROM vibe_boards`;
      assert.deepStrictEqual(
        boards.map((board) => board.use),
        [1],
      );
      yield* sql`INSERT INTO vibe_backup_worktree_folders (path, added_at)
        VALUES ('/backup/worktrees', ${now})`;
      assert.deepStrictEqual(yield* readProjectWorktreeFolders(sql), [
        { worktreesDir: null, formerWorktreesDirs: ["/backup/worktrees"] },
      ]);
    }),
  );
});
