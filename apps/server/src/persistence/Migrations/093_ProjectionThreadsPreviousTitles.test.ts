import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";

const decodeStringArrayJson = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);

import { runMigrations } from "../Migrations.ts";
import * as NodeSqliteClient from "../NodeSqliteClient.ts";

const layer = it.layer(NodeSqliteClient.layerMemory());

layer("093_ProjectionThreadsPreviousTitles", (it) => {
  it.effect("adds previous_titles_json and backfills historical renames from events", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 92 });

      yield* sql`
        INSERT INTO projection_projects (
          project_id, title, workspace_root, scripts_json, created_at, updated_at
        ) VALUES (
          'project-1', 'Acme', '/tmp/acme', '[]', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
        )
      `;
      yield* sql`
        INSERT INTO projection_threads (
          thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode,
          created_at, updated_at
        ) VALUES (
          'thread-renamed', 'project-1', 'Final Alias', '{"provider":"codex","model":"gpt-5.4"}',
          'full-access', 'default', '2026-01-01T00:00:00.000Z', '2026-01-01T00:03:00.000Z'
        )
      `;
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, occurred_at, command_id,
          causation_event_id, correlation_id, actor_kind, event_type, payload_json, metadata_json
        ) VALUES
          ('ev-1', 'thread', 'thread-renamed', 1, '2026-01-01T00:00:00.000Z', 'cmd-1', NULL, NULL,
           'client', 'thread.created', '{"threadId":"thread-renamed","title":"Original Name"}', '{}'),
          ('ev-2', 'thread', 'thread-renamed', 2, '2026-01-01T00:01:00.000Z', 'cmd-2', NULL, NULL,
           'client', 'thread.meta-updated', '{"threadId":"thread-renamed","title":"Second Alias"}', '{}'),
          ('ev-3', 'thread', 'thread-renamed', 3, '2026-01-01T00:02:00.000Z', 'cmd-3', NULL, NULL,
           'client', 'thread.meta-updated', '{"threadId":"thread-renamed","title":"Third Alias"}', '{}'),
          ('ev-4', 'thread', 'thread-renamed', 4, '2026-01-01T00:03:00.000Z', 'cmd-4', NULL, NULL,
           'client', 'thread.meta-updated', '{"threadId":"thread-renamed","title":"Final Alias"}', '{}')
      `;

      yield* runMigrations({ toMigrationInclusive: 93 });

      const rows = yield* sql<{ readonly previousTitlesJson: string }>`
        SELECT previous_titles_json AS "previousTitlesJson"
        FROM projection_threads
        WHERE thread_id = 'thread-renamed'
      `;
      assert.deepStrictEqual(decodeStringArrayJson(rows[0]?.previousTitlesJson ?? "[]"), [
        "Third Alias",
        "Second Alias",
        "Original Name",
      ]);
    }),
  );
});
