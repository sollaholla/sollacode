import { ProviderInstanceId, ThreadId, TurnId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { SharedContextState } from "../../provider/sharedContextState.ts";
import { runMigrations } from "../Migrations.ts";
import * as NodeSqliteClient from "../NodeSqliteClient.ts";
import { makeSharedConversationCheckpointStore } from "./SharedConversationCheckpoints.ts";

const one = ProviderInstanceId.make("account-one");
const two = ProviderInstanceId.make("account-two");
const chatId = ThreadId.make("chat-one");

const recordOf = (requestId: string, timestamp: number) =>
  new SharedContextState().upsertRequest({
    chatId,
    requestId: TurnId.make(requestId),
    workingDirectory: "/work",
    mode: "default",
    message: "Match this drawing",
    followUp: false,
    images: [
      {
        position: 1,
        attachmentId: "drawing",
        messageId: "message-1",
        name: "drawing.png",
        mimeType: "image/png",
        path: "/images/drawing.png",
      },
    ],
    timestamp,
  });

const openStore = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* runMigrations();
  return { sql, store: makeSharedConversationCheckpointStore(sql) };
});

it.effect("saves a request's images and whose receipts it holds", () =>
  Effect.gen(function* () {
    const { store } = yield* openStore;
    const record = {
      ...recordOf("request-1", 10),
      receipts: [
        {
          kind: "recorded_submission",
          toolName: "send_message",
          receiptId: "sent",
          summary: "Sent",
          recordedAt: 9,
          earlier: true,
        },
      ],
    };
    assert.isTrue(yield* store.upsert(one, record));
    const [saved] = yield* store.listByInstance(one);
    assert.deepEqual(saved?.images, record.images);
    assert.deepEqual(saved?.receipts, record.receipts);
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);

it.effect("reads a damaged image list as no images, not as a lost request", () =>
  Effect.gen(function* () {
    const { sql, store } = yield* openStore;
    yield* store.upsert(one, recordOf("request-1", 10));
    for (const damaged of ["not json", '[{"path":7}]', '{"path":"/images/drawing.png"}']) {
      yield* sql`UPDATE shared_conversation_checkpoints SET images_json = ${damaged}`;
      const [saved] = yield* store.listByInstance(one);
      assert.equal(saved?.originalIntent, "Match this drawing");
      assert.deepEqual(saved?.images, []);
    }
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);

it.effect("keeps one row for a chat that changes account, and never drops the newer one", () =>
  Effect.gen(function* () {
    const { store } = yield* openStore;
    yield* store.upsert(one, recordOf("request-1", 10));
    yield* store.upsert(two, recordOf("request-2", 20));
    assert.deepEqual(yield* store.listByInstance(one), []);
    assert.equal((yield* store.listByInstance(two))[0]?.requestId, "request-2");
    // A write that was still on its way from the account the chat left.
    yield* store.upsert(one, recordOf("request-1", 15));
    assert.equal((yield* store.listByInstance(two))[0]?.requestId, "request-2");
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);

it.effect("forgets a chat on every account, but one request only where it ran", () =>
  Effect.gen(function* () {
    const { store } = yield* openStore;
    yield* store.upsert(two, recordOf("request-2", 20));
    yield* store.deleteByChat({
      instanceId: one,
      chatId,
      expectedRequestId: TurnId.make("request-2"),
    });
    assert.lengthOf(yield* store.listByInstance(two), 1);
    yield* store.deleteByChat({ instanceId: one, chatId });
    assert.lengthOf(yield* store.listByInstance(two), 0);
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);

it.effect("upgrades rows saved before images were kept", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 169 });
    yield* sql`
      INSERT INTO shared_conversation_checkpoints (
        instance_id, chat_id, request_id, working_directory, mode, seq, original_intent,
        latest_steering_json, constraints_json, decisions_json, receipts_json, updated_at
      ) VALUES (
        ${one}, ${chatId}, 'request-1', '/work', 'default', 3, 'Match this drawing',
        '["Use blue"]', '[]', '[]', '[]', 10
      )
    `;
    yield* runMigrations();
    const [saved] = yield* makeSharedConversationCheckpointStore(sql).listByInstance(one);
    assert.equal(saved?.originalIntent, "Match this drawing");
    assert.deepEqual(saved?.latestSteering, ["Use blue"]);
    assert.deepEqual(saved?.images, []);
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);
