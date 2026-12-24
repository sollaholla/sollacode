import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { runMigrations } from "../Migrations.ts";
import * as NodeSqliteClient from "../NodeSqliteClient.ts";

it.layer(NodeSqliteClient.layerMemory())("172_VibeReviewOpenQuestion", (it) => {
  it.effect("keeps existing reviews, and spares only a Reviewer's reply to its late question", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 171 });
      const now = "2026-12-24T00:00:00.500Z";
      yield* sql`INSERT INTO vibe_boards (project_id,status,max_concurrent_agents,target_grade,max_review_rounds,created_at,updated_at)
        VALUES ('project','running',1,'A',6,${now},${now})`;
      yield* sql`INSERT INTO vibe_items (item_id,project_id,title,description,status,position,worker_thread_id,review_round_limit,created_at,updated_at)
        VALUES ('a','project','Icons','','reviewing',1,'vibe-item:a',4,${now},${now})`;
      yield* sql`INSERT INTO vibe_reviews (review_id,item_id,round,reviewer_thread_id,status,target_grade,grades_json,prompt_message_id,created_at)
        VALUES ('r','a',1,'vibe-review:a','running','A','[]','prompt',${now})`;
      yield* runMigrations({ toMigrationInclusive: 172 });
      const reviews = yield* sql`SELECT graded_at, question_left_open_at FROM vibe_reviews`;
      assert.deepStrictEqual(
        reviews.map((review) => ({ ...review })),
        [{ graded_at: null, question_left_open_at: null }],
      );

      const leftOpenAt = Date.parse(now);
      yield* sql`UPDATE vibe_reviews SET question_left_open_at=${now}`;
      for (const [token, thread, started] of [
        ["builder", "vibe-item:a", leftOpenAt + 1],
        ["review", "vibe-review:a", leftOpenAt - 1],
        ["reply", "vibe-review:a", leftOpenAt],
      ] as const)
        yield* sql`INSERT INTO vibe_process_sessions (token,epoch,thread_id,item_id,worktree,started)
          VALUES (${token},'epoch',${thread},'a','/work',${started})`;
      yield* sql`UPDATE vibe_items SET status='merging' WHERE item_id='a'`;
      const stopping = yield* sql<{ token: string }>`
        SELECT token FROM vibe_process_sessions WHERE stopping=1 ORDER BY token`;
      assert.deepStrictEqual(
        stopping.map(({ token }) => token),
        ["builder", "review"],
      );
    }),
  );
});
