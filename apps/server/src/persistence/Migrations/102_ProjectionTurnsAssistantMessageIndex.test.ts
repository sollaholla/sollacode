import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import * as NodeSqliteClient from "../NodeSqliteClient.ts";

const layer = it.layer(Layer.mergeAll(NodeSqliteClient.layerMemory()));

layer("102_ProjectionTurnsAssistantMessageIndex", (it) => {
  it.effect(
    "creates a partial index on projection_turns(assistant_message_id) used by searchThreads",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations();

        const indexes = yield* sql<{ readonly name: string; readonly partial: number }>`
        PRAGMA index_list(projection_turns)
      `;
        const target = indexes.find(
          (index) => index.name === "idx_projection_turns_assistant_message_id",
        );
        assert.ok(target !== undefined);
        assert.strictEqual(target.partial, 1);

        const plan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT assistant_message_id
        FROM projection_turns
        WHERE assistant_message_id IS NOT NULL
      `;
        assert.ok(
          plan.some((row) => row.detail.includes("idx_projection_turns_assistant_message_id")),
        );
      }),
  );
});
