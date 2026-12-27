import { IsoDateTime, ProjectId, VibeItemId } from "@t3tools/contracts";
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
)("183_VibePreemptedResume", (it) => {
  it.effect(
    "adds preempted_at idempotently, filters onlyPreempted queued items, and clears on status change or board clear",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 182 });
        const now = IsoDateTime.make("2026-12-27T12:00:00.000Z");
        const projectId = ProjectId.make("project");
        yield* sql`INSERT INTO vibe_boards (project_id,status,max_concurrent_agents,target_grade,max_review_rounds,created_at,updated_at)
        VALUES (${projectId},'running',2,'A',6,${now},${now})`;
        for (const [index, itemId] of ["a", "b"].entries()) {
          yield* sql`INSERT INTO vibe_items (item_id,project_id,title,description,status,position,review_round_limit,created_at,updated_at)
          VALUES (${itemId},${projectId},'Ticket','','queued',${index},4,${now},${now})`;
        }

        yield* runMigrations();
        yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id >= 183`;
        yield* runMigrations();

        const store = yield* VibeStore;
        const a = VibeItemId.make("a");
        const b = VibeItemId.make("b");
        const read = (itemId: VibeItemId) => Effect.map(store.getItem(itemId), Option.getOrThrow);

        assert.notProperty(yield* read(a), "preemptedAt");
        assert.notProperty(yield* read(b), "preemptedAt");
        assert.isNull(
          yield* store.nextQueuedItemId(projectId, now, undefined, { onlyPreempted: true }),
        );

        yield* store.saveItem({ ...(yield* read(b)), preemptedAt: now });
        assert.strictEqual((yield* read(b)).preemptedAt, now);
        assert.notProperty(yield* read(a), "preemptedAt");
        assert.strictEqual(
          yield* store.nextQueuedItemId(projectId, now, undefined, { onlyPreempted: true }),
          b,
        );
        // Normal lookup still sees queued item a ahead by position.
        assert.strictEqual(yield* store.nextQueuedItemId(projectId, now), a);

        // Transitioning out of queued automatically drops preemptedAt.
        yield* store.saveItem({ ...(yield* read(b)), status: "working" });
        assert.notProperty(yield* read(b), "preemptedAt");

        // Inserting a queued item with preemptedAt persists it, and board clear drops it.
        const c = VibeItemId.make("c");
        const template = yield* read(a);
        yield* store.insertItem({
          ...template,
          itemId: c,
          position: 2,
          preemptedAt: now,
        });
        assert.strictEqual((yield* read(c)).preemptedAt, now);
        yield* store.clearProjectPreemptedResume(projectId);
        assert.notProperty(yield* read(c), "preemptedAt");
        assert.isNull(
          yield* store.nextQueuedItemId(projectId, now, undefined, { onlyPreempted: true }),
        );
      }),
  );
});
