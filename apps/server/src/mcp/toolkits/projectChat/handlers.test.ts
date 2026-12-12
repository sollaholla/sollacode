import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  type OrchestrationCommand,
  type OrchestrationShellSnapshot,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import { Effect, Layer, Option, Stream } from "effect";
import { SqlClient } from "effect/unstable/sql";
import { describe } from "vite-plus/test";

import { OrchestrationEngineService } from "../../../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { SqlitePersistenceMemory } from "../../../persistence/Layers/Sqlite.ts";
import { ProviderRegistry } from "../../../provider/Services/ProviderRegistry.ts";
import {
  makeSpawnedChatIndex,
  recordSpawnedChat,
} from "../../../spawnedChats/SpawnedChatWatches.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { handleProjectChat, startedChatRuntimeMode } from "./handlers.ts";

const CALLER = ThreadId.make("thread-caller");
const MODEL = { instanceId: "claudeAgent", model: "claude-opus" };

const thread = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  projectId: "project-1",
  title: id === CALLER ? "Main chat" : `Chat ${id}`,
  modelSelection: MODEL,
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  latestTurn: null,
  createdAt: "2026-01-02T09:00:00.000Z",
  updatedAt: "2026-01-02T09:00:00.000Z",
  archivedAt: null,
  session: null,
  pendingWork: null,
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  hasActionableProposedPlan: false,
  ...overrides,
});

interface World {
  threads: Array<ReturnType<typeof thread>>;
  providers: ServerProvider[];
  delegated: boolean;
  capabilities: ReadonlyArray<McpInvocationContext.McpCapability>;
  readonly commands: OrchestrationCommand[];
}

const scenario = <A, E, R>(
  run: (world: World, index: ReturnType<typeof makeSpawnedChatIndex>) => Effect.Effect<A, E, R>,
  setup: (world: World) => void = () => {},
) => {
  const world: World = {
    threads: [thread(CALLER)],
    providers: [],
    delegated: false,
    capabilities: ["collaboration"],
    commands: [],
  };
  setup(world);
  const index = makeSpawnedChatIndex();
  return run(world, index).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("env"),
      threadId: CALLER,
      providerSessionId: "session",
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      capabilities: new Set(world.capabilities),
      issuedAt: 0,
    }),
    Effect.provide(
      Layer.mergeAll(
        Layer.mock(OrchestrationEngineService)({
          dispatch: (command) =>
            Effect.sync(() => {
              world.commands.push(command);
              return { sequence: world.commands.length };
            }),
          readEvents: () => Stream.empty,
          streamDomainEvents: Stream.empty,
        }),
        Layer.mock(ProjectionSnapshotQuery)({
          getShellSnapshot: () =>
            Effect.succeed({
              snapshotSequence: 1,
              updatedAt: "2026-01-02T09:00:00.000Z",
              projects: [
                { id: "project-1", title: "Acme site", defaultModelSelection: MODEL },
                { id: "solla-agents", title: "Agents", defaultModelSelection: MODEL },
              ],
              threads: world.threads,
            } as unknown as OrchestrationShellSnapshot),
          getTurnTrigger: () =>
            Effect.succeed(
              Option.some({
                senderThreadId: null,
                delegationId: world.delegated ? ("delegation-1" as never) : null,
              }),
            ),
        }),
        Layer.mock(ProviderRegistry)({
          getProviders: Effect.sync(() => world.providers),
        }),
        SqlitePersistenceMemory,
        NodeServices.layer,
      ),
    ),
  );
};

const start = (
  index: ReturnType<typeof makeSpawnedChatIndex>,
  input: Record<string, unknown> = {},
) =>
  handleProjectChat(
    {
      action: "start",
      projectId: "project-1",
      task: "Fix the login test.\nDetails follow.",
      ...input,
    } as never,
    index,
  );

describe("project_chat", () => {
  it("never gives a started chat more access than its starter, or the highest tier", () => {
    assert.strictEqual(startedChatRuntimeMode("full-access"), "auto");
    assert.strictEqual(startedChatRuntimeMode("auto"), "auto");
    assert.strictEqual(startedChatRuntimeMode("auto-accept-edits"), "auto-accept-edits");
    assert.strictEqual(startedChatRuntimeMode("approval-required"), "approval-required");
  });

  it.effect("opens the chat, watches it, and gives it the task as a message from the caller", () =>
    scenario((world, index) =>
      Effect.gen(function* () {
        const result = yield* start(index);
        assert.strictEqual(result.action, "start");
        assert.strictEqual(result.access, "auto");
        assert.strictEqual(result.title, "Fix the login test.");
        const [create, turn] = world.commands;
        assert.strictEqual(create?.type, "thread.create");
        assert.strictEqual(turn?.type, "thread.turn.start");
        if (create?.type !== "thread.create" || turn?.type !== "thread.turn.start") return;
        assert.strictEqual(create.createdByThreadId, CALLER);
        assert.strictEqual(create.runtimeMode, "auto");
        assert.strictEqual(create.interactionMode, "default");
        assert.strictEqual(create.projectId, "project-1");
        assert.strictEqual(turn.threadId, create.threadId);
        assert.strictEqual(turn.message.senderThreadId, CALLER);
        assert.strictEqual(turn.message.senderThreadTitle, "Main chat");
        assert.strictEqual(turn.message.text, "Fix the login test.\nDetails follow.");
        // Watched from before its first turn, here and in the table.
        assert.strictEqual(index.byChild.get(create.threadId)?.spawnerThreadId, CALLER);
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ spawner: string }>`
          SELECT spawner_thread_id AS spawner FROM spawned_chat_watches
          WHERE child_thread_id = ${create.threadId}
        `;
        assert.deepStrictEqual(rows, [{ spawner: CALLER }]);
      }),
    ),
  );

  it.effect("keeps a starter with less access from handing out more", () =>
    scenario(
      (world, index) =>
        Effect.gen(function* () {
          const result = yield* start(index);
          assert.strictEqual(result.access, "approval-required");
          const [create] = world.commands;
          assert.strictEqual(
            create?.type === "thread.create" ? create.runtimeMode : null,
            "approval-required",
          );
        }),
      (world) => {
        world.threads = [thread(CALLER, { runtimeMode: "approval-required" })];
      },
    ),
  );

  it.effect("allows Agent mode only from a chat that is in it", () =>
    scenario((world, index) =>
      Effect.gen(function* () {
        const refused = yield* start(index, { mode: "agent" }).pipe(Effect.flip);
        assert.strictEqual(refused._tag, "ProjectChatRefusedError");
        assert.strictEqual(world.commands.length, 0);
        world.threads = [thread(CALLER, { interactionMode: "agent" })];
        yield* start(index, { mode: "agent" });
        const [create] = world.commands;
        assert.strictEqual(
          create?.type === "thread.create" ? create.interactionMode : null,
          "agent",
        );
      }),
    ),
  );

  it.effect("refuses a chat this tool started, delegated work, and an eleventh open chat", () =>
    scenario((world, index) =>
      Effect.gen(function* () {
        world.delegated = true;
        assert.strictEqual(
          (yield* start(index).pipe(Effect.flip)).message,
          "Delegated work cannot start new chats.",
        );
        world.delegated = false;

        world.threads = [
          thread(CALLER),
          ...Array.from({ length: 10 }, (_, n) =>
            thread(`made-${n}`, { createdByThreadId: CALLER }),
          ),
        ];
        const capped = yield* start(index).pipe(Effect.flip);
        assert.include(capped.message, "already has 10 open chats");
        // An archived one no longer counts.
        world.threads[1] = thread("made-0", {
          createdByThreadId: CALLER,
          archivedAt: "2026-01-02T09:30:00.000Z",
        });
        yield* start(index);
        assert.strictEqual(world.commands.length, 2);

        yield* recordSpawnedChat(
          { childThreadId: CALLER, spawnerThreadId: "thread-parent", createdAt: "x" },
          index,
        );
        const second = yield* start(index).pipe(Effect.flip);
        assert.include(second.message, "cannot start others");
        assert.strictEqual(world.commands.length, 2);
      }),
    ),
  );

  it.effect(
    "rejects missing input, unknown and internal projects, and chats without the capability",
    () =>
      scenario((world, index) =>
        Effect.gen(function* () {
          assert.strictEqual(
            (yield* start(index, { task: "   " }).pipe(Effect.flip))._tag,
            "ProjectChatInvalidInputError",
          );
          assert.strictEqual(
            (yield* handleProjectChat({ action: "start", task: "x" } as never, index).pipe(
              Effect.flip,
            ))._tag,
            "ProjectChatInvalidInputError",
          );
          for (const projectId of ["project-missing", "solla-agents"]) {
            assert.strictEqual(
              (yield* start(index, { projectId }).pipe(Effect.flip))._tag,
              "ProjectChatNotFoundError",
            );
          }
          assert.strictEqual(world.commands.length, 0);
        }),
      ),
  );

  it.effect("is unavailable without the collaboration capability", () =>
    scenario(
      (_world, index) =>
        Effect.gen(function* () {
          assert.strictEqual(
            (yield* start(index).pipe(Effect.flip))._tag,
            "ProjectChatUnavailableError",
          );
        }),
      (world) => {
        world.capabilities = ["history"];
      },
    ),
  );

  it.effect("lists the open chats this chat started with what each is doing", () =>
    scenario((world, index) =>
      Effect.gen(function* () {
        const turn = (state: string, completedAt: string | null) => ({
          turnId: "t",
          state,
          startedAt: "2026-01-02T09:10:00.000Z",
          completedAt,
        });
        world.threads = [
          thread(CALLER),
          thread("done", { latestTurn: turn("completed", "2026-01-02T09:20:00.000Z") }),
          thread("busy", {
            latestTurn: turn("running", null),
            session: { status: "running", activeTurnId: "t" },
          }),
          thread("asking", {
            latestTurn: turn("running", null),
            session: { status: "running", activeTurnId: "t" },
            hasPendingUserInput: true,
          }),
          thread("gone", { archivedAt: "2026-01-02T09:30:00.000Z" }),
          thread("someone-elses"),
        ];
        for (const child of ["done", "busy", "asking", "gone"]) {
          yield* recordSpawnedChat(
            {
              childThreadId: child,
              spawnerThreadId: CALLER,
              createdAt: "2026-01-02T09:05:00.000Z",
            },
            index,
          );
        }
        const result = yield* handleProjectChat({ action: "list" }, index);
        assert.deepStrictEqual(
          result.chats?.map((chat) => [chat.threadId, chat.state, chat.detail]),
          [
            ["done", "ended", "finished its turn"],
            ["busy", "working", undefined],
            ["asking", "waiting", "waiting for an answer to its question"],
          ],
        );
      }),
    ),
  );

  it.effect("refuses starting a new chat when the project's provider/account is out of usage", () =>
    scenario(
      (world, index) =>
        Effect.gen(function* () {
          const error = yield* Effect.flip(start(index));
          assert.strictEqual(error._tag, "ProjectChatRefusedError");
          if (error._tag !== "ProjectChatRefusedError") return;
          assert.strictEqual(error.code, "usage_limit");
          assert.strictEqual(error.usageLimit?.providerInstanceId, "claudeAgent");
          assert.strictEqual(error.usageLimit?.resetsAt, "2099-08-20T12:00:00.000Z");
          assert.include(error.message, "Claude (claudeAgent)");
          assert.include(error.message, "2099-08-20T12:00:00.000Z");
          assert.include(error.message, "Do not keep retrying");
          assert.include(error.message, "Codex (codex)");
          assert.strictEqual(world.commands.length, 0);
        }),
      (world) => {
        world.providers = [
          {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            driver: ProviderDriverKind.make("claudeAgent"),
            displayName: "Claude",
            enabled: true,
            installed: true,
            version: "1.0.0",
            status: "ready",
            auth: { status: "authenticated", label: "Work" },
            checkedAt: "2026-01-02T09:00:00.000Z",
            availability: "available",
            accountUsageReportedAt: "2026-01-02T09:00:00.000Z",
            accountUsage: {
              rate_limits: {
                seven_day: { utilization: 100, resets_at: "2099-08-20T12:00:00.000Z" },
              },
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
            checkedAt: "2026-01-02T09:00:00.000Z",
            availability: "available",
            models: [],
            slashCommands: [],
            skills: [],
          },
        ];
      },
    ),
  );

  it.effect("surfaces paused-on-usage-limit status when listing started chats", () =>
    scenario((world, index) =>
      Effect.gen(function* () {
        world.threads = [
          thread(CALLER),
          thread("paused-child", {
            latestTurn: {
              turnId: "t1",
              state: "error",
              startedAt: "2026-01-02T09:10:00.000Z",
              completedAt: "2026-01-02T09:12:00.000Z",
            },
            session: {
              status: "error",
              providerInstanceId: "claudeAgent",
              activeTurnId: null,
              lastError: "You've hit your usage limit",
            },
          }),
        ];
        yield* recordSpawnedChat(
          {
            childThreadId: "paused-child",
            spawnerThreadId: CALLER,
            createdAt: "2026-01-02T09:05:00.000Z",
          },
          index,
        );
        const result = yield* handleProjectChat({ action: "list" }, index);
        assert.strictEqual(result.chats?.length, 1);
        assert.strictEqual(result.chats?.[0]?.state, "blocked");
        assert.strictEqual(result.chats?.[0]?.detail, "paused on a usage limit");
        assert.strictEqual(result.chats?.[0]?.pausedOnUsageLimit, true);
        assert.strictEqual(result.chats?.[0]?.usageLimit?.reason, "usage-limit");
        assert.include(result.status, "paused on a usage limit");
      }),
    ),
  );
});
