import {
  CommandId,
  CorrelationId,
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { ServerConfig } from "../../config.ts";
import { OrchestrationEventStoreLive } from "../../persistence/Layers/OrchestrationEventStore.ts";
import { SqlitePersistenceMemory } from "../../persistence/Layers/Sqlite.ts";
import { OrchestrationEventStore } from "../../persistence/Services/OrchestrationEventStore.ts";
import { OrchestrationProjectionPipeline } from "../Services/ProjectionPipeline.ts";
import { OrchestrationProjectionPipelineLive } from "./ProjectionPipeline.ts";

const makeTestLayer = (prefix: string) =>
  OrchestrationProjectionPipelineLive.pipe(
    Layer.provideMerge(OrchestrationEventStoreLive),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix })),
    Layer.provideMerge(SqlitePersistenceMemory),
    Layer.provideMerge(NodeServices.layer),
  );
const TestLayer = makeTestLayer("t3-projection-erase-");

const stamp = (n: number) => ({
  eventId: EventId.make(`evt-erase-${n}`),
  occurredAt: `2026-11-19T12:00:0${n}.000Z`,
  commandId: CommandId.make(`cmd-erase-${n}`),
  causationEventId: null,
  correlationId: CorrelationId.make(`cmd-erase-${n}`),
  metadata: {},
});
const projectBase = (n: number, aggregateId: ProjectId) => ({
  ...stamp(n),
  aggregateKind: "project" as const,
  aggregateId,
});
const threadBase = (n: number, aggregateId: ThreadId) => ({
  ...stamp(n),
  aggregateKind: "thread" as const,
  aggregateId,
});

const scenario = (live: boolean) =>
  Effect.gen(function* () {
    const pipeline = yield* OrchestrationProjectionPipeline;
    const store = yield* OrchestrationEventStore;
    // Live: each event is projected as it is saved, as a running server does.
    const eventStore = {
      append: (event: Parameters<typeof store.append>[0]) =>
        live
          ? store.append(event).pipe(Effect.flatMap((saved) => pipeline.projectEvent(saved)))
          : store.append(event).pipe(Effect.asVoid),
    };
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("project-erase");
    const threadId = ThreadId.make("thread-erase");
    const messageId = MessageId.make("message-erase");

    yield* eventStore.append({
      ...projectBase(1, projectId),
      type: "project.created",
      payload: {
        projectId,
        title: "Erase",
        workspaceRoot: "/tmp/project-erase",
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-11-19T12:00:01.000Z",
        updatedAt: "2026-11-19T12:00:01.000Z",
      },
    });
    yield* eventStore.append({
      ...threadBase(2, threadId),
      type: "thread.created",
      payload: {
        threadId,
        projectId,
        title: "Erase",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
        runtimeMode: "full-access",
        branch: null,
        worktreePath: null,
        createdAt: "2026-11-19T12:00:02.000Z",
        updatedAt: "2026-11-19T12:00:02.000Z",
      },
    });
    yield* eventStore.append({
      ...threadBase(3, threadId),
      type: "thread.message-sent",
      payload: {
        threadId,
        messageId,
        role: "user",
        text: "a secret typed by mistake",
        turnId: null,
        streaming: false,
        createdAt: "2026-11-19T12:00:03.000Z",
        updatedAt: "2026-11-19T12:00:03.000Z",
      },
    });
    yield* eventStore.append({
      ...threadBase(4, threadId),
      type: "thread.activity-appended",
      payload: {
        threadId,
        activity: {
          id: EventId.make("message-erased:message-erase"),
          tone: "info",
          kind: "message.erased",
          summary: "Message deleted",
          payload: { messageId },
          turnId: null,
          createdAt: "2026-11-19T12:00:04.000Z",
        },
      },
    });
    if (!live) yield* pipeline.bootstrap;

    const messages = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS "count" FROM projection_thread_messages WHERE message_id = ${messageId}
      `;
    assert.strictEqual(messages[0]?.count, 0);
    const erasures = yield* sql<{ readonly threadId: string; readonly completedAt: null }>`
        SELECT thread_id AS "threadId", completed_at AS "completedAt"
        FROM message_erasures WHERE message_id = ${messageId}
      `;
    assert.deepStrictEqual(erasures, [{ threadId, completedAt: null }]);
  });

it.layer(TestLayer)("erasing a message in the projections", (it) => {
  it.effect("drops the message row and records the erasure on replay", () => scenario(false));
});

it.layer(makeTestLayer("t3-projection-erase-live-"))("erasing a message live", (it) => {
  it.effect("drops the message row and records the erasure as events arrive", () => scenario(true));
});
