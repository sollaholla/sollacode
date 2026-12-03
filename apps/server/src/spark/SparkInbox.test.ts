// @effect-diagnostics preferSchemaOverJson:off - fixtures are stored JSON payloads

import { assert, it } from "@effect/vitest";
import { ThreadId, VmAgentId, type VmAgent } from "@t3tools/contracts";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/unstable/sql";
import { describe } from "vite-plus/test";

import { AgentModeAutoAnswers } from "../agentMode/AgentModeAnswerReactor.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { makeSparkInbox, withAutoAnswers } from "./SparkInbox.ts";
import { SparkService } from "./SparkService.ts";
import { sparkRequestId } from "./SparkPush.ts";
import { changesInbox } from "./SparkStream.ts";

const ada = {
  vmAgentId: VmAgentId.make("agent-ada"),
  name: "Ada",
  avatarColor: 3,
  threadId: ThreadId.make("thread-ada"),
} as unknown as VmAgent;

const question = (requestId: string, id = "choice", options = ["Keep (Recommended)", "Replace"]) =>
  JSON.stringify({
    requestId,
    questions: [
      {
        id,
        header: "Pick",
        question: "Which one?",
        options: options.map((label) => ({ label, description: `${label}.` })),
        multiSelect: false,
      },
    ],
  });

const seed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
    VALUES ('p', 'Acme', '/Users/me/acme', '[]', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`;
  const thread = (id: string, title: string, pendingInputs: number, deleted = false) =>
    sql`INSERT INTO projection_threads (thread_id, project_id, title, created_at, updated_at,
        runtime_mode, interaction_mode, pending_user_input_count, deleted_at)
      VALUES (${id}, 'p', ${title}, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z',
        'full-access', 'default', ${pendingInputs}, ${deleted ? "2026-01-02T00:00:00.000Z" : null})`;
  let activities = 0;
  const activity = (threadId: string, kind: string, payload: string, at: string, summary = "") =>
    sql`INSERT INTO projection_thread_activities (activity_id, thread_id, turn_id, tone, kind, summary,
        payload_json, created_at)
      VALUES (${`activity-${++activities}`}, ${threadId}, NULL, 'info', ${kind}, ${summary}, ${payload}, ${at})`;

  yield* thread("thread-ada", "Ada", 1);
  yield* thread("thread-garden", "Garden beds", 2);
  yield* thread("thread-gone", "Gone", 1, true);
  // Ada's agent chat: one open question, one answered.
  yield* activity(
    "thread-ada",
    "user-input.requested",
    question("ada-open"),
    "2026-01-01T00:00:03.000Z",
  );
  yield* activity(
    "thread-ada",
    "user-input.requested",
    question("ada-done"),
    "2026-01-01T00:00:01.000Z",
  );
  yield* activity(
    "thread-ada",
    "user-input.resolved",
    JSON.stringify({ requestId: "ada-done" }),
    "2026-01-01T00:00:02.000Z",
  );
  // An ordinary chat: an action approval card and a sign-in request.
  yield* activity(
    "thread-garden",
    "user-input.requested",
    question("action-approval:1", "t3_action_approval", ["Approve"]),
    "2026-01-01T00:00:01.500Z",
  );
  yield* activity(
    "thread-garden",
    "user-input.requested",
    JSON.stringify({
      ...JSON.parse(question("sign-in")),
      credentialRequest: { origin: "https://example.com", mode: "password", reason: "Sign in" },
    }),
    "2026-01-01T00:00:04.000Z",
  );
  yield* activity(
    "thread-gone",
    "user-input.requested",
    question("gone"),
    "2026-01-01T00:00:00.000Z",
  );
  // An answer that failed because its session was gone settles the question.
  yield* activity(
    "thread-ada",
    "user-input.requested",
    question("ada-stale"),
    "2026-01-01T00:00:00.500Z",
  );
  yield* activity(
    "thread-ada",
    "provider.user-input.respond.failed",
    JSON.stringify({ requestId: "ada-stale", detail: "No active provider session is bound." }),
    "2026-01-01T00:00:00.600Z",
  );
  // A provider approval in the ordinary chat.
  yield* sql`INSERT INTO projection_pending_approvals (request_id, thread_id, status, created_at)
    VALUES ('approval-1', 'thread-garden', 'pending', '2026-01-01T00:00:05.000Z')`;
  yield* activity(
    "thread-garden",
    "approval.requested",
    JSON.stringify({ requestId: "approval-1", detail: "rm -rf build" }),
    "2026-01-01T00:00:05.000Z",
    "Run a command",
  );
});

const snapshot = {
  serverTime: "2026-01-01T00:00:10.000Z",
  entries: [
    {
      threadId: ThreadId.make("thread-ada"),
      requestId: "ada-open",
      answerAt: "2026-01-01T00:00:30.000Z",
      remainingMs: 20_000,
      held: false,
    },
  ],
};

const holds: Array<unknown> = [];
const layer = Layer.mergeAll(
  SqlitePersistenceMemory,
  Layer.mock(SparkService)({
    lookup: Effect.succeed({
      agents: [ada],
      byThreadId: (threadId: string) => (threadId === "thread-ada" ? ada : undefined),
    }),
  }),
  Layer.mock(AgentModeAutoAnswers)({
    snapshot: Effect.succeed(snapshot),
    hold: (input) => Effect.sync(() => void holds.push(input)),
  }),
);

describe("Spark inbox", () => {
  it.effect("lists what waits on the person across agents' and ordinary chats", () =>
    Effect.gen(function* () {
      yield* seed;
      const inbox = yield* (yield* makeSparkInbox).inbox;
      assert.deepStrictEqual(
        inbox.items.map((item) => [item.kind, item.pending.requestId, item.chatTitle]),
        [
          ["actionApproval", "action-approval:1", "Garden beds"],
          ["question", "ada-open", "Ada"],
          ["approval", "approval-1", "Garden beds"],
        ],
      );
      const [card, agentQuestion, approval] = inbox.items;
      assert.strictEqual(card?.agent, null);
      assert.strictEqual(card?.projectTitle, "Acme");
      assert.deepStrictEqual(agentQuestion?.agent, {
        vmAgentId: ada.vmAgentId,
        name: "Ada",
        avatarColor: 3,
      });
      assert.deepStrictEqual(
        agentQuestion?.pending.kind === "question" ? agentQuestion.pending.autoAnswer : undefined,
        { remainingMs: 20_000, held: false, answerAt: "2026-01-01T00:00:30.000Z" },
      );
      assert.deepStrictEqual(approval?.pending, {
        kind: "approval",
        requestId: "approval-1",
        createdAt: "2026-01-01T00:00:05.000Z",
        summary: "Run a command",
        detail: "rm -rf build",
      });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("holds a countdown under the phone's own holder id", () =>
    Effect.gen(function* () {
      const inbox = yield* makeSparkInbox;
      yield* inbox.hold("thread-ada", { requestId: "ada-open", holderId: "card", held: true });
      assert.deepStrictEqual(holds.at(-1), {
        threadId: "thread-ada",
        requestId: "ada-open",
        holderId: "spark:card",
        held: true,
      });
    }).pipe(Effect.provide(layer)),
  );

  it("adds countdowns to a chat page's question cards", () => {
    const page = withAutoAnswers(
      {
        threadId: ThreadId.make("thread-ada"),
        messages: [],
        olderCursor: null,
        status: "waiting" as never,
        activity: null,
        pending: [
          {
            kind: "question",
            requestId: "ada-open",
            questions: [],
            createdAt: snapshot.serverTime,
          },
          { kind: "question", requestId: "other", questions: [], createdAt: snapshot.serverTime },
        ],
      },
      snapshot,
    );
    assert.deepStrictEqual(
      page.pending.map((pending) => (pending.kind === "question" ? pending.autoAnswer : null)),
      [{ remainingMs: 20_000, held: false, answerAt: "2026-01-01T00:00:30.000Z" }, undefined],
    );
  });
});

it("refreshes the inbox on question and approval activity in any chat, not on other activity", () => {
  const event = (kind: string) =>
    ({
      type: "thread.activity-appended",
      payload: { threadId: "thread-garden", activity: { kind } },
    }) as never;
  assert.isTrue(changesInbox(event("user-input.requested")));
  assert.isTrue(changesInbox(event("approval.resolved")));
  assert.isFalse(changesInbox(event("tool.completed")));
});

it("tells a request notification which question or approval it is about", () => {
  assert.strictEqual(
    sparkRequestId({ kind: "request", key: "input:thread-garden:action-approval:1" }),
    "action-approval:1",
  );
  assert.strictEqual(
    sparkRequestId({ kind: "request", key: "approval:thread-garden:approval-1" }),
    "approval-1",
  );
  assert.strictEqual(sparkRequestId({ kind: "agent", key: "notice" }), undefined);
});
