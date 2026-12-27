import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  type OrchestrationCommand,
  type OrchestrationEvent,
  type OrchestrationThread,
  type OrchestrationThreadShell,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type VmAgent,
} from "@t3tools/contracts";
import { Effect, Layer, Option, Stream } from "effect";
import { SqlClient } from "effect/unstable/sql";
import { describe } from "vite-plus/test";

import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { VmAgentStore } from "../persistence/Services/VmAgents.ts";
import { ProviderRegistry } from "../provider/Services/ProviderRegistry.ts";
import { ProviderService } from "../provider/Services/ProviderService.ts";
import {
  beginAskWait,
  endAskWait,
  noteAskAnswered,
  noteAskReported,
  type AskWaits,
} from "./askWaits.ts";
import { waitingBoard } from "../vibe/testing/waitingBoard.ts";
import type { BuilderMessage } from "../vibe/waits.ts";
import { makeSpawnedChatNotices, threadEventCause } from "./SpawnedChatNotices.ts";
import { makeSpawnedChatIndex, recordSpawnedChat } from "./SpawnedChatWatches.ts";

const SPAWNER = "thread-spawner";
const CHILD = "thread-child";

type Shell = OrchestrationThreadShell;

const shell = (id: string, overrides: Record<string, unknown> = {}): Shell =>
  ({
    id,
    projectId: "project-1",
    title: id === CHILD ? "Fix the login test" : "Main chat",
    modelSelection: { instanceId: "claudeAgent", model: "claude-opus" },
    runtimeMode: "auto",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    latestTurn: null,
    createdAt: "2026-01-02T09:00:00.000Z",
    updatedAt: "2026-01-02T09:00:00.000Z",
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    pendingWork: null,
    session: null,
    latestUserMessageAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    ...overrides,
  }) as unknown as Shell;

const settled = (turnId: string, state = "completed") => ({
  latestTurn: {
    turnId,
    state,
    requestedAt: "2026-01-02T09:59:00.000Z",
    startedAt: "2026-01-02T09:59:00.000Z",
    completedAt: "2026-01-02T09:59:30.000Z",
    assistantMessageId: null,
  },
  session: { status: "ready", activeTurnId: null, lastError: null },
});

const running = (turnId: string) => ({
  latestTurn: {
    turnId,
    state: "running",
    requestedAt: "2026-01-02T09:59:00.000Z",
    startedAt: "2026-01-02T09:59:00.000Z",
    completedAt: null,
    assistantMessageId: null,
  },
  session: { status: "running", activeTurnId: turnId, lastError: null },
});

const reply = (turnId: string, text: string) => ({
  id: `m-${turnId}`,
  role: "assistant",
  text,
  turnId,
  streaming: false,
  createdAt: "2026-01-02T09:59:20.000Z",
  updatedAt: "2026-01-02T09:59:20.000Z",
});

interface World {
  readonly threads: Map<string, Shell>;
  readonly messages: Map<string, ReadonlyArray<unknown>>;
  readonly commands: OrchestrationCommand[];
  /** Provider instances that cannot take a message mid-turn. */
  readonly unsteerable: Set<string>;
  /** The status of the agent whose chat a thread is, for threads that are one. */
  readonly agentStatus: Map<string, string>;
  readonly providers: ServerProvider[];
  readonly askWaits: AskWaits;
}

const scenario = <A, E, R>(
  run: (
    world: World,
    notices: Effect.Success<ReturnType<typeof makeSpawnedChatNotices>>,
    index: ReturnType<typeof makeSpawnedChatIndex>,
  ) => Effect.Effect<A, E, R>,
  /** What a board keeps for a waiting ticket's Builder. */
  kept: Array<BuilderMessage> = [],
) => {
  const world: World = {
    threads: new Map([
      [SPAWNER, shell(SPAWNER)],
      [CHILD, shell(CHILD)],
    ]),
    messages: new Map(),
    commands: [],
    unsteerable: new Set(),
    agentStatus: new Map(),
    providers: [],
    askWaits: { live: new Map(), answered: new Map(), reported: new Map() },
  };
  const index = makeSpawnedChatIndex();
  return Effect.gen(function* () {
    yield* recordSpawnedChat(
      { childThreadId: CHILD, spawnerThreadId: SPAWNER, createdAt: "2026-01-02T09:58:00.000Z" },
      index,
    );
    const notices = yield* makeSpawnedChatNotices({ index, askWaits: world.askWaits });
    return yield* run(world, notices, index);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.mock(OrchestrationEngineService)({
          dispatch: (command) =>
            Effect.sync(() => {
              // The engine answers a repeated command id with its first receipt.
              if (!world.commands.some((seen) => seen.commandId === command.commandId)) {
                world.commands.push(command);
              }
              return { sequence: world.commands.length };
            }),
          readEvents: () => Stream.empty,
          streamDomainEvents: Stream.empty,
        }),
        Layer.mock(ProjectionSnapshotQuery)({
          getThreadShellById: (threadId) =>
            Effect.succeed(Option.fromNullishOr(world.threads.get(threadId))),
          getThreadDetailById: (threadId) =>
            Effect.succeed(
              Option.some({
                messages: world.messages.get(threadId) ?? [],
              } as unknown as OrchestrationThread),
            ),
        }),
        Layer.mock(ProviderService)({
          getCapabilities: (instanceId) =>
            Effect.succeed({
              liveSteering: world.unsteerable.has(instanceId) ? "unsupported" : "native",
            } as never),
        }),
        Layer.mock(ProviderRegistry)({
          getProviders: Effect.sync(() => world.providers),
        }),
        Layer.mock(VmAgentStore)({
          getByThreadId: (threadId) =>
            Effect.succeed(
              Option.map(
                Option.fromNullishOr(world.agentStatus.get(threadId)),
                (status) => ({ name: "Scout", status }) as unknown as VmAgent,
              ),
            ),
        }),
        waitingBoard(kept),
        SqlitePersistenceMemory,
        NodeServices.layer,
      ),
    ),
  );
};

const set = (world: World, id: string, overrides: Record<string, unknown>) =>
  world.threads.set(id, shell(id, overrides));

const notices = (world: World) =>
  world.commands.flatMap((command) => (command.type === "thread.turn.start" ? [command] : []));

describe("spawned chat notices", () => {
  it.effect("keeps the notice for a waiting Vibe ticket that started the chat, once", () => {
    const kept: Array<BuilderMessage> = [];
    const builder = "vibe-item:item-1:abc";
    const helper = "thread-helper";
    return scenario(
      (world, service, index) =>
        Effect.gen(function* () {
          world.threads.set(builder, shell(builder));
          yield* recordSpawnedChat(
            {
              childThreadId: helper,
              spawnerThreadId: builder,
              createdAt: "2026-01-02T09:58:00.000Z",
            },
            index,
          );
          set(world, helper, settled("turn-1"));
          world.messages.set(helper, [reply("turn-1", "All ten scans passed.")]);
          yield* service.evaluate(helper, false);
          yield* service.evaluate(helper, true);
          assert.isEmpty(notices(world));
          assert.lengthOf(kept, 1);
          assert.strictEqual(kept[0]!.threadId, builder);
          assert.strictEqual(kept[0]!.senderThreadId, helper);
          assert.include(kept[0]!.text, "All ten scans passed.");
        }),
      kept,
    );
  });

  it.effect("tells the starter once when the chat finishes, as a message from that chat", () =>
    scenario((world, service) =>
      Effect.gen(function* () {
        set(world, CHILD, running("turn-1"));
        yield* service.evaluate(CHILD, false);
        assert.strictEqual(notices(world).length, 0);

        set(world, CHILD, settled("turn-1"));
        world.messages.set(CHILD, [reply("turn-1", "All 12 tests pass now.")]);
        yield* service.evaluate(CHILD, false);
        yield* service.evaluate(CHILD, true);
        const sent = notices(world);
        assert.strictEqual(sent.length, 1);
        const [notice] = sent;
        assert.strictEqual(notice?.threadId, SPAWNER);
        assert.strictEqual(notice?.message.senderThreadId, CHILD);
        assert.strictEqual(notice?.message.senderThreadTitle, "Fix the login test");
        assert.strictEqual(
          notice?.message.messageId,
          `spawned-chat-notice:ended:${CHILD}:ended:turn-1`,
        );
        assert.include(notice?.message.text, "[Chat finished: Fix the login test]");
        assert.include(notice?.message.text, "All 12 tests pass now.");
        assert.include(notice?.message.text, "not in Agent mode");

        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ key: string | null }>`
          SELECT last_notice_key AS key FROM spawned_chat_watches
          WHERE child_thread_id = ${CHILD}
        `;
        assert.deepStrictEqual(rows, [{ key: "ended:turn-1" }]);
      }),
    ),
  );

  it.effect(
    "announces nothing on one event: it glances, and looks again once the chat is quiet",
    () =>
      scenario((world, service) =>
        Effect.gen(function* () {
          // The session settled; the final reply is written a moment later.
          set(world, CHILD, settled("turn-1"));
          assert.isTrue(yield* service.touched(CHILD));
          assert.strictEqual(notices(world).length, 0);
          world.messages.set(CHILD, [reply("turn-1", "All 12 tests pass now.")]);
          assert.isTrue(yield* service.touched(CHILD));
          assert.strictEqual(notices(world).length, 0);

          // Quiet since: the look that announces.
          assert.isFalse(yield* service.evaluate(CHILD, false));
          assert.include(notices(world)[0]?.message.text, "All 12 tests pass now.");

          // A chat that is plainly working needs no second look.
          set(world, CHILD, running("turn-2"));
          assert.isFalse(yield* service.touched(CHILD));
        }),
      ),
  );

  it.effect("follows an Agent-mode chat through its continuations to its last turn", () =>
    scenario((world, service) =>
      Effect.gen(function* () {
        set(world, CHILD, {
          ...settled("turn-1"),
          interactionMode: "agent",
          pendingWork: { kind: "agent-continuation", state: "pending", since: "x" },
        });
        world.messages.set(CHILD, [reply("turn-1", "Step one done, continuing.")]);
        assert.isFalse(yield* service.touched(CHILD));
        yield* service.evaluate(CHILD, false);
        assert.strictEqual(notices(world).length, 0);

        set(world, CHILD, { ...settled("turn-2"), interactionMode: "agent" });
        world.messages.set(CHILD, [reply("turn-2", "Everything is done.\n\nAGENT_STOP")]);
        yield* service.evaluate(CHILD, false);
        assert.strictEqual(notices(world).length, 1);
        assert.include(notices(world)[0]?.message.text, "It was in Agent mode and has stopped");
      }),
    ),
  );

  it.effect("says nothing about a turn a restart cut off until the scheduler gives up on it", () =>
    scenario((world, service) =>
      Effect.gen(function* () {
        set(world, CHILD, {
          ...settled("turn-1", "incomplete"),
          pendingWork: { kind: "startup-resume", state: "pending", since: "x" },
        });
        yield* service.evaluate(CHILD, false);
        yield* service.evaluate(CHILD, true);
        set(world, CHILD, settled("turn-1", "incomplete"));
        yield* service.evaluate(CHILD, false);
        assert.strictEqual(notices(world).length, 0);
        yield* service.evaluate(CHILD, true);
        assert.include(notices(world)[0]?.message.text, "ended unexpectedly and was not resumed");
      }),
    ),
  );

  it.effect("announces each wait, including a second one in the same turn", () =>
    scenario((world, service) =>
      Effect.gen(function* () {
        set(world, CHILD, { ...running("turn-1"), hasPendingUserInput: true });
        yield* service.evaluate(CHILD, false);
        yield* service.evaluate(CHILD, false);
        assert.strictEqual(notices(world).length, 1);
        assert.include(notices(world)[0]?.message.text, "[Chat waiting: Fix the login test]");

        set(world, CHILD, running("turn-1"));
        yield* service.evaluate(CHILD, false);
        set(world, CHILD, { ...running("turn-1"), hasPendingUserInput: true });
        yield* service.evaluate(CHILD, false);
        const ids = notices(world).map((notice) => notice.message.messageId);
        assert.strictEqual(ids.length, 2);
        assert.notStrictEqual(ids[0], ids[1]);
      }),
    ),
  );

  it.effect("reports a failed turn with its error, and a first turn that never began", () =>
    scenario((world, service) =>
      Effect.gen(function* () {
        // No turn yet, and its first is queued: nothing to say.
        set(world, CHILD, { pendingWork: { kind: "turn-start", state: "pending", since: "x" } });
        yield* service.evaluate(CHILD, false);
        assert.strictEqual(notices(world).length, 0);
        // Still no turn once nothing is queued and it has been quiet.
        set(world, CHILD, {});
        yield* service.evaluate(CHILD, false);
        assert.include(notices(world)[0]?.message.text, "could not start");

        set(world, CHILD, {
          ...settled("turn-1", "error"),
          session: { status: "error", activeTurnId: null, lastError: "provider process crashed" },
        });
        yield* service.evaluate(CHILD, false);
        assert.include(
          notices(world)[1]?.message.text,
          "failed and stopped: provider process crashed",
        );
      }),
    ),
  );

  it.effect("holds a notice for a busy starter that cannot take a message mid-turn", () =>
    scenario((world, service) =>
      Effect.gen(function* () {
        world.unsteerable.add("antigravity");
        set(world, SPAWNER, {
          ...running("spawner-turn"),
          modelSelection: { instanceId: "antigravity", model: "gemini" },
        });
        set(world, CHILD, settled("turn-1"));
        yield* service.evaluate(CHILD, false);
        assert.strictEqual(notices(world).length, 0);
        assert.strictEqual(service.heldCount(), 1);

        // Still busy: an event on the starter does not release it.
        yield* service.touched(SPAWNER);
        assert.strictEqual(notices(world).length, 0);

        // Its turn has settled. More work queued behind it (an Agent-mode
        // continuation) does not keep the notice back: nothing is in flight.
        set(world, SPAWNER, {
          ...settled("spawner-turn"),
          modelSelection: { instanceId: "antigravity", model: "gemini" },
          pendingWork: { kind: "agent-continuation", state: "pending", since: "x" },
        });
        yield* service.touched(SPAWNER);
        assert.strictEqual(notices(world).length, 1);
        assert.strictEqual(service.heldCount(), 0);
      }),
    ),
  );

  it.effect("sends straight into a busy starter that can be steered", () =>
    scenario((world, service) =>
      Effect.gen(function* () {
        set(world, SPAWNER, running("spawner-turn"));
        set(world, CHILD, settled("turn-1"));
        yield* service.evaluate(CHILD, false);
        assert.strictEqual(notices(world).length, 1);
      }),
    ),
  );

  it.effect("does not repeat what the starter's own waiting ask brought back", () =>
    scenario((world, service, index) =>
      Effect.gen(function* () {
        set(world, CHILD, settled("turn-1"));
        beginAskWait(CHILD, SPAWNER, world.askWaits, index);
        yield* service.evaluate(CHILD, false);
        assert.strictEqual(notices(world).length, 0);
        noteAskAnswered(CHILD, SPAWNER, "turn-1", world.askWaits, index);
        endAskWait(CHILD, SPAWNER, world.askWaits);
        yield* service.evaluate(CHILD, false);
        assert.strictEqual(notices(world).length, 0);

        // The next turn is news again.
        set(world, CHILD, settled("turn-2"));
        yield* service.evaluate(CHILD, false);
        assert.strictEqual(notices(world).length, 1);
      }),
    ),
  );

  it.effect("still tells a starter whose waiting ask gave up before the reply", () =>
    scenario((world, service, index) =>
      Effect.gen(function* () {
        set(world, CHILD, settled("turn-1"));
        beginAskWait(CHILD, SPAWNER, world.askWaits, index);
        yield* service.evaluate(CHILD, false);
        assert.strictEqual(notices(world).length, 0);
        assert.strictEqual(service.heldCount(), 1);
        // The ask timed out without the reply. The starter's next event sends it.
        endAskWait(CHILD, SPAWNER, world.askWaits);
        yield* service.touched(SPAWNER);
        assert.strictEqual(notices(world).length, 1);
        assert.strictEqual(service.heldCount(), 0);
      }),
    ),
  );

  it.effect("does not wake a stopped agent's chat, and tells it once it is running again", () =>
    scenario((world, service) =>
      Effect.gen(function* () {
        world.agentStatus.set(SPAWNER, "stopped");
        set(world, CHILD, settled("turn-1"));
        yield* service.evaluate(CHILD, false);
        assert.strictEqual(notices(world).length, 0);
        assert.strictEqual(service.heldCount(), 1);

        // Still stopped: its own events change nothing.
        yield* service.touched(SPAWNER);
        assert.strictEqual(notices(world).length, 0);

        world.agentStatus.set(SPAWNER, "running");
        yield* service.touched(SPAWNER);
        assert.strictEqual(notices(world).length, 1);
        assert.strictEqual(service.heldCount(), 0);
      }),
    ),
  );

  it.effect("says nothing about an archived chat, and resumes when it is restored", () =>
    scenario((world, service, index) =>
      Effect.gen(function* () {
        set(world, CHILD, { ...settled("turn-1"), archivedAt: "2026-01-02T10:00:00.000Z" });
        yield* service.evaluate(CHILD, false);
        assert.strictEqual(notices(world).length, 0);
        // Still marked as a started chat, so it cannot start chats of its own.
        assert.strictEqual(index.byChild.size, 1);

        set(world, SPAWNER, { archivedAt: "2026-01-02T10:00:00.000Z" });
        set(world, CHILD, settled("turn-1"));
        yield* service.evaluate(CHILD, false);
        assert.strictEqual(notices(world).length, 0);
        assert.strictEqual(index.byChild.size, 1);

        set(world, SPAWNER, {});
        yield* service.evaluate(CHILD, false);
        assert.strictEqual(notices(world).length, 1);
      }),
    ),
  );

  it.effect("stops watching a chat that was deleted", () =>
    scenario((world, service, index) =>
      Effect.gen(function* () {
        world.threads.delete(CHILD);
        yield* service.evaluate(CHILD, false);
        assert.strictEqual(notices(world).length, 0);
        assert.strictEqual(index.byChild.size, 0);
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql`SELECT child_thread_id FROM spawned_chat_watches`;
        assert.strictEqual(rows.length, 0);
      }),
    ),
  );

  it.effect("skips a look for events that cannot change a chat's state", () =>
    scenario((world, service) =>
      Effect.gen(function* () {
        set(world, CHILD, settled("turn-1"));
        assert.isFalse(yield* service.touched(CHILD, false));
        assert.isTrue(yield* service.touched(CHILD, true));
        assert.strictEqual(notices(world).length, 0);
      }),
    ),
  );

  it("reads which events can change a chat's state", () => {
    const event = (type: string, payload: unknown, aggregateKind = "thread") =>
      ({ type, payload, aggregateKind, aggregateId: CHILD }) as unknown as OrchestrationEvent;
    const activity = (kind: string) =>
      threadEventCause(event("thread.activity-appended", { activity: { kind } }));
    assert.strictEqual(threadEventCause(event("project.created", {}, "project")), null);
    assert.deepStrictEqual(threadEventCause(event("thread.session-set", {})), {
      threadId: CHILD,
      canChangeState: true,
    });
    assert.strictEqual(
      threadEventCause(event("thread.message-sent", { streaming: true }))?.canChangeState,
      false,
    );
    assert.strictEqual(
      threadEventCause(event("thread.message-sent", { streaming: false }))?.canChangeState,
      true,
    );
    for (const kind of ["tool.updated", "tool.completed", "reasoning.updated"]) {
      assert.strictEqual(activity(kind)?.canChangeState, false, kind);
    }
    // An approval, a question, and the last background task all change it.
    for (const kind of ["approval.requested", "user-input.resolved", "task.completed"]) {
      assert.strictEqual(activity(kind)?.canChangeState, true, kind);
    }
  });

  it.effect(
    "notifies the starter with clear usage-limit context, reset time, and do-not-retry guidance when a child pauses on a usage limit",
    () =>
      scenario((world, service) =>
        Effect.gen(function* () {
          const resetAt = "2099-08-20T12:00:00.000Z";
          world.providers.push(
            {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              driver: ProviderDriverKind.make("claudeAgent"),
              displayName: "Claude",
              enabled: true,
              installed: true,
              version: "1.0.0",
              status: "ready",
              auth: { status: "authenticated", label: "Work" },
              checkedAt: "2026-01-02T09:59:00.000Z",
              availability: "available",
              accountUsageReportedAt: "2026-01-02T09:59:00.000Z",
              accountUsage: {
                rate_limits: { seven_day: { utilization: 100, resets_at: resetAt } },
              },
              models: [],
              slashCommands: [],
              skills: [],
            },
            {
              instanceId: ProviderInstanceId.make("codex"),
              driver: ProviderDriverKind.make("codex"),
              displayName: "Codex",
              enabled: true,
              installed: true,
              version: "1.0.0",
              status: "ready",
              auth: { status: "authenticated" },
              checkedAt: "2026-01-02T09:59:00.000Z",
              availability: "available",
              models: [],
              slashCommands: [],
              skills: [],
            },
          );
          set(world, CHILD, {
            latestTurn: {
              turnId: "turn-1",
              state: "error",
              requestedAt: "2026-01-02T09:59:00.000Z",
              startedAt: "2026-01-02T09:59:00.000Z",
              completedAt: "2026-01-02T09:59:30.000Z",
              assistantMessageId: null,
            },
            session: {
              status: "error",
              providerInstanceId: "claudeAgent",
              activeTurnId: null,
              lastError: "You've hit your usage limit. Try again later.",
            },
          });
          yield* service.evaluate(CHILD, false);
          const sent = notices(world);
          assert.strictEqual(sent.length, 1);
          const text = sent[0]?.message.text ?? "";
          assert.include(text, "[Chat blocked: Fix the login test]");
          assert.include(text, "paused on a usage limit on Claude (claudeAgent)");
          assert.include(text, `Usage resets at ${resetAt}.`);
          assert.include(text, "Do not keep retrying");
          assert.include(text, "Codex (codex)");
          assert.notInclude(text, "action ask sends it a message");
        }),
      ),
  );

  it.effect(
    "suppresses a duplicate usage-limit notice when a waiting ask already reported it",
    () =>
      scenario((world, service, index) =>
        Effect.gen(function* () {
          set(world, CHILD, {
            latestTurn: {
              turnId: "turn-1",
              state: "error",
              requestedAt: "2026-01-02T09:59:00.000Z",
              startedAt: "2026-01-02T09:59:00.000Z",
              completedAt: "2026-01-02T09:59:30.000Z",
              assistantMessageId: null,
            },
            session: {
              status: "error",
              providerInstanceId: "claudeAgent",
              activeTurnId: null,
              lastError: "You've hit your usage limit.",
            },
          });
          beginAskWait(CHILD, SPAWNER, world.askWaits, index);
          yield* service.evaluate(CHILD, false);
          assert.strictEqual(notices(world).length, 0);
          assert.strictEqual(service.heldCount(), 1);

          noteAskReported(CHILD, SPAWNER, "blocked:usage-limit:turn-1", world.askWaits, index);
          endAskWait(CHILD, SPAWNER, world.askWaits);
          yield* service.touched(SPAWNER);
          assert.strictEqual(notices(world).length, 0);
          assert.strictEqual(service.heldCount(), 0);
        }),
      ),
  );
});
