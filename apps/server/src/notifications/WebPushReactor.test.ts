import { assert, it } from "@effect/vitest";
import { EnvironmentId, EventId, OrchestrationEvent, ThreadId } from "@t3tools/contracts";
import { DateTime, Deferred, Effect, Layer, Schema, Stream } from "effect";
import { SqlClient } from "effect/unstable/sql";
import { expect } from "vite-plus/test";
import { ServerSettingsService } from "../serverSettings.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import { VmAgentWorkspace } from "../vm/VmAgentWorkspace.ts";
import { WebPush, type PushAttention } from "./WebPush.ts";
import { pushActionForEvent, WebPushReactorLive } from "./WebPushReactor.ts";

const environmentId = EnvironmentId.make("host");
const decodeEvent = Schema.decodeUnknownSync(OrchestrationEvent);
const makeEvent = (kind: string, payload: unknown = { requestId: "request" }) =>
  decodeEvent({
    sequence: 1,
    eventId: "event",
    type: "thread.activity-appended",
    aggregateKind: "thread",
    aggregateId: "thread",
    occurredAt: "2026-10-08T12:00:00.000Z",
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    payload: {
      threadId: "thread",
      activity: {
        id: "activity",
        tone: "info",
        kind,
        summary: "Approval needed",
        payload,
        turnId: null,
        createdAt: "2026-10-08T12:00:00.000Z",
      },
    },
  });

it("routes provider approvals and questions and cancels matching resolutions", () => {
  for (const [kind, family] of [
    ["approval", "approval"],
    ["user-input", "input"],
  ]) {
    expect(pushActionForEvent(makeEvent(`${kind}.requested`), environmentId)).toMatchObject({
      publish: { key: `${family}:thread:request`, kind: "request", path: "/host/thread" },
    });
    expect(pushActionForEvent(makeEvent(`${kind}.resolved`), environmentId)).toEqual({
      cancel: `${family}:thread:request`,
    });
  }
  expect(pushActionForEvent(makeEvent("tool.started"), environmentId)).toBeNull();
  expect(pushActionForEvent(makeEvent("approval.requested", {}), environmentId)).toBeNull();
});

it("includes captured response-approval context in request push bodies", () => {
  const context =
    "The remaining amount is the company share.\n\nShould I send the follow-up message?";
  expect(
    pushActionForEvent(
      makeEvent("user-input.requested", {
        requestId: "response-approval:assistant:msg-1",
        responseApproval: {
          messageId: "assistant:msg-1",
          question: "Should I send the follow-up message?",
          context,
        },
      }),
      environmentId,
    ),
  ).toMatchObject({
    publish: {
      key: "input:thread:response-approval:assistant:msg-1",
      kind: "request",
      body: context,
      path: "/host/thread",
    },
  });
});

it("notifies the person when an agent saves a project action", () => {
  expect(
    pushActionForEvent(
      makeEvent("project-action.saved", { projectTitle: "Acme", actionId: "dev-server" }),
      environmentId,
    ),
  ).toMatchObject({
    publish: {
      key: "project-action:thread:activity",
      tag: "project-action:thread",
      kind: "agent",
      title: "Approval needed",
      body: "Run it from Actions in Acme.",
      path: "/host/thread",
    },
  });
});

it("publishes a request push when a session settles into a usage-limit pause", () => {
  const sessionEvent = (overrides: Record<string, unknown> = {}) =>
    decodeEvent({
      sequence: 2,
      eventId: "session-event",
      type: "thread.session-set",
      aggregateKind: "thread",
      aggregateId: "thread",
      occurredAt: "2026-10-08T12:05:00.000Z",
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      payload: {
        threadId: "thread",
        session: {
          threadId: "thread",
          status: "error",
          providerName: "claudeAgent",
          providerInstanceId: "claude_2",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: "You've hit your weekly limit · resets Dec 5 · out of usage credits",
          updatedAt: "2026-10-08T12:05:00.000Z",
          ...overrides,
        },
      },
    });

  expect(pushActionForEvent(sessionEvent(), environmentId)).toMatchObject({
    publish: {
      key: "usage:thread:2026-10-08T12:05:00.000Z",
      tag: "usage-limit:thread",
      kind: "request",
      title: "Paused on a usage limit",
      path: "/host/thread",
    },
  });
  // In-flight error before turn completes does not double-push.
  expect(pushActionForEvent(sessionEvent({ activeTurnId: "turn-1" }), environmentId)).toBeNull();
  // Non-usage failures (outages) and ACP handshake payloads stay out of usage-limit pushes.
  expect(
    pushActionForEvent(sessionEvent({ lastError: "API error: 503 overloaded" }), environmentId),
  ).toBeNull();
  expect(
    pushActionForEvent(
      sessionEvent({
        lastError:
          'logout":{}},"_meta":{"antigravity":{"tier":true,"turnUsage":true}}},"agentInfo":{"name":"Antigravity ACP Server"},"authMethods":[]}\nI1214 22:43:51.655360 84 auth.go:322] applyAuthResult: email=work@example.com, quotaProject=',
      }),
      environmentId,
    ),
  ).toBeNull();
  // Vibe-managed threads emit board-level Vibe attention pushes instead of chat usage-limit pushes.
  const vibeEvent = decodeEvent({
    sequence: 3,
    eventId: "vibe-session-event",
    type: "thread.session-set",
    aggregateKind: "thread",
    aggregateId: "vibe-deploy:release-1",
    occurredAt: "2026-10-08T12:05:00.000Z",
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    payload: {
      threadId: "vibe-deploy:release-1",
      session: {
        threadId: "vibe-deploy:release-1",
        status: "error",
        providerName: "claudeAgent",
        providerInstanceId: "claude_2",
        runtimeMode: "full-access",
        activeTurnId: null,
        lastError: "You've hit your weekly limit · resets Dec 5 · out of usage credits",
        updatedAt: "2026-10-08T12:05:00.000Z",
      },
    },
  });
  expect(pushActionForEvent(vibeEvent, environmentId)).toBeNull();
});

it.effect(
  "bridges live requests and persisted unread agent alerts, blockers, and pending input, never missed calls",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* sql`INSERT INTO vm_agents (vm_agent_id, name, name_lower, handle, purpose, vm_id, thread_id,
    status, control_mode, created_at, updated_at) VALUES
    ('agent', 'Agent', 'agent', 'agent', 'test', 'vm', 'agent-thread', 'running', 'agent', ${now}, ${now})`;
      // The second row is a missed call's inbox entry: its call push already
      // replaced the ringing notification, so it is never pushed on its own.
      yield* sql`INSERT INTO vm_agent_notifications (notification_id, vm_agent_id, kind, title, body, deep_link, dedupe_key, created_at)
    VALUES ('notice', 'agent', 'agent-message', 'Report ready', 'Read the report', '/agents/agent', 'unique-notice', ${now}),
    ('missed-call:call-1', 'agent', 'agent-message', 'Missed call from Agent', 'Sign in', '/agents/agent', 'missed-call:call-1', ${now})`;
      yield* sql`INSERT INTO vm_agent_blockers (blocker_id, vm_agent_id, title, detail, created_at, updated_at)
    VALUES ('block', 'agent', 'Sign in', 'Open the login page', ${now}, ${now})`;
      yield* sql`INSERT INTO projection_pending_approvals (request_id, thread_id, status, created_at)
    VALUES ('pending', 'thread', 'pending', ${now}), ('resolved', 'thread', 'resolved', ${now})`;
      yield* sql`INSERT INTO projection_threads (thread_id, project_id, title, created_at, updated_at, pending_user_input_count, settled_override)
    VALUES ('thread', 'project', 'Thread', ${now}, ${now}, 1, NULL),
    ('usage-thread', 'project', 'Usage Thread', ${now}, ${now}, 0, NULL),
    ('settled-usage-thread', 'project', 'Settled Usage Thread', ${now}, ${now}, 0, 'settled'),
    ('vibe-deploy:release-1', 'project', 'Deploy main', ${now}, ${now}, 0, NULL)`;
      yield* sql`INSERT INTO projection_thread_sessions (thread_id, status, provider_name, runtime_mode, active_turn_id, last_error, updated_at)
    VALUES ('usage-thread', 'stopped', 'claudeAgent', 'full-access', NULL, 'You''ve hit your weekly limit · out of usage credits', ${now}),
    ('settled-usage-thread', 'stopped', 'claudeAgent', 'full-access', NULL, 'You''ve hit your weekly limit · out of usage credits', ${now}),
    ('vibe-deploy:release-1', 'error', 'claudeAgent', 'full-access', NULL, 'You''ve hit your weekly limit · out of usage credits', ${now})`;
      yield* sql`INSERT INTO projection_thread_activities (activity_id, thread_id, tone, kind, summary, payload_json, created_at)
    VALUES ('input', 'thread', 'info', 'user-input.requested', 'Choose an option', '{"requestId":"question"}', ${now})`;
      const published: PushAttention[] = [];
      const cancelled: string[] = [];
      const liveDone = yield* Deferred.make<void>();
      let attention: Effect.Effect<void> = Effect.void;
      let resolveBlockerPush: Effect.Effect<void> = Effect.void;
      yield* Layer.build(
        WebPushReactorLive.pipe(
          Layer.provide(
            Layer.mergeAll(
              ServerSettingsService.layerTest(),
              Layer.mock(WebPush)({
                publish: (value) =>
                  Effect.sync(() => {
                    published.push(value);
                  }),
                cancel: (key) =>
                  Effect.sync(() => {
                    cancelled.push(key);
                  }).pipe(Effect.andThen(Deferred.succeed(liveDone, undefined))),
              }),
              Layer.mock(VmAgentWorkspace)({
                subscribeAttention: (listener) =>
                  Effect.gen(function* () {
                    attention = listener({ type: "snapshot", agents: [] });
                    yield* attention;
                    return () => {};
                  }),
                subscribeBlockers: (listener) =>
                  Effect.sync(() => {
                    resolveBlockerPush = listener({
                      type: "resolved",
                      blocker: { blockerId: "block" } as never,
                    });
                    return () => {};
                  }),
              }),
              Layer.mock(OrchestrationEngineService)({
                streamDomainEvents: Stream.make(
                  makeEvent("approval.requested"),
                  makeEvent("approval.resolved"),
                  decodeEvent({
                    sequence: 3,
                    eventId: "settled-session-event",
                    type: "thread.session-set",
                    aggregateKind: "thread",
                    aggregateId: "settled-usage-thread",
                    occurredAt: now,
                    commandId: null,
                    causationEventId: null,
                    correlationId: null,
                    metadata: {},
                    payload: {
                      threadId: "settled-usage-thread",
                      session: {
                        threadId: "settled-usage-thread",
                        status: "error",
                        providerName: "claudeAgent",
                        providerInstanceId: "claude_2",
                        runtimeMode: "full-access",
                        activeTurnId: null,
                        lastError: "You've hit your weekly limit · out of usage credits",
                        updatedAt: now,
                      },
                    },
                  }),
                ),
              }),
              Layer.mock(ServerEnvironment)({ getEnvironmentId: Effect.succeed(environmentId) }),
              Layer.mock(ProjectionSnapshotQuery)({}),
            ),
          ),
        ),
      );
      yield* Deferred.await(liveDone);
      assert.sameMembers(
        published.map((value) => value.key),
        [
          "notification:notice",
          "blocker:block",
          "approval:thread:pending",
          "input:thread:question",
          `usage:usage-thread:${now}`,
          "approval:thread:request",
        ],
      );
      assert.sameMembers(cancelled, ["approval:thread:request"]);
      assert.strictEqual(published.find((value) => value.key === "blocker:block")?.kind, "request");
      assert.strictEqual(
        published.find((value) => value.key === "notification:notice")?.path,
        "/agents/host/agent",
      );
      // Alerts share one device slot per agent; each request keeps its own.
      assert.strictEqual(
        published.find((value) => value.key === "notification:notice")?.tag,
        "agent-alert:agent",
      );
      assert.isUndefined(published.find((value) => value.key === "blocker:block")?.tag);
      published.length = 0;
      yield* sql`UPDATE vm_agent_notifications SET read_at = ${now}`;
      yield* sql`UPDATE vm_agent_blockers SET resolved_at = ${now}`;
      yield* attention;
      assert.strictEqual(published.length, 0);
      yield* resolveBlockerPush;
      assert.include(cancelled, "blocker:block");
    }).pipe(Effect.provide(SqlitePersistenceMemory), Effect.scoped),
);

it.effect(
  "publishes Vibe attention pushes, skips reviewer-edit-cancelled, and cancels by exact event_key on resume",
  () =>
    Effect.gen(function* () {
      const published: PushAttention[] = [];
      const cancelled: string[] = [];
      const environmentId = EnvironmentId.make("host");
      const firstAt = "2026-06-01T12:00:00.000Z";
      const secondAt = "2026-06-01T12:05:00.000Z";
      const overviewDone = yield* Deferred.make<void>();

      const overviewStream = Stream.make(
        {
          overview: {
            boards: [
              {
                projectId: "proj-1",
                attentionItems: [
                  {
                    itemId: "item-cancelled",
                    kind: "reviewer-edit-cancelled",
                    at: firstAt,
                    title: "Cancelled",
                    message: "Auto-cancelled.",
                  },
                  {
                    itemId: "item-1",
                    kind: "stopped",
                    at: firstAt,
                    title: "Task One",
                    message: "A stop was requested.",
                  },
                ],
              },
            ],
          },
        },
        // Item resumes and clears from attentionItems -> stale alert must cancel by exact event_key.
        {
          overview: {
            boards: [
              {
                projectId: "proj-1",
                attentionItems: [],
              },
            ],
          },
        },
        // Genuine second terminal stop still publishes cleanly.
        {
          overview: {
            boards: [
              {
                projectId: "proj-1",
                attentionItems: [
                  {
                    itemId: "item-1",
                    kind: "turn-failed",
                    at: secondAt,
                    title: "Task One",
                    message: "Turn failed after retries exhausted.",
                  },
                ],
              },
            ],
          },
        },
      ).pipe(Stream.ensuring(Deferred.succeed(overviewDone, undefined).pipe(Effect.asVoid)));

      const { VibeBoards } = yield* Effect.promise(() => import("../vibe/VibeBoards.ts"));

      yield* Layer.build(
        WebPushReactorLive.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(WebPush)({
                publish: (value) =>
                  Effect.sync(() => {
                    published.push(value);
                  }),
                cancel: (key) =>
                  Effect.sync(() => {
                    cancelled.push(key);
                  }),
              }),
              Layer.mock(VmAgentWorkspace)({
                subscribeAttention: () => Effect.succeed(() => {}),
                subscribeBlockers: () => Effect.succeed(() => {}),
              }),
              Layer.mock(OrchestrationEngineService)({
                streamDomainEvents: Stream.empty,
              }),
              Layer.mock(ServerEnvironment)({ getEnvironmentId: Effect.succeed(environmentId) }),
              Layer.mock(ProjectionSnapshotQuery)({}),
              Layer.mock(VibeBoards)({
                store: undefined as never,
                git: undefined as never,
                overviewStream: overviewStream as never,
              }),
            ),
          ),
        ),
      );
      yield* Deferred.await(overviewDone);

      assert.deepEqual(
        published.map((value) => value.key),
        [`vibe:item-1:${firstAt}`, `vibe:item-1:${secondAt}`],
      );
      // A push says what to do, without the technical note.
      assert.deepEqual(
        published.map((value) => value.body),
        [
          "Task One: Solla does not know why this ticket stopped, so open its chat to check.",
          "Task One: The Builder ran into an error, so retry to let it carry on.",
        ],
      );
      assert.deepEqual(cancelled, [`vibe:item-1:${firstAt}`]);
    }).pipe(Effect.provide(SqlitePersistenceMemory), Effect.scoped),
);

it.effect(
  "suppresses usage-limit push during active recovery pendingWork and cancels stale usage push once session resumes running",
  () =>
    Effect.gen(function* () {
      const published: PushAttention[] = [];
      const cancelled: string[] = [];
      const environmentId = EnvironmentId.make("host");
      const threadId = ThreadId.make("thread-recovering-1");
      const recoveringThreadId = ThreadId.make("thread-pending-work-1");
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* sql`
        INSERT INTO projection_threads (
          thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode,
          branch, worktree_path, latest_turn_id, pending_work_kind, created_at, updated_at
        ) VALUES
          (${threadId}, 'proj-1', 'Chat 1', '{}', 'full-access', 'default', NULL, NULL, NULL, NULL, '2026-12-19T10:00:00.000Z', '2026-12-19T10:00:00.000Z'),
          (${recoveringThreadId}, 'proj-1', 'Chat 2', '{}', 'full-access', 'default', NULL, NULL, NULL, 'active-turn-recovery', '2026-12-19T10:00:00.000Z', '2026-12-19T10:00:00.000Z')
      `;
      const eventsDone = yield* Deferred.make<void>();
      const makeSessionEvent = (
        id: ThreadId,
        status: "error" | "running",
        lastError: string | null,
        updatedAt: string,
        activeTurnId: string | null,
      ) =>
        ({
          sequence: 1,
          eventId: EventId.make(`ev-${id}-${status}`),
          aggregateKind: "thread",
          aggregateId: id,
          occurredAt: updatedAt,
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "thread.session-set",
          payload: {
            threadId: id,
            session: {
              threadId: id,
              status,
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId,
              lastError,
              updatedAt,
            },
          },
        }) as unknown as OrchestrationEvent;

      const streamDomainEvents = Stream.make(
        // Recovering thread with pendingWork must NOT emit a usage push.
        makeSessionEvent(
          recoveringThreadId,
          "error",
          "Rate limit exceeded (429)",
          "2026-12-19T10:01:00.000Z",
          null,
        ),
        // Regular paused thread emits a usage push, then cancels it once running resumes.
        makeSessionEvent(
          threadId,
          "error",
          "Rate limit exceeded (429)",
          "2026-12-19T10:02:00.000Z",
          null,
        ),
        makeSessionEvent(threadId, "running", null, "2026-12-19T10:03:00.000Z", "turn-resumed-1"),
      ).pipe(Stream.ensuring(Deferred.succeed(eventsDone, undefined).pipe(Effect.asVoid)));

      yield* Layer.build(
        WebPushReactorLive.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(WebPush)({
                publish: (value) =>
                  Effect.sync(() => {
                    published.push(value);
                  }),
                cancel: (key) =>
                  Effect.sync(() => {
                    cancelled.push(key);
                  }),
              }),
              Layer.mock(VmAgentWorkspace)({
                subscribeAttention: () => Effect.succeed(() => {}),
                subscribeBlockers: () => Effect.succeed(() => {}),
              }),
              Layer.mock(OrchestrationEngineService)({
                streamDomainEvents,
              }),
              Layer.mock(ServerEnvironment)({
                getEnvironmentId: Effect.succeed(environmentId),
              }),
              Layer.mock(ProjectionSnapshotQuery)({}),
            ),
          ),
        ),
      );
      yield* Deferred.await(eventsDone);
      assert.deepStrictEqual(
        published.map((item) => item.key),
        [`usage:${threadId}:2026-12-19T10:02:00.000Z`],
      );
      assert.deepStrictEqual(cancelled, [`usage:${threadId}:2026-12-19T10:02:00.000Z`]);
    }).pipe(Effect.provide(SqlitePersistenceMemory), Effect.scoped),
);

it.effect(
  "publishes a Vibe paused-deploy usage-limit push and cancels it when the deploy resumes",
  () =>
    Effect.gen(function* () {
      const published: PushAttention[] = [];
      const cancelled: string[] = [];
      const environmentId = EnvironmentId.make("host");
      const pausedAt = "2026-12-28T15:00:00.000Z";
      const overviewDone = yield* Deferred.make<void>();

      const overviewStream = Stream.make(
        {
          overview: {
            boards: [
              {
                projectId: "proj-1",
                pausedDeploys: [
                  {
                    releaseId: "rel-paused-1",
                    releaseVersion: "v0.1.99",
                    deployThreadId: "vibe-deploy:proj-1",
                    reason: "usage-limit",
                    message: "Deploy Agent paused on a provider usage limit.",
                    at: pausedAt,
                  },
                ],
              },
            ],
          },
        },
        {
          overview: {
            boards: [
              {
                projectId: "proj-1",
                pausedDeploys: [],
              },
            ],
          },
        },
      ).pipe(Stream.ensuring(Deferred.succeed(overviewDone, undefined).pipe(Effect.asVoid)));

      const { VibeBoards } = yield* Effect.promise(() => import("../vibe/VibeBoards.ts"));

      yield* Layer.build(
        WebPushReactorLive.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(WebPush)({
                publish: (value) =>
                  Effect.sync(() => {
                    published.push(value);
                  }),
                cancel: (key) =>
                  Effect.sync(() => {
                    cancelled.push(key);
                  }),
              }),
              Layer.mock(VmAgentWorkspace)({
                subscribeAttention: () => Effect.succeed(() => {}),
                subscribeBlockers: () => Effect.succeed(() => {}),
              }),
              Layer.mock(OrchestrationEngineService)({
                streamDomainEvents: Stream.empty,
              }),
              Layer.mock(ServerEnvironment)({ getEnvironmentId: Effect.succeed(environmentId) }),
              Layer.mock(ProjectionSnapshotQuery)({}),
              Layer.mock(VibeBoards)({
                store: undefined as never,
                git: undefined as never,
                overviewStream: overviewStream as never,
              }),
            ),
          ),
        ),
      );

      yield* Deferred.await(overviewDone);
      assert.strictEqual(published.length, 1);
      assert.strictEqual(published[0]?.key, `vibe-deploy-paused:rel-paused-1:${pausedAt}`);
      assert.strictEqual(published[0]?.tag, "vibe-deploy-paused:rel-paused-1");
      assert.strictEqual(published[0]?.title, "Deploy paused on usage limit");
      assert.include(published[0]?.body ?? "", "Merge v0.1.99");
      assert.deepStrictEqual(cancelled, [`vibe-deploy-paused:rel-paused-1:${pausedAt}`]);
    }).pipe(Effect.provide(SqlitePersistenceMemory), Effect.scoped),
);
