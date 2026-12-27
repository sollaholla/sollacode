import { ProjectId, VibeItemId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { makeVibeStoreLayer } from "../Layers/VibeStore.ts";
import { runMigrations } from "../Migrations.ts";
import * as NodeSqliteClient from "../NodeSqliteClient.ts";
import { VibeStore } from "../Services/VibeStore.ts";

it.layer(
  makeVibeStoreLayer({ runtimeEpoch: "epoch" }).pipe(
    Layer.provideMerge(NodeSqliteClient.layerMemory()),
  ),
)("182_VibeSkipReview", (it) => {
  it.effect(
    "leaves existing tickets off, runs twice idempotently, and omits skipReview when off",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 181 });
        const now = "2026-12-27T08:00:00.000Z";
        const projectId = ProjectId.make("project");
        yield* sql`INSERT INTO vibe_boards (project_id,status,max_concurrent_agents,target_grade,max_review_rounds,created_at,updated_at)
        VALUES (${projectId},'running',1,'A',6,${now},${now})`;
        for (const [index, itemId] of ["a", "b"].entries()) {
          yield* sql`INSERT INTO vibe_items (item_id,project_id,title,description,status,position,review_round_limit,created_at,updated_at)
          VALUES (${itemId},${projectId},'Ticket','','queued',${index},4,${now},${now})`;
        }

        yield* runMigrations();
        yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id >= 182`;
        yield* runMigrations();

        const store = yield* VibeStore;
        const a = VibeItemId.make("a");
        const b = VibeItemId.make("b");
        const read = (itemId: VibeItemId) => Effect.map(store.getItem(itemId), Option.getOrThrow);

        assert.notProperty(yield* read(a), "skipReview");
        assert.notProperty(yield* read(b), "skipReview");

        yield* store.saveItem({ ...(yield* read(b)), skipReview: true });
        assert.isTrue((yield* read(b)).skipReview);
        assert.notProperty(yield* read(a), "skipReview");

        // Turning skipReview off omits the property again on read.
        yield* store.saveItem({ ...(yield* read(b)), skipReview: false });
        assert.notProperty(yield* read(b), "skipReview");

        // Inserting a new item with skipReview: true persists cleanly.
        const c = VibeItemId.make("c");
        const template = yield* read(a);
        yield* store.insertItem({
          ...template,
          itemId: c,
          position: 2,
          skipReview: true,
        });
        assert.isTrue((yield* read(c)).skipReview);
      }),
  );
});
