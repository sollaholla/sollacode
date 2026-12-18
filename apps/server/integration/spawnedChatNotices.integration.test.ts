/**
 * Notices about chats started with `project_chat`, over the real engine,
 * projection, scheduler and reactors.
 *
 * The unit tests give the notice service thread shells built by hand. These
 * prove the shells the projection really produces, at the moments it really
 * publishes events, lead to the right notice: none while a chat is working or
 * about to go on, and exactly one once it has stopped.
 *
 * Agent mode is not driven here: the harness does not run its continuations.
 * The rule it relies on (a queued continuation reads as working) is covered
 * in `spawnedChats.test.ts` and `SpawnedChatNotices.test.ts`.
 */
import { defaultInstanceIdForDriver } from "@t3tools/shared/providerDriver";
import {
  ApprovalRequestId,
  CommandId,
  DEFAULT_MODEL,
  DEFAULT_MODEL_BY_PROVIDER,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ThreadId,
  type OrchestrationThread,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { SPAWNED_CHAT_NOTICE_MESSAGE_ID_PREFIX } from "@t3tools/shared/spawnedChats";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { OrchestrationEngineService } from "../src/orchestration/Services/OrchestrationEngine.ts";
import { VmAgentStore } from "../src/persistence/Services/VmAgents.ts";
import { ProviderRegistry } from "../src/provider/Services/ProviderRegistry.ts";
import * as SpawnedChatNotices from "../src/spawnedChats/SpawnedChatNotices.ts";
import { processSpawnedChats, recordSpawnedChat } from "../src/spawnedChats/SpawnedChatWatches.ts";
import {
  makeOrchestrationIntegrationHarness,
  type OrchestrationIntegrationHarness,
} from "./OrchestrationEngineHarness.integration.ts";
import type {
  FixtureProviderRuntimeEvent,
  TestTurnResponse,
} from "./TestProviderAdapter.integration.ts";

const PROVIDER = ProviderDriverKind.make("codex");
const PROJECT_ID = ProjectId.make("project-1");
const STARTER = ThreadId.make("thread-starter");
const STARTED = ThreadId.make("thread-started");
const AT = "2026-05-01T00:00:00.000Z";

let eventCount = 0;
const fixture = (
  threadId: ThreadId,
  event: { readonly type: string } & Record<string, unknown>,
): FixtureProviderRuntimeEvent => ({
  eventId: EventId.make(`evt-${++eventCount}`),
  provider: PROVIDER,
  createdAt: AT,
  threadId,
  turnId: "fixture-turn",
  ...event,
});

/** A turn that says one thing and ends. */
const replies = (threadId: ThreadId, text: string): TestTurnResponse => ({
  events: [
    fixture(threadId, { type: "turn.started" }),
    fixture(threadId, { type: "message.delta", delta: text }),
    fixture(threadId, { type: "turn.completed", status: "completed" }),
  ],
});

const withHarness = <A, E>(
  use: (harness: OrchestrationIntegrationHarness) => Effect.Effect<A, E>,
  options: { readonly liveSteeringUnsupported?: boolean } = {},
) =>
  Effect.acquireUseRelease(
    makeOrchestrationIntegrationHarness({ provider: PROVIDER, ...options }),
    use,
    (harness) => harness.dispose,
  ).pipe(Effect.provide(NodeServices.layer));

/** Two chats, the second watched for the first, and the notice service running. */
const seed = (harness: OrchestrationIntegrationHarness) =>
  Effect.gen(function* () {
    const modelSelection = {
      instanceId: defaultInstanceIdForDriver(PROVIDER),
      model: DEFAULT_MODEL_BY_PROVIDER[PROVIDER] ?? DEFAULT_MODEL,
    };
    yield* harness.engine.dispatch({
      type: "project.create",
      commandId: CommandId.make("cmd-project-create"),
      projectId: PROJECT_ID,
      title: "Acme site",
      workspaceRoot: harness.workspaceDir,
      defaultModelSelection: modelSelection,
      createdAt: AT,
    });
    for (const [threadId, title, interactionMode] of [
      [STARTER, "Main chat", "default"],
      [STARTED, "Fix the login test", "default"],
    ] as const) {
      yield* harness.engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`cmd-create-${threadId}`),
        threadId,
        projectId: PROJECT_ID,
        title,
        modelSelection,
        interactionMode,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: harness.workspaceDir,
        ...(threadId === STARTED ? { createdByThreadId: STARTER } : {}),
        createdAt: AT,
      });
    }
    yield* harness.run(
      Effect.gen(function* () {
        yield* recordSpawnedChat({
          childThreadId: STARTED,
          spawnerThreadId: STARTER,
          createdAt: AT,
        });
        // The quiet period, shortened: these turns settle quickly locally, while leaving
        // enough headroom for turn-replacement handoff on loaded CI runners.
        yield* Layer.build(SpawnedChatNotices.makeLayer({ settleMillis: 450 }));
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(VmAgentStore)({ getByThreadId: () => Effect.succeed(Option.none()) }),
            Layer.mock(ProviderRegistry)({ getProviders: Effect.succeed([]) }),
          ),
        ),
      ),
    );
    // What the starter says when it is told.
    yield* harness.adapterHarness!.queueTurnResponseForThread(STARTER, replies(STARTER, "Noted."));
  });

const giveTask = (harness: OrchestrationIntegrationHarness, text: string, id = "task") =>
  harness.engine.dispatch({
    type: "thread.turn.start",
    commandId: CommandId.make(`cmd-${id}`),
    threadId: STARTED,
    message: {
      messageId: MessageId.make(`msg-${id}`),
      role: "user",
      senderThreadId: STARTER,
      senderThreadTitle: "Main chat",
      text,
      attachments: [],
    },
    interactionMode: "default",
    runtimeMode: "approval-required",
    createdAt: AT,
  });

/** Where in the event log a message was written, by the start of its id. */
const messageSequence = (harness: OrchestrationIntegrationHarness, idPrefix: string) =>
  harness.run(
    Effect.gen(function* () {
      const engine = yield* OrchestrationEngineService;
      const events = Array.from(yield* Stream.runCollect(engine.readEvents(0)));
      return (
        events.findLast(
          (event) =>
            event.type === "thread.message-sent" &&
            !event.payload.streaming &&
            event.payload.messageId.startsWith(idPrefix),
        )?.sequence ?? null
      );
    }),
  );

const noticesIn = (thread: OrchestrationThread) =>
  thread.messages.filter((message) => message.id.startsWith(SPAWNED_CHAT_NOTICE_MESSAGE_ID_PREFIX));

/** The starter once it has been told `count` times and has answered the last. */
const starterTold = (harness: OrchestrationIntegrationHarness, count: number) =>
  harness.waitForThread(
    STARTER,
    (thread) =>
      noticesIn(thread).length >= count &&
      thread.messages.some((message) => message.role === "assistant" && !message.streaming) &&
      thread.session?.status === "ready",
  );

const startedRunning = (harness: OrchestrationIntegrationHarness) =>
  harness.waitForThread(
    STARTED,
    (thread) => thread.session?.status === "running" && thread.session.activeTurnId != null,
  );

it.live("tells the starter once, with the finished reply, as a message from that chat", () =>
  withHarness((harness) =>
    Effect.gen(function* () {
      yield* seed(harness);
      yield* harness.adapterHarness!.queueTurnResponseForThread(
        STARTED,
        replies(STARTED, "All 12 tests pass now.\n"),
      );
      yield* giveTask(harness, "Fix the login test.");

      const starter = yield* starterTold(harness, 1);
      const [notice, ...others] = noticesIn(starter);
      assert.deepStrictEqual(others, []);
      assert.strictEqual(notice?.senderThreadId, STARTED);
      assert.strictEqual(notice?.senderThreadTitle, "Fix the login test");
      assert.include(notice?.text, "[Chat finished: Fix the login test]");
      assert.include(notice?.text, "All 12 tests pass now.");
      assert.include(notice?.text, "It is not in Agent mode");
      assert.match(processSpawnedChats.byChild.get(STARTED)?.lastNoticeKey ?? "", /^ended:/);
    }),
  ),
);

it.live("reports a failed turn as blocked, not finished", () =>
  withHarness((harness) =>
    Effect.gen(function* () {
      yield* seed(harness);
      yield* harness.adapterHarness!.queueTurnResponseForThread(STARTED, {
        events: [
          fixture(STARTED, { type: "turn.started" }),
          fixture(STARTED, {
            type: "content.delta",
            payload: { streamKind: "assistant_text", delta: "Partial output.\n" },
          }),
          fixture(STARTED, {
            type: "runtime.error",
            payload: { message: "Sandbox command failed." },
          }),
          fixture(STARTED, {
            type: "turn.completed",
            payload: { state: "failed", errorMessage: "Sandbox command failed." },
          }),
        ],
      });
      yield* giveTask(harness, "Run the risky command.");

      const starter = yield* starterTold(harness, 1);
      const [notice, ...others] = noticesIn(starter);
      assert.deepStrictEqual(others, []);
      assert.include(notice?.text, "[Chat blocked: Fix the login test]");
      assert.include(notice?.text, "Sandbox command failed.");
    }),
  ),
);

it.live("reports a chat waiting on an approval while its turn runs, then how it ended", () =>
  withHarness((harness) =>
    Effect.gen(function* () {
      yield* seed(harness);
      const requestId = ApprovalRequestId.make("req-approval-1");
      yield* harness.adapterHarness!.queueTurnResponseForThread(STARTED, {
        events: [
          fixture(STARTED, { type: "turn.started" }),
          fixture(STARTED, {
            type: "approval.requested",
            requestId,
            requestKind: "command",
            detail: "Approve command execution",
          }),
        ],
        leaveTurnOpen: true,
      });
      yield* harness.adapterHarness!.queueTurnResponseForThread(STARTER, replies(STARTER, "Ok."));
      yield* giveTask(harness, "Run the command that needs approval.");

      const waiting = noticesIn(yield* starterTold(harness, 1));
      assert.strictEqual(waiting.length, 1);
      assert.include(waiting[0]?.text, "[Chat waiting: Fix the login test]");
      assert.include(waiting[0]?.text, "waiting for an approval");

      // Answered: the chat works on, which is not news.
      yield* harness.engine.dispatch({
        type: "thread.approval.respond",
        commandId: CommandId.make("cmd-approval-respond"),
        threadId: STARTED,
        requestId,
        decision: "accept",
        createdAt: AT,
      });
      yield* harness.waitForPendingApproval(requestId, (row) => row.status === "resolved");
      yield* startedRunning(harness);

      yield* harness.engine.dispatch({
        type: "thread.turn.interrupt",
        commandId: CommandId.make("cmd-interrupt"),
        threadId: STARTED,
        createdAt: AT,
      });
      const all = noticesIn(yield* starterTold(harness, 2));
      assert.strictEqual(all.length, 2);
      assert.include(all[1]?.text, "[Chat finished: Fix the login test]");
    }),
  ),
);

it.live(
  "does not call a turn finished when a follow-up replaced it on an unsteerable provider",
  () =>
    withHarness(
      (harness) =>
        Effect.gen(function* () {
          yield* seed(harness);
          yield* harness.adapterHarness!.queueTurnResponseForThread(STARTED, {
            events: [
              fixture(STARTED, { type: "turn.started" }),
              fixture(STARTED, { type: "message.delta", delta: "Half an answer.\n" }),
            ],
            leaveTurnOpen: true,
          });
          yield* giveTask(harness, "Fix the login test.");
          yield* startedRunning(harness);

          // The message cannot join the running turn, so it ends that turn and
          // runs as the next one. Only that next turn's end is the chat's end.
          yield* harness.adapterHarness!.queueTurnResponseForThread(
            STARTED,
            replies(STARTED, "Both tests pass now.\n"),
          );
          yield* giveTask(harness, "Fix the signup test too.", "follow-up");

          const starter = yield* starterTold(harness, 1);
          // One notice, and not before the turn that replaced the first had
          // written its reply: the first turn's end was never announced.
          assert.strictEqual(noticesIn(starter).length, 1);
          const replied = yield* messageSequence(harness, "assistant:turn-2");
          const told = yield* messageSequence(harness, SPAWNED_CHAT_NOTICE_MESSAGE_ID_PREFIX);
          assert.isNotNull(replied);
          assert.isNotNull(told);
          assert.isAbove(told ?? 0, replied ?? 0);
        }),
      { liveSteeringUnsupported: true },
    ),
);
