// @effect-diagnostics nodeBuiltinImport:off globalDate:off preferSchemaOverJson:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import {
  blankErasedMessage,
  listUnfinishedMessageErasures,
  readErasedMessageContent,
  typedAnswerValues,
} from "./MessageErasure.ts";
import { runMigrations } from "./Migrations.ts";
import * as NodeSqliteClient from "./NodeSqliteClient.ts";

const THREAD = "thread-erase";
const REQUEST = "credential-request:r1";
const MESSAGE = `action-approval-response:${REQUEST}`;
const SECRET = "correct horse battery staple";

let sequence = 0;
const appendEvent = (eventType: string, payload: Record<string, unknown>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    sequence += 1;
    yield* sql`
      INSERT INTO orchestration_events (
        event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
        command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json
      ) VALUES (
        ${`event-${sequence}`}, 'thread', ${THREAD}, ${sequence}, ${eventType},
        '2026-11-19T12:00:00.000Z', NULL, NULL, NULL, 'client', ${JSON.stringify(payload)}, '{}'
      )
    `;
  });

const seed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* appendEvent("thread.user-input-response-requested", {
    threadId: THREAD,
    requestId: REQUEST,
    answers: { t3_credential_request: SECRET, t3_credential_id: "vault-entry-1" },
    createdAt: "2026-11-19T12:00:00.000Z",
  });
  yield* appendEvent("thread.message-sent", {
    threadId: THREAD,
    messageId: MESSAGE,
    role: "user",
    text: `The user replied:\n${SECRET}`,
    turnId: null,
    streaming: false,
    createdAt: "2026-11-19T12:00:01.000Z",
    updatedAt: "2026-11-19T12:00:01.000Z",
  });
  yield* sql`
    INSERT INTO projection_thread_activities (
      activity_id, thread_id, turn_id, tone, kind, summary, payload_json, created_at
    ) VALUES (
      'resolved-1', ${THREAD}, NULL, 'info', 'user-input.resolved', 'Answered',
      ${JSON.stringify({ requestId: REQUEST, answers: { t3_credential_request: SECRET } })},
      '2026-11-19T12:00:00.000Z'
    )
  `;
  // Later copies: the agent typed the answer into a page, and echoed it.
  yield* appendEvent("thread.activity-appended", {
    threadId: THREAD,
    activity: {
      id: "tool-1",
      kind: "tool.completed",
      payload: { data: { input: { selector: "#input", text: SECRET } } },
    },
  });
  yield* sql`
    INSERT INTO projection_thread_activities (
      activity_id, thread_id, turn_id, tone, kind, summary, payload_json, created_at
    ) VALUES (
      'tool-1', ${THREAD}, NULL, 'tool', 'tool.completed', 'Typed',
      ${JSON.stringify({ data: { input: { selector: "#input", text: SECRET } } })},
      '2026-11-19T12:00:02.000Z'
    )
  `;
  yield* sql`
    INSERT INTO projection_thread_messages (
      message_id, thread_id, turn_id, role, text, is_streaming, created_at, updated_at
    ) VALUES
      (${MESSAGE}, ${THREAD}, NULL, 'user', ${`The user replied:\n${SECRET}`}, 0,
        '2026-11-19T12:00:01.000Z', '2026-11-19T12:00:01.000Z'),
      ('echo-1', ${THREAD}, NULL, 'assistant', ${`Typed ${SECRET} into the box.`}, 0,
        '2026-11-19T12:00:03.000Z', '2026-11-19T12:00:03.000Z')
  `;
  yield* sql`
    INSERT INTO message_erasures (message_id, thread_id, requested_at)
    VALUES (${MESSAGE}, ${THREAD}, '2026-11-19T12:05:00.000Z')
  `;
});

const secretCopies = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly count: number }>`
    SELECT
      (SELECT COUNT(*) FROM orchestration_events WHERE payload_json LIKE ${`%${SECRET}%`}) +
      (SELECT COUNT(*) FROM projection_thread_activities WHERE payload_json LIKE ${`%${SECRET}%`}) +
      (SELECT COUNT(*) FROM projection_thread_messages WHERE text LIKE ${`%${SECRET}%`})
      AS "count"
  `;
  return rows[0]?.count ?? -1;
});

it.layer(NodeSqliteClient.layerMemory())("MessageErasure", (it) => {
  it.effect("reads the text and typed answer, then blanks every database copy", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      yield* seed;
      const target = { threadId: THREAD, messageId: MESSAGE };

      const content = yield* readErasedMessageContent(target);
      assert.deepStrictEqual(content.texts, [`The user replied:\n${SECRET}`]);
      assert.deepStrictEqual(content.answers, [SECRET]);
      assert.strictEqual(content.requestId, REQUEST);
      assert.strictEqual(content.createdAt, "2026-11-19T12:00:01.000Z");
      assert.deepStrictEqual(yield* listUnfinishedMessageErasures(), [target]);

      yield* blankErasedMessage(target, content);

      assert.strictEqual(yield* secretCopies, 0);
      const sql = yield* SqlClient.SqlClient;
      // Masked copies stay valid JSON, and the echo keeps the rest of its text.
      const tool = yield* sql<{ readonly payload: string }>`
        SELECT payload_json AS "payload" FROM projection_thread_activities
        WHERE activity_id = 'tool-1'
      `;
      assert.match(JSON.parse(tool[0]!.payload).data.input.text, /^\*+$/u);
      const echo = yield* sql<{ readonly text: string }>`
        SELECT text AS "text" FROM projection_thread_messages WHERE message_id = 'echo-1'
      `;
      assert.match(echo[0]!.text, /^Typed \*+ into the box\.$/u);
      assert.deepStrictEqual(yield* listUnfinishedMessageErasures(), []);
      const again = yield* readErasedMessageContent(target);
      assert.deepStrictEqual(again.texts, []);
      assert.deepStrictEqual(again.answers, []);
    }),
  );
});

it.layer(NodeSqliteClient.layerMemory())("MessageErasure of an old Spark summary", (it) => {
  it.effect("removes the erased message's summary and leaves the others", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      yield* seed;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO spark_message_summaries (message_id, thread_id, summary, created_at)
        VALUES
          (${MESSAGE}, ${THREAD}, ${`The password is ${SECRET}.`}, '2026-11-19T12:00:04.000Z'),
          ('other-1', ${THREAD}, 'Tests pass.', '2026-11-19T12:00:05.000Z')
      `;
      const target = { threadId: THREAD, messageId: MESSAGE };
      yield* blankErasedMessage(target, yield* readErasedMessageContent(target));
      const left = yield* sql<{ readonly id: string; readonly summary: string }>`
        SELECT message_id AS "id", summary FROM spark_message_summaries
      `;
      assert.deepStrictEqual(left, [{ id: "other-1", summary: "Tests pass." }]);
    }),
  );
});

it.layer(NodeSqliteClient.layerMemory())("MessageErasure of a Vibe answer", (it) => {
  it.effect("removes the owner decision a message carried, and its note", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO vibe_boards (project_id, status, max_concurrent_agents, target_grade,
          max_review_rounds, created_at, updated_at)
        VALUES ('project-acme', 'running', 1, 'A', 4, 'now', 'now')`;
      yield* sql`INSERT INTO vibe_items (item_id, project_id, title, description, status, position,
          review_round_limit, created_at, updated_at)
        VALUES ('acme', 'project-acme', 'Icons', '', 'working', 1, 4, 'now', 'now')`;
      const decide = (id: string, requestId: string, messageId: string | null) =>
        Effect.gen(function* () {
          yield* sql`INSERT INTO vibe_item_decisions (decision_id, item_id, thread_id, request_id, role,
              schedule_run, questions_json, criteria_json, asked_at, answers_json, answered_at,
              answered_sequence, message_id)
            VALUES (${id}, 'acme', ${THREAD}, ${requestId}, 'builder', 0, '[]', '{}', 'now',
              ${JSON.stringify({ q: SECRET })}, 'now', 1, ${messageId})`;
          yield* sql`INSERT INTO vibe_item_notes (note_id, item_id, kind, text, created_at)
            VALUES (${`owner-decision:${id}`}, 'acme', 'system', ${SECRET}, 'now')`;
        });
      yield* decide("typed", "r1", "chat-reply");
      yield* decide("card", "r2", null);
      yield* decide("other", "r3", null);
      for (const messageId of ["chat-reply", "user-input-response:r2"]) {
        const target = { threadId: THREAD, messageId };
        yield* blankErasedMessage(target, yield* readErasedMessageContent(target));
      }
      const left = yield* sql<{ readonly id: string }>`
        SELECT decision_id AS "id" FROM vibe_item_decisions
        UNION ALL SELECT note_id AS "id" FROM vibe_item_notes`;
      assert.deepStrictEqual(
        left.map((row) => row.id),
        ["other", "owner-decision:other"],
      );
    }),
  );
});

it("keeps only what the person typed from an answer", () => {
  assert.deepStrictEqual(
    typedAnswerValues(
      JSON.stringify({
        q: "Not now",
        t3_credential_id: "vault-entry-1",
        reply: "use the other one",
      }),
    ),
    ["use the other one"],
  );
  assert.deepStrictEqual(typedAnswerValues("not json"), []);
});

const diskFile = NodePath.join(
  NodeOS.tmpdir(),
  `message-erasure-${process.pid}-${Date.now()}.sqlite`,
);

it.layer(NodeSqliteClient.layer({ filename: diskFile }))("MessageErasure on disk", (it) => {
  it.effect("leaves no copy of the text in the database or its log files", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      yield* seed;
      const target = { threadId: THREAD, messageId: MESSAGE };
      const content = yield* readErasedMessageContent(target);
      yield* blankErasedMessage(target, content);

      const files = [diskFile, `${diskFile}-wal`].filter((file) => NodeFS.existsSync(file));
      // The scan must be able to see text that is there: the thread id is.
      assert.isTrue(files.some((file) => NodeFS.readFileSync(file).includes(THREAD)));
      for (const file of files) {
        assert.isFalse(NodeFS.readFileSync(file).includes(SECRET), `${NodePath.basename(file)}`);
      }
      for (const file of [diskFile, `${diskFile}-wal`, `${diskFile}-shm`]) {
        NodeFS.rmSync(file, { force: true });
      }
    }),
  );
});
