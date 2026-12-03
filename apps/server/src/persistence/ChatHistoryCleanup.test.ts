import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { AGENTS_PROJECT_ID, ChatAttachment, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { ServerConfig } from "../config.ts";
import {
  canDeleteChatHistoryCandidate,
  estimateChatHistoryDatabaseBytes,
  layer as chatHistoryStorageLayer,
  listChatHistoryCandidates,
  makeChatHistoryCleanup,
} from "./ChatHistoryCleanup.ts";
import { MigrationsLive } from "./Migrations.ts";
import * as NodeSqliteClient from "./NodeSqliteClient.ts";

const old = "2025-01-01T00:00:00.000Z";
const cutoff = "2025-02-01T00:00:00.000Z";
const recent = "2025-02-15T00:00:00.000Z";
const later = "2025-03-03T00:00:00.000Z";

const createProject = (sql: SqlClient.SqlClient, projectId: string) =>
  sql`
    INSERT INTO projection_projects(project_id, title, workspace_root, scripts_json, created_at, updated_at)
    VALUES (${projectId}, 'Example', '/workspace/example', '[]', ${old}, ${old})
  `;

const createThread = (sql: SqlClient.SqlClient, threadId: string, projectId = "example") =>
  sql`
    INSERT INTO projection_threads(thread_id, project_id, title, created_at, updated_at)
    VALUES (${threadId}, ${projectId}, 'Example chat', ${old}, ${old})
  `;

const appendEvent = (
  sql: SqlClient.SqlClient,
  threadId: string,
  version: number,
  occurredAt: string,
) =>
  sql`
    INSERT INTO orchestration_events(
      event_id, aggregate_kind, stream_id, stream_version, event_type,
      occurred_at, actor_kind, payload_json, metadata_json
    ) VALUES (
      ${`${threadId}-${version}`}, 'thread', ${threadId}, ${version}, 'thread.meta-updated',
      ${occurredAt}, 'client', '{"text":"é"}', '{}'
    )
  `;

const layer = chatHistoryStorageLayer.pipe(
  Layer.provideMerge(MigrationsLive),
  Layer.provideMerge(NodeSqliteClient.layerMemory()),
  Layer.provideMerge(ServerConfig.layerTest(".", { prefix: "t3-history-cleanup-" })),
  Layer.provideMerge(NodeServices.layer),
);

describe("chat history cleanup", () => {
  it.effect("only selects inactive chats and keeps active work, artifacts, and dependencies", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* createProject(sql, "example");
      yield* createProject(sql, AGENTS_PROJECT_ID);
      for (const id of [
        "idle",
        "archived",
        "boundary",
        "recent-event",
        "running",
        "waiting",
        "artifact",
        "parent",
        "child",
        "profile-owner",
        "profile-user",
        "queued",
        "snoozed",
      ]) {
        yield* createThread(sql, id);
      }
      yield* createThread(sql, "agent", AGENTS_PROJECT_ID);
      yield* sql`UPDATE projection_threads SET archived_at = ${old} WHERE thread_id = 'archived'`;
      yield* sql`UPDATE projection_threads SET updated_at = ${cutoff} WHERE thread_id = 'boundary'`;
      yield* sql`UPDATE projection_threads SET pending_user_input_count = 1 WHERE thread_id = 'waiting'`;
      yield* sql`UPDATE projection_threads SET snoozed_until = ${later} WHERE thread_id = 'snoozed'`;
      yield* sql`UPDATE projection_threads SET is_side_chat = 1, side_chat_parent_thread_id = 'parent' WHERE thread_id = 'child'`;
      yield* sql`UPDATE projection_threads SET updated_at = ${recent}, browser_profile_thread_id = 'profile-owner' WHERE thread_id = 'profile-user'`;
      yield* sql`INSERT INTO projection_thread_sessions(thread_id, status, updated_at) VALUES ('running', 'running', ${old})`;
      yield* sql`INSERT INTO projection_turns(thread_id, state, requested_at, checkpoint_files_json) VALUES ('queued', 'pending', ${old}, '[]')`;
      yield* sql`
        INSERT INTO thread_artifacts(artifact_id, thread_id, artifact_key, title, kind, current_revision, created_at, updated_at)
        VALUES ('saved', 'artifact', 'saved', 'Saved', 'web', 1, ${old}, ${old})
      `;
      yield* appendEvent(sql, "recent-event", 1, recent);

      const candidates = yield* listChatHistoryCandidates(sql, cutoff);
      assert.deepEqual(
        candidates.map((candidate) => candidate.threadId),
        ["archived", "idle"],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("estimates stored bytes and refuses a candidate with a newer event", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* createProject(sql, "example");
      yield* createThread(sql, "idle");
      yield* appendEvent(sql, "idle", 1, old);
      yield* sql`INSERT INTO projection_thread_storage(thread_id, activity_bytes, message_bytes) VALUES ('idle', 10, 40)`;
      yield* sql`
        INSERT INTO activity_full_outputs(thread_id, activity_id, content_blob, uncompressed_bytes, created_at, updated_at)
        VALUES ('idle', 'log', x'000102', 300, ${old}, ${old})
      `;
      yield* sql`
        INSERT INTO checkpoint_diff_blobs(thread_id, from_turn_count, to_turn_count, diff, created_at)
        VALUES ('idle', 0, 1, 'é', ${old})
      `;
      const candidates = yield* listChatHistoryCandidates(sql, cutoff);
      const [candidate] = candidates;
      assert.isDefined(candidate);
      if (candidate === undefined) return;
      assert.equal(yield* estimateChatHistoryDatabaseBytes(sql, candidates), 70);
      assert.isTrue(yield* canDeleteChatHistoryCandidate(sql, cutoff, candidate));
      // Even a late event carrying an old timestamp requires a fresh preview.
      yield* appendEvent(sql, "idle", 2, old);
      assert.isFalse(yield* canDeleteChatHistoryCandidate(sql, cutoff, candidate));
    }).pipe(Effect.provide(layer)),
  );

  it.effect("consumes the preview once and only dispatches its reviewed chat IDs", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* TestClock.setTime(Date.parse(later));
      yield* createProject(sql, "example");
      yield* createThread(sql, "reviewed");
      const dispatched: ThreadId[] = [];
      const cleanup = yield* makeChatHistoryCleanup((command) =>
        Effect.sync(() => {
          if (command.type === "thread.delete") dispatched.push(command.threadId);
          return { sequence: 1 };
        }),
      );
      const { previewId, chatCount } = yield* cleanup.preview(30);
      assert.equal(chatCount, 1);
      yield* createThread(sql, "unreviewed");
      const result = yield* cleanup.remove(previewId);
      assert.deepEqual(result, { deletedCount: 1, skippedCount: 0 });
      assert.deepEqual(dispatched, [ThreadId.make("reviewed")]);
      assert.equal((yield* Effect.flip(cleanup.remove(previewId)))._tag, "ChatHistoryCleanupError");

      const nextPreview = yield* cleanup.preview(30);
      yield* TestClock.adjust("10 minutes");
      assert.equal(
        (yield* Effect.flip(cleanup.remove(nextPreview.previewId)))._tag,
        "ChatHistoryCleanupError",
      );
      assert.lengthOf(dispatched, 1);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("estimates only existing image attachments owned by the chats being deleted", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { attachmentsDir } = yield* ServerConfig;
      yield* TestClock.setTime(Date.parse(later));
      yield* createProject(sql, "example");
      yield* createThread(sql, "idle");
      const owned = "idle-00000000-0000-4000-8000-000000000001";
      const foreign = "other-00000000-0000-4000-8000-000000000002";
      const missing = "idle-00000000-0000-4000-8000-000000000003";
      yield* fs.writeFile(path.join(attachmentsDir, `${owned}.png`), new Uint8Array(8));
      yield* fs.writeFile(path.join(attachmentsDir, `${foreign}.png`), new Uint8Array(90));
      const encodeAttachments = Schema.encodeEffect(
        Schema.fromJsonString(Schema.Array(ChatAttachment)),
      );
      const attachments = yield* encodeAttachments(
        [owned, owned, foreign, missing].map((id) =>
          ChatAttachment.make({
            type: "image",
            id,
            name: "example.png",
            mimeType: "image/png",
            sizeBytes: 42,
          }),
        ),
      );
      yield* sql`
        INSERT INTO projection_thread_messages(
          thread_id, message_id, role, text, is_streaming, created_at, updated_at, attachments_json
        ) VALUES ('idle', 'image-message', 'user', '', 0, ${old}, ${old}, ${attachments})
      `;

      const cleanup = yield* makeChatHistoryCleanup(() => Effect.succeed({ sequence: 1 }));
      const preview = yield* cleanup.preview(30);
      assert.equal(preview.chatCount, 1);
      assert.equal(preview.estimatedAttachmentBytes, 8);
    }).pipe(Effect.provide(layer)),
  );
});
