// @effect-diagnostics nodeBuiltinImport:off - Attachment directory verification uses a throwaway temp directory in tests.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  CommandId,
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  VIBE_MAX_ITEM_ATTACHMENTS,
  VIBE_STEER_THREAD_ID_PREFIX,
  VIBE_STEER_THREAD_TITLE,
  isVibeSteerThreadId,
  type ModelSelection,
  type OrchestrationCommand,
  type OrchestrationEvent,
  type OrchestrationProjectShell,
  type OrchestrationThreadShell,
  type UploadChatImageAttachment,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { ownedChatImagePath, toSafeThreadAttachmentSegment } from "../attachmentStore.ts";
import { ServerConfig } from "../config.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import { VibeStoreLive } from "../persistence/Layers/VibeStore.ts";
import { VibeStore, type VibeStoreShape } from "../persistence/Services/VibeStore.ts";
import * as NodeSqliteClient from "../persistence/NodeSqliteClient.ts";
import { ProviderService } from "../provider/Services/ProviderService.ts";
import { GitVcsDriver } from "../vcs/GitVcsDriver.ts";
import {
  VIBE_BOARD_STEER_DISPATCH_GRACE_MS,
  VibeBoards,
  VibeBoardsLive,
  resolveVibeBoardSteeringState,
} from "./VibeBoards.ts";
import { decideOrchestrationCommand } from "../orchestration/decider.ts";

const encodeUnknownJson = Schema.encodeEffect(Schema.UnknownFromJsonString);

const projectId = ProjectId.make("project-acme");
const secondProjectId = ProjectId.make("project-beta");
const model: ModelSelection = {
  instanceId: ProviderInstanceId.make("mock-provider"),
  model: "mock-model",
};

interface TestWorld {
  readonly commands: Array<OrchestrationCommand>;
  readonly shells: Map<string, OrchestrationThreadShell>;
  defaultModel: ModelSelection | null;
  attachmentsDir?: string;
  failTurnStart?: boolean;
  /** Replaces the lookup the cleanup count starts with. */
  doneItemsWithWorktrees?: VibeStoreShape["listDoneItemsWithWorktrees"];
}

const makeShell = (
  command: Extract<OrchestrationCommand, { type: "thread.create" }>,
): OrchestrationThreadShell =>
  ({
    id: command.threadId,
    projectId: command.projectId,
    title: command.title,
    isSideChat: false,
    sideChatParentThreadId: null,
    modelSelection: command.modelSelection,
    runtimeMode: command.runtimeMode,
    interactionMode: command.interactionMode,
    branch: command.branch,
    worktreePath: command.worktreePath,
    latestTurn: null,
    createdAt: command.createdAt,
    updatedAt: command.createdAt,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    pendingWork: null,
    session: null,
    latestUserMessageAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
  }) as OrchestrationThreadShell;

const makeTestLayer = (world: TestWorld) => {
  const database = NodeSqliteClient.layerMemory();
  const projections = Layer.mock(ProjectionSnapshotQuery)({
    getProjectShellById: (id) =>
      Effect.succeed(
        id === projectId || id === secondProjectId
          ? Option.some({
              id,
              title: id === projectId ? "Acme" : "North & South",
              workspaceRoot: id === projectId ? "/Users/me/acme" : "/Users/me/beta",
              defaultModelSelection: world.defaultModel,
              scripts: [],
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
            } satisfies OrchestrationProjectShell)
          : Option.none(),
      ),
    getThreadShellById: (threadId) =>
      Effect.succeed(Option.fromNullishOr(world.shells.get(threadId))),
    getShellSnapshot: () =>
      Effect.succeed({
        snapshotSequence: 1,
        projects: [],
        threads: [...world.shells.values()],
        updatedAt: "2026-01-01T00:00:00.000Z",
      } as never),
    getThreadDetailById: () => Effect.succeed(Option.none()),
  });

  const engine = Layer.effect(
    OrchestrationEngineService,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const events = yield* PubSub.unbounded<OrchestrationEvent>();
      return {
        readEvents: () => Stream.empty,
        readThreadEvents: () => Stream.empty,
        latestSequence: Effect.sync(() => world.commands.length),
        streamDomainEvents: Stream.fromPubSub(events),
        dispatch: (command) =>
          Effect.gen(function* () {
            world.commands.push(command);
            if (command.type === "thread.create") {
              world.shells.set(command.threadId, makeShell(command));
              const modelSelectionJson = yield* encodeUnknownJson(command.modelSelection).pipe(
                Effect.orElseSucceed(() => "{}"),
              );
              yield* sql`
                INSERT OR IGNORE INTO projection_threads
                  (thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode,
                   branch, worktree_path, created_at, updated_at)
                VALUES (
                  ${command.threadId}, ${command.projectId}, ${command.title},
                  ${modelSelectionJson}, ${command.runtimeMode}, ${command.interactionMode},
                  ${command.branch}, ${command.worktreePath}, ${command.createdAt}, ${command.createdAt}
                )
              `.pipe(Effect.ignoreCause({ log: false }));
            } else if (command.type === "thread.meta.update") {
              const shell = world.shells.get(command.threadId);
              if (shell) {
                world.shells.set(command.threadId, {
                  ...shell,
                  ...(command.title !== undefined ? { title: command.title } : {}),
                  ...(command.modelSelection !== undefined
                    ? { modelSelection: command.modelSelection }
                    : {}),
                });
              }
              if (command.title !== undefined) {
                yield* sql`
                  UPDATE projection_threads SET title = ${command.title} WHERE thread_id = ${command.threadId}
                `.pipe(Effect.ignoreCause({ log: false }));
              }
            } else if (command.type === "thread.archive") {
              const now = IsoDateTime.make("2026-12-15T10:10:00.000Z");
              const shell = world.shells.get(command.threadId);
              if (shell) {
                world.shells.set(command.threadId, { ...shell, archivedAt: now });
              }
              yield* sql`
                UPDATE projection_threads SET archived_at = ${now} WHERE thread_id = ${command.threadId}
              `.pipe(Effect.ignoreCause({ log: false }));
            } else if (command.type === "thread.turn.start") {
              if (world.failTurnStart) {
                return yield* Effect.fail(new Error("Simulated turn start failure") as never);
              }
              const shell = world.shells.get(command.threadId);
              if (shell) {
                const turnId = TurnId.make(`turn-${world.commands.length}`);
                world.shells.set(command.threadId, {
                  ...shell,
                  latestTurn: {
                    turnId,
                    state: "running",
                    requestedAt: command.createdAt,
                    startedAt: command.createdAt,
                    completedAt: null,
                    assistantMessageId: null,
                  },
                  session: {
                    threadId: command.threadId,
                    status: "running",
                    providerName: "codex",
                    runtimeMode: command.runtimeMode,
                    activeTurnId: turnId,
                    lastError: null,
                    updatedAt: command.createdAt,
                  },
                });
              }
              const attachmentsJson =
                command.message.attachments.length > 0
                  ? yield* encodeUnknownJson(command.message.attachments).pipe(
                      Effect.orElseSucceed(() => "[]"),
                    )
                  : "[]";
              yield* sql`
                INSERT OR IGNORE INTO projection_thread_messages
                  (message_id, thread_id, role, text, attachments_json, is_streaming, created_at, updated_at)
                VALUES (
                  ${command.message.messageId}, ${command.threadId}, ${command.message.role},
                  ${command.message.text}, ${attachmentsJson}, 0, ${command.createdAt}, ${command.createdAt}
                )
              `.pipe(Effect.ignoreCause({ log: false }));
            }
            return { sequence: world.commands.length };
          }),
      };
    }),
  );

  const git = Layer.mock(GitVcsDriver)({
    execute: () => Effect.succeed({ exitCode: 128, stdout: "", stderr: "not a git repo" } as never),
  });

  const baseStoreLayer = VibeStoreLive.pipe(Layer.provideMerge(database));
  const { doneItemsWithWorktrees } = world;
  const storeLayer = doneItemsWithWorktrees
    ? Layer.effect(
        VibeStore,
        Effect.map(VibeStore, (store) => ({
          ...store,
          listDoneItemsWithWorktrees: doneItemsWithWorktrees,
        })),
      ).pipe(Layer.provideMerge(baseStoreLayer))
    : baseStoreLayer;
  const configLayer = world.attachmentsDir
    ? Layer.succeed(ServerConfig, { attachmentsDir: world.attachmentsDir } as never)
    : Layer.empty;
  const hostLayer = Layer.mergeAll(
    projections,
    Layer.mock(ProviderService)({ listSessions: () => Effect.succeed([]) }),
    engine,
    git,
    configLayer,
  ).pipe(Layer.provideMerge(storeLayer));
  return VibeBoardsLive.pipe(Layer.provideMerge(hostLayer));
};

describe("board stream", () => {
  it.effect("sends the board while the cleanup count is still being worked out", () => {
    const world: TestWorld = {
      commands: [],
      shells: new Map(),
      defaultModel: model,
      doneItemsWithWorktrees: () => Effect.never,
    };
    return Effect.gen(function* () {
      yield* runMigrations();
      const boards = yield* VibeBoards;
      const first = Option.getOrThrow(yield* Stream.runHead(boards.boardStream(projectId)));
      assert.strictEqual(first.snapshot.board.projectId, projectId);
      assert.strictEqual(first.snapshot.keptWorktreeCount, 0);
    }).pipe(Effect.provide(makeTestLayer(world)));
  });

  it.effect("sends the cleanup count once it is known", () => {
    const counted = Deferred.makeUnsafe<void>();
    const world: TestWorld = {
      commands: [],
      shells: new Map(),
      defaultModel: model,
      // The mock host has no worktree owners, so each row counts as kept.
      doneItemsWithWorktrees: () =>
        Deferred.await(counted).pipe(
          Effect.as([{ itemId: "done-item", worktreePath: "/tmp/acme/vibe-done" } as never]),
        ),
    };
    return Effect.gen(function* () {
      yield* runMigrations();
      const boards = yield* VibeBoards;
      const counts = yield* Queue.unbounded<number | undefined>();
      yield* boards.boardStream(projectId).pipe(
        Stream.runForEach(({ snapshot }) => Queue.offer(counts, snapshot.keptWorktreeCount)),
        Effect.forkScoped,
      );
      assert.strictEqual(yield* Queue.take(counts), 0);
      yield* Deferred.succeed(counted, undefined);
      yield* Effect.yieldNow;
      yield* TestClock.adjust("1 second");
      assert.strictEqual(yield* Queue.take(counts), 1);
    }).pipe(Effect.scoped, Effect.provide(makeTestLayer(world)));
  });
});

describe("resolveVibeBoardSteeringState", () => {
  const threadId = ThreadId.make(`${VIBE_STEER_THREAD_ID_PREFIX}project-acme:abc123`);
  const startedAt = IsoDateTime.make("2026-12-15T10:00:00.000Z");
  const startedAtMs = Date.parse(startedAt);

  it("clears active status cleanly on terminal turn, error, stop, archive, or expired grace window", () => {
    const baseBoard = {
      steeringThreadId: threadId,
      steeringStartedAt: startedAt,
      steeringPromptSummary: "Clean up outdated tickets",
      steeringActive: true,
    };

    // Within grace window before shell materializes -> active
    assert.deepStrictEqual(
      resolveVibeBoardSteeringState({
        board: baseBoard,
        shell: null,
        nowMs: startedAtMs + 2_000,
      }),
      {
        state: {
          active: true,
          threadId,
          startedAt,
          promptSummary: "Clean up outdated tickets",
        },
        threadDeleted: false,
      },
    );

    // Missing shell past grace window -> deleted, cleared to null
    assert.deepStrictEqual(
      resolveVibeBoardSteeringState({
        board: baseBoard,
        shell: null,
        nowMs: startedAtMs + VIBE_BOARD_STEER_DISPATCH_GRACE_MS + 1,
      }),
      { state: null, threadDeleted: true },
    );

    // Terminal error immediately clears even within grace window (including unsettled turn / stale activeTurnId)
    const errored = resolveVibeBoardSteeringState({
      board: baseBoard,
      shell: {
        archivedAt: null,
        session: { status: "error", activeTurnId: TurnId.make("stale-turn") } as never,
        latestTurn: {
          state: "running",
          startedAt,
          completedAt: null,
        } as never,
        pendingWork: null,
        backgroundTasks: null,
      },
      nowMs: startedAtMs + 500,
    });
    assert.isFalse(errored.state?.active);
    assert.strictEqual(errored.state?.threadId, threadId);

    // Stopped immediately clears even with unsettled turn / stale activeTurnId
    const stopped = resolveVibeBoardSteeringState({
      board: baseBoard,
      shell: {
        archivedAt: null,
        session: { status: "stopped", activeTurnId: TurnId.make("stale-turn") } as never,
        latestTurn: {
          state: "running",
          startedAt,
          completedAt: null,
        } as never,
        pendingWork: null,
        backgroundTasks: {
          count: 1,
          startedAt,
          lastActivityAt: startedAt,
        },
      },
      nowMs: startedAtMs + 500,
    });
    assert.isFalse(stopped.state?.active);

    // Interrupted immediately clears even before turn materialization within the grace window
    const interruptedEarly = resolveVibeBoardSteeringState({
      board: baseBoard,
      shell: {
        archivedAt: null,
        session: { status: "interrupted", activeTurnId: null } as never,
        latestTurn: null,
        pendingWork: null,
        backgroundTasks: null,
      },
      nowMs: startedAtMs + 500,
    });
    assert.isFalse(interruptedEarly.state?.active);

    // Interrupted with unsettled turn also clears cleanly
    const interruptedUnsettled = resolveVibeBoardSteeringState({
      board: baseBoard,
      shell: {
        archivedAt: null,
        session: { status: "interrupted", activeTurnId: TurnId.make("stale-turn") } as never,
        latestTurn: {
          state: "running",
          startedAt,
          completedAt: null,
        } as never,
        pendingWork: null,
        backgroundTasks: null,
      },
      nowMs: startedAtMs + 500,
    });
    assert.isFalse(interruptedUnsettled.state?.active);

    // Live background tasks keep Steering active consistently with canonical isThreadWorking
    const withLiveBackgroundTasks = resolveVibeBoardSteeringState({
      board: { ...baseBoard, steeringActive: false },
      shell: {
        archivedAt: null,
        session: { status: "ready", activeTurnId: null } as never,
        latestTurn: {
          state: "completed",
          startedAt,
          completedAt: "2026-12-15T10:00:30.000Z",
        } as never,
        pendingWork: null,
        backgroundTasks: {
          count: 2,
          startedAt: "2026-12-15T10:00:25.000Z",
          lastActivityAt: "2026-12-15T10:00:40.000Z",
        },
      },
      nowMs: Date.parse("2026-12-15T10:01:00.000Z"),
    });
    assert.isTrue(withLiveBackgroundTasks.state?.active);

    // Archived immediately clears
    const archived = resolveVibeBoardSteeringState({
      board: baseBoard,
      shell: {
        archivedAt: "2026-12-15T10:00:01.000Z",
        session: { status: "running", activeTurnId: TurnId.make("t1") } as never,
        latestTurn: null,
        pendingWork: null,
        backgroundTasks: null,
      },
      nowMs: startedAtMs + 500,
    });
    assert.isFalse(archived.state?.active);

    // Follow-up turn reactivates even when persisted steeringActive is false
    const followUp = resolveVibeBoardSteeringState({
      board: { ...baseBoard, steeringActive: false },
      shell: {
        archivedAt: null,
        session: { status: "running", activeTurnId: TurnId.make("t2") } as never,
        latestTurn: { state: "running" } as never,
        pendingWork: null,
        backgroundTasks: null,
      },
      nowMs: startedAtMs + 60_000,
    });
    assert.isTrue(followUp.state?.active);

    // Reused chat carrying a prior turn's terminal shell stays active during dispatch grace window
    const stalePriorTerminal = resolveVibeBoardSteeringState({
      board: baseBoard,
      shell: {
        archivedAt: null,
        session: {
          status: "ready",
          activeTurnId: null,
          updatedAt: "2026-12-15T09:58:00.000Z",
        } as never,
        latestTurn: {
          state: "completed",
          requestedAt: "2026-12-15T09:57:00.000Z",
          startedAt: "2026-12-15T09:57:01.000Z",
          completedAt: "2026-12-15T09:58:00.000Z",
        } as never,
        pendingWork: null,
        backgroundTasks: null,
      },
      nowMs: startedAtMs + 2_000,
    });
    assert.isTrue(stalePriorTerminal.state?.active);
  });
});

describe("VibeBoards board-level steering lifecycle", () => {
  it.effect(
    "forces the generic 'Steering chat' title and keeps prompt summaries separate across follow-ups and reloads",
    () => {
      const world: TestWorld = { commands: [], shells: new Map(), defaultModel: model };
      return Effect.gen(function* () {
        yield* runMigrations();
        const boards = yield* VibeBoards;
        const engine = yield* OrchestrationEngineService;
        const sql = yield* SqlClient.SqlClient;
        for (const [id, prompt] of [
          [projectId, "Check release blockers"],
          [secondProjectId, "Prioritize mobile work"],
        ] as const) {
          const { threadId, steering } = yield* boards.steerBoard({ projectId: id, prompt });
          assert.strictEqual(threadId, ThreadId.make(`${VIBE_STEER_THREAD_ID_PREFIX}${id}`));
          assert.strictEqual(steering.promptSummary, prompt);
          assert.strictEqual(world.shells.get(threadId)?.title, VIBE_STEER_THREAD_TITLE);
          const start = world.commands.find(
            (cmd): cmd is Extract<OrchestrationCommand, { type: "thread.turn.start" }> =>
              cmd.type === "thread.turn.start" && cmd.threadId === threadId,
          );
          assert.isDefined(start);
          assert.isUndefined(start.titleSeed);
          yield* engine.dispatch({
            ...start,
            commandId: CommandId.make(`follow-up:${id}`),
            message: {
              ...start.message,
              messageId: MessageId.make(`follow-up:${id}`),
              text: "Continue",
            },
          });
          yield* boards.reconcileBoardSteering();
          const [stored] = yield* sql<{ title: string }>`
          SELECT title FROM projection_threads WHERE thread_id = ${threadId} AND project_id = ${id}
        `;
          assert.strictEqual(stored?.title, VIBE_STEER_THREAD_TITLE);
          assert.strictEqual((yield* boards.snapshot(id)).steering?.promptSummary, prompt);
        }
      }).pipe(Effect.provide(makeTestLayer(world)));
    },
  );

  it.effect(
    "reuses the single project steering chat across sequential runs, force-resets legacy titles, updates modelSelection, and rotates on archive/delete/turn-cap",
    () => {
      const world: TestWorld = { commands: [], shells: new Map(), defaultModel: model };
      const alternateModel: ModelSelection = {
        instanceId: ProviderInstanceId.make("mock-provider"),
        model: "mock-model-v2",
      };
      const prevMaxSteerTurns = process.env.T3CODE_VIBE_MAX_STEER_THREAD_TURNS;
      return Effect.ensuring(
        Effect.gen(function* () {
          yield* runMigrations();
          const boards = yield* VibeBoards;
          const sql = yield* SqlClient.SqlClient;
          const now = IsoDateTime.make("2026-12-15T09:00:00.000Z");

          // 1. Seed a legacy steering chat with an old project-specific title on the board.
          const legacyThreadId = ThreadId.make(
            `${VIBE_STEER_THREAD_ID_PREFIX}${projectId}:legacy1`,
          );
          world.shells.set(legacyThreadId, {
            id: legacyThreadId,
            projectId,
            title: "Steering chat for Acme",
            isSideChat: false,
            sideChatParentThreadId: null,
            modelSelection: model,
            runtimeMode: "full-access",
            interactionMode: "agent",
            branch: null,
            worktreePath: null,
            latestTurn: {
              turnId: TurnId.make("turn-legacy"),
              state: "completed",
              requestedAt: now,
              startedAt: now,
              completedAt: now,
              assistantMessageId: null,
            },
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            pendingWork: null,
            session: {
              threadId: legacyThreadId,
              status: "ready",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: now,
            },
            latestUserMessageAt: now,
            hasPendingApprovals: false,
            hasPendingUserInput: false,
            hasActionableProposedPlan: false,
          } as OrchestrationThreadShell);
          yield* sql`
            INSERT INTO projection_threads
              (thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode, created_at, updated_at)
            VALUES (${legacyThreadId}, ${projectId}, 'Steering chat for Acme', '{}', 'full-access', 'agent', ${now}, ${now})
          `;
          yield* boards.ensureBoard(projectId);
          yield* boards.store.updateBoardSteering({
            projectId,
            steeringThreadId: legacyThreadId,
            steeringStartedAt: now,
            steeringPromptSummary: "Old prompt",
            steeringActive: false,
            updatedAt: now,
          });

          // Reusing the legacy steering chat keeps the thread ID, force-resets title to "Steering chat",
          // and updates modelSelection in a single thread.meta.update.
          const reusedLegacy = yield* boards.steerBoard({
            projectId,
            prompt: "Audit stale tickets",
            modelSelection: alternateModel,
          });
          assert.strictEqual(reusedLegacy.threadId, legacyThreadId);
          assert.strictEqual(reusedLegacy.steering.promptSummary, "Audit stale tickets");
          assert.strictEqual(world.shells.get(legacyThreadId)?.title, VIBE_STEER_THREAD_TITLE);
          assert.deepStrictEqual(world.shells.get(legacyThreadId)?.modelSelection, alternateModel);
          const metaUpdate = world.commands.find(
            (cmd): cmd is Extract<OrchestrationCommand, { type: "thread.meta.update" }> =>
              cmd.type === "thread.meta.update" && cmd.threadId === legacyThreadId,
          );
          assert.isDefined(metaUpdate);
          assert.strictEqual(metaUpdate.title, VIBE_STEER_THREAD_TITLE);
          assert.deepStrictEqual(metaUpdate.modelSelection, alternateModel);

          // Complete that turn, then archive the legacy thread -> next run creates canonical epoch 0.
          const legacyShell = world.shells.get(legacyThreadId)!;
          world.shells.set(legacyThreadId, {
            ...legacyShell,
            archivedAt: IsoDateTime.make("2026-12-15T10:02:00.000Z"),
            latestTurn: {
              ...legacyShell.latestTurn!,
              state: "completed",
              completedAt: IsoDateTime.make("2026-12-15T10:01:00.000Z"),
            },
            session: { ...legacyShell.session!, status: "ready", activeTurnId: null },
          });
          yield* sql`
            UPDATE projection_threads SET archived_at = '2026-12-15T10:02:00.000Z' WHERE thread_id = ${legacyThreadId}
          `;

          const canonical0 = ThreadId.make(`${VIBE_STEER_THREAD_ID_PREFIX}${projectId}`);
          const runCanonical = yield* boards.steerBoard({
            projectId,
            prompt: "Run on canonical epoch 0",
          });
          assert.strictEqual(runCanonical.threadId, canonical0);
          assert.strictEqual(world.shells.get(canonical0)?.title, VIBE_STEER_THREAD_TITLE);

          // Complete canonical epoch 0 and submit again -> reuses canonical0 with no extra thread.create.
          const shell0 = world.shells.get(canonical0)!;
          world.shells.set(canonical0, {
            ...shell0,
            latestTurn: {
              ...shell0.latestTurn!,
              state: "completed",
              completedAt: IsoDateTime.make("2026-12-15T10:03:00.000Z"),
            },
            session: { ...shell0.session!, status: "ready", activeTurnId: null },
          });
          const createsBeforeReuse = world.commands.filter(
            (cmd) => cmd.type === "thread.create",
          ).length;
          const runCanonical2 = yield* boards.steerBoard({
            projectId,
            prompt: "Second run on canonical epoch 0",
          });
          assert.strictEqual(runCanonical2.threadId, canonical0);
          assert.strictEqual(
            world.commands.filter((cmd) => cmd.type === "thread.create").length,
            createsBeforeReuse,
          );
          assert.strictEqual(
            runCanonical2.steering.promptSummary,
            "Second run on canonical epoch 0",
          );

          // Hit turn cap (2 turns recorded on canonical0) -> archives canonical0 and rotates to :e1!
          process.env.T3CODE_VIBE_MAX_STEER_THREAD_TURNS = "2";
          const shell0After2 = world.shells.get(canonical0)!;
          world.shells.set(canonical0, {
            ...shell0After2,
            latestTurn: {
              ...shell0After2.latestTurn!,
              state: "completed",
              completedAt: IsoDateTime.make("2026-12-15T10:04:00.000Z"),
            },
            session: { ...shell0After2.session!, status: "ready", activeTurnId: null },
          });
          const rotated = yield* boards.steerBoard({
            projectId,
            prompt: "Rotate after cap",
          });
          const canonical1 = ThreadId.make(`${VIBE_STEER_THREAD_ID_PREFIX}${projectId}:e1`);
          assert.strictEqual(rotated.threadId, canonical1);
          assert.strictEqual(world.shells.get(canonical1)?.title, VIBE_STEER_THREAD_TITLE);
          assert.isTrue(
            world.commands.some(
              (cmd) => cmd.type === "thread.archive" && cmd.threadId === canonical0,
            ),
          );

          // Decider locks vibe-steer: titles against arbitrary renames while allowing "Steering chat" & model updates.
          const readModel = {
            snapshotSequence: 1,
            projects: [],
            threads: [
              {
                id: canonical1,
                projectId,
                title: "Steer: legacy",
                previousTitles: [],
                modelSelection: model,
                runtimeMode: "full-access",
                interactionMode: "agent",
                session: null,
                messages: [],
                proposedPlans: [],
                turnDiffSummaries: [],
                activities: [],
                latestTurn: null,
                branch: null,
                worktreePath: null,
                createdAt: now,
                updatedAt: now,
                archivedAt: null,
                deletedAt: null,
              },
            ],
            updatedAt: now,
          } as never;
          const arbitraryRename = yield* decideOrchestrationCommand({
            command: {
              type: "thread.meta.update",
              commandId: CommandId.make("test-arbitrary-rename"),
              threadId: canonical1,
              title: "Auto generated title",
              modelSelection: alternateModel,
            },
            readModel,
          }).pipe(Effect.provide(NodeServices.layer));
          const renameEvent = Array.isArray(arbitraryRename) ? arbitraryRename[0] : arbitraryRename;
          assert.strictEqual(renameEvent.type, "thread.meta-updated");
          if (renameEvent.type === "thread.meta-updated") {
            assert.isUndefined(renameEvent.payload.title);
            assert.deepStrictEqual(renameEvent.payload.modelSelection, alternateModel);
          }

          const canonicalRename = yield* decideOrchestrationCommand({
            command: {
              type: "thread.meta.update",
              commandId: CommandId.make("test-canonical-rename"),
              threadId: canonical1,
              title: VIBE_STEER_THREAD_TITLE,
            },
            readModel,
          }).pipe(Effect.provide(NodeServices.layer));
          const canonicalEvent = Array.isArray(canonicalRename)
            ? canonicalRename[0]
            : canonicalRename;
          assert.strictEqual(canonicalEvent.type, "thread.meta-updated");
          if (canonicalEvent.type === "thread.meta-updated") {
            assert.strictEqual(canonicalEvent.payload.title, VIBE_STEER_THREAD_TITLE);
          }
        }).pipe(Effect.provide(makeTestLayer(world))),
        Effect.sync(() => {
          if (prevMaxSteerTurns === undefined)
            delete process.env.T3CODE_VIBE_MAX_STEER_THREAD_TURNS;
          else process.env.T3CODE_VIBE_MAX_STEER_THREAD_TURNS = prevMaxSteerTurns;
        }),
      );
    },
  );

  it.effect(
    "launches a project-scoped steering chat, persists state across reloads, blocks concurrent runs, resets on completion/error/stop, and reactivates on follow-ups",
    () => {
      const world: TestWorld = {
        commands: [],
        shells: new Map(),
        defaultModel: model,
      };
      return Effect.gen(function* () {
        yield* runMigrations();
        const boards = yield* VibeBoards;

        // Seed an open ticket so the steering prompt includes preloaded board context.
        yield* boards.createItem({
          projectId,
          title: "Outdated legacy onboarding banner",
          description: "Remove old onboarding copy.",
          priority: "low",
        });

        // 1. Start board steering
        const result = yield* boards.steerBoard({
          projectId,
          prompt: "Clean up unneeded / outdated tickets",
        });
        assert.isTrue(isVibeSteerThreadId(result.threadId));
        assert.isTrue(result.steering.active);
        assert.strictEqual(result.steering.threadId, result.threadId);
        assert.strictEqual(result.steering.promptSummary, "Clean up unneeded / outdated tickets");

        // Dispatched thread.create (project-scoped, full-access, agent) and thread.turn.start with board context
        const createCmd = world.commands.find(
          (cmd): cmd is Extract<OrchestrationCommand, { type: "thread.create" }> =>
            cmd.type === "thread.create" && cmd.threadId === result.threadId,
        );
        assert.isDefined(createCmd);
        assert.strictEqual(createCmd.projectId, projectId);
        assert.strictEqual(createCmd.runtimeMode, "full-access");
        assert.strictEqual(createCmd.interactionMode, "agent");
        assert.isNull(createCmd.worktreePath);

        const turnCmd = world.commands.find(
          (cmd): cmd is Extract<OrchestrationCommand, { type: "thread.turn.start" }> =>
            cmd.type === "thread.turn.start" && cmd.threadId === result.threadId,
        );
        assert.isDefined(turnCmd);
        assert.include(turnCmd.message.text, "Clean up unneeded / outdated tickets");
        assert.include(turnCmd.message.text, "Outdated legacy onboarding banner");
        assert.include(turnCmd.message.text, "vibe_board");

        // 2. Snapshot & overview both reflect active Steering state and thread linkage
        const activeSnap = yield* boards.snapshot(projectId);
        assert.isTrue(activeSnap.steering?.active);
        assert.strictEqual(activeSnap.steering?.threadId, result.threadId);

        const activeOverview = yield* boards.overview;
        const summary = activeOverview.boards.find((entry) => entry.projectId === projectId);
        assert.isTrue(summary?.steering?.active);
        assert.strictEqual(summary?.steering?.threadId, result.threadId);

        // 3. Concurrent steerBoard while active is refused cleanly
        const duplicateAttempt = yield* boards
          .steerBoard({
            projectId,
            prompt: "Another overlapping board cleanup",
          })
          .pipe(Effect.flip);
        assert.strictEqual(duplicateAttempt._tag, "VibeInvalidRequestError");
        assert.include(duplicateAttempt.message, "already running");

        // 4. Completion clears active Steering status while retaining thread link for follow-ups
        const runningShell = world.shells.get(result.threadId)!;
        world.shells.set(result.threadId, {
          ...runningShell,
          latestTurn: {
            turnId: TurnId.make("turn-1"),
            state: "completed",
            requestedAt: result.steering.startedAt,
            startedAt: result.steering.startedAt,
            completedAt: "2026-12-15T10:01:00.000Z",
            assistantMessageId: null,
          },
          session: {
            ...runningShell.session!,
            status: "ready",
            activeTurnId: null,
          },
        });
        yield* boards.reconcileBoardSteering();

        const completedSnap = yield* boards.snapshot(projectId);
        assert.isFalse(completedSnap.steering?.active);
        assert.strictEqual(completedSnap.steering?.threadId, result.threadId);

        // Persisted column in SQLite also updated to steering_active = 0 (survives reload)
        const storedAfterComplete = yield* boards.store.getBoard(projectId);
        assert.isTrue(Option.isSome(storedAfterComplete));
        if (Option.isSome(storedAfterComplete)) {
          assert.isFalse(storedAfterComplete.value.steeringActive);
          assert.strictEqual(storedAfterComplete.value.steeringThreadId, result.threadId);
        }

        // 5. User sends a follow-up in the steering chat -> status reactivates, then clears on error
        world.shells.set(result.threadId, {
          ...world.shells.get(result.threadId)!,
          latestTurn: {
            turnId: TurnId.make("turn-2"),
            state: "running",
            requestedAt: "2026-12-15T10:02:00.000Z",
            startedAt: "2026-12-15T10:02:00.000Z",
            completedAt: null,
            assistantMessageId: null,
          },
          session: {
            ...runningShell.session!,
            status: "running",
            activeTurnId: TurnId.make("turn-2"),
          },
        });
        yield* boards.reconcileBoardSteering();
        const followUpSnap = yield* boards.snapshot(projectId);
        assert.isTrue(followUpSnap.steering?.active);
        assert.strictEqual(followUpSnap.steering?.threadId, result.threadId);

        // Follow-up errors -> cleanly clears back to inactive
        world.shells.set(result.threadId, {
          ...world.shells.get(result.threadId)!,
          latestTurn: {
            turnId: TurnId.make("turn-2"),
            state: "error",
            requestedAt: "2026-12-15T10:02:00.000Z",
            startedAt: "2026-12-15T10:02:00.000Z",
            completedAt: "2026-12-15T10:02:10.000Z",
            assistantMessageId: null,
          },
          session: {
            ...runningShell.session!,
            status: "error",
            activeTurnId: null,
            lastError: "Provider error",
          },
        });
        yield* boards.reconcileBoardSteering();
        const erroredSnap = yield* boards.snapshot(projectId);
        assert.isFalse(erroredSnap.steering?.active);
        assert.strictEqual(erroredSnap.steering?.threadId, result.threadId);

        // 6. Deleting the steering thread clears steering to null on reconcile (no dead link)
        world.shells.delete(result.threadId);
        yield* boards.reconcileBoardSteering();
        const afterDeleteSnap = yield* boards.snapshot(projectId);
        assert.isNull(afterDeleteSnap.steering);

        // 7. Starting a fresh steering run after prior completion/deletion succeeds
        const second = yield* boards.steerBoard({
          projectId,
          prompt: "Reprioritize mobile bugs to the top",
        });
        assert.notStrictEqual(second.threadId, result.threadId);
        assert.isTrue(second.steering.active);

        // Stopping the second run clears active status cleanly
        const secondShell = world.shells.get(second.threadId)!;
        world.shells.set(second.threadId, {
          ...secondShell,
          latestTurn: {
            turnId: TurnId.make("turn-3"),
            state: "interrupted",
            requestedAt: second.steering.startedAt,
            startedAt: second.steering.startedAt,
            completedAt: "2026-12-15T10:05:00.000Z",
            assistantMessageId: null,
          },
          session: {
            ...secondShell.session!,
            status: "stopped",
            activeTurnId: null,
          },
        });
        yield* boards.reconcileBoardSteering();
        const stoppedSnap = yield* boards.snapshot(projectId);
        assert.isFalse(stoppedSnap.steering?.active);
        assert.strictEqual(stoppedSnap.steering?.threadId, second.threadId);
      }).pipe(Effect.provide(makeTestLayer(world)));
    },
  );

  it.effect("rejects blank steering prompts and boards without any resolved model", () => {
    const world: TestWorld = {
      commands: [],
      shells: new Map(),
      defaultModel: null,
    };
    return Effect.gen(function* () {
      yield* runMigrations();
      const boards = yield* VibeBoards;

      const blankError = yield* boards.steerBoard({ projectId, prompt: "   " }).pipe(Effect.flip);
      assert.strictEqual(blankError._tag, "VibeInvalidRequestError");

      const noModelError = yield* boards
        .steerBoard({ projectId, prompt: "Clean up stale items" })
        .pipe(Effect.flip);
      assert.strictEqual(noModelError._tag, "VibeInvalidRequestError");
      assert.include(noModelError.message, "Choose a Builder or Advisor model");
    }).pipe(Effect.provide(makeTestLayer(world)));
  });

  it.effect(
    "persists and delivers image attachments for board steering, supports image-only steering, validates limits/mime/size, and cleans up on dispatch failure",
    () => {
      const tinyPngDataUrl =
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZkAAAAASUVORK5CYII=";
      const makeUpload = (name: string): UploadChatImageAttachment => ({
        type: "image",
        name: name as UploadChatImageAttachment["name"],
        mimeType: "image/png" as UploadChatImageAttachment["mimeType"],
        sizeBytes: NonNegativeInt.make(68),
        dataUrl: tinyPngDataUrl as UploadChatImageAttachment["dataUrl"],
      });
      const attachmentsDir = NodeFS.mkdtempSync(
        NodePath.join(NodeOS.tmpdir(), "solla-board-steer-attachments-"),
      );
      const world: TestWorld = {
        commands: [],
        shells: new Map(),
        defaultModel: model,
        attachmentsDir,
      };
      return Effect.ensuring(
        Effect.gen(function* () {
          yield* runMigrations();
          const boards = yield* VibeBoards;

          // Validation errors reject before creating any thread or writing files.
          const tooManyErr = yield* boards
            .steerBoard({
              projectId,
              prompt: "Too many screenshots",
              attachments: Array.from({ length: VIBE_MAX_ITEM_ATTACHMENTS + 1 }, (_, i) =>
                makeUpload(`img-${i}.png`),
              ),
            })
            .pipe(Effect.flip);
          assert.strictEqual(tooManyErr._tag, "VibeInvalidRequestError");
          assert.strictEqual(NodeFS.readdirSync(attachmentsDir).length, 0);

          const badMimeErr = yield* boards
            .steerBoard({
              projectId,
              prompt: "Wrong file type",
              attachments: [
                {
                  ...makeUpload("notes.txt"),
                  mimeType: "text/plain" as UploadChatImageAttachment["mimeType"],
                  dataUrl:
                    "data:text/plain;base64,aGVsbG8=" as UploadChatImageAttachment["dataUrl"],
                },
              ],
            })
            .pipe(Effect.flip);
          assert.strictEqual(badMimeErr._tag, "VibeInvalidRequestError");
          assert.strictEqual(NodeFS.readdirSync(attachmentsDir).length, 0);

          const oversizedErr = yield* boards
            .steerBoard({
              projectId,
              prompt: "Too big",
              attachments: [
                {
                  ...makeUpload("huge.png"),
                  sizeBytes: NonNegativeInt.make(PROVIDER_SEND_TURN_MAX_IMAGE_BYTES + 1),
                },
              ],
            })
            .pipe(Effect.flip);
          assert.strictEqual(oversizedErr._tag, "VibeInvalidRequestError");
          assert.strictEqual(NodeFS.readdirSync(attachmentsDir).length, 0);

          // Dispatch failure cleans up any written attachment files.
          world.failTurnStart = true;
          const dispatchErr = yield* boards
            .steerBoard({
              projectId,
              prompt: "Will fail on turn start",
              attachments: [makeUpload("rollback.png")],
            })
            .pipe(Effect.flip);
          assert.strictEqual(dispatchErr._tag, "VibeOperationError");
          assert.strictEqual(NodeFS.readdirSync(attachmentsDir).length, 0);
          world.failTurnStart = false;

          // Happy path: text + image attachment delivered on turn start and listed in prompt.
          const steered = yield* boards.steerBoard({
            projectId,
            prompt: "Triage the UI overlap shown here",
            attachments: [makeUpload("overlap.png")],
          });
          const turnCmd = world.commands.findLast(
            (cmd): cmd is Extract<OrchestrationCommand, { type: "thread.turn.start" }> =>
              cmd.type === "thread.turn.start" && cmd.threadId === steered.threadId,
          );
          assert.isDefined(turnCmd);
          assert.strictEqual(turnCmd.message.attachments.length, 1);
          const persisted = turnCmd.message.attachments[0]!;
          assert.strictEqual(persisted.name, "overlap.png");
          assert.include(turnCmd.message.text, "Attached media");
          assert.include(turnCmd.message.text, persisted.id);
          assert.include(turnCmd.message.text, "overlap.png");
          assert.strictEqual(NodeFS.readdirSync(attachmentsDir).length, 1);

          // Steering thread attachments remain resolvable for board item creation and retention,
          // and are NOT owned solely by the steering thread so deleting the steering chat never
          // unlinks files shared with Vibe items.
          const steerOwnerSegment = toSafeThreadAttachmentSegment(steered.threadId);
          assert.isNotNull(steerOwnerSegment);
          assert.isNull(ownedChatImagePath(steerOwnerSegment!, persisted));
          const referenced = yield* boards.store.listReferencedAttachmentIds();
          assert.isTrue(referenced.has(persisted.id));
          const createdFromSteer = yield* boards.createItem({
            projectId,
            title: "Fix overlap from board steer",
            description: "Created by board steering chat.",
            attachmentIds: [persisted.id],
          });
          assert.strictEqual(createdFromSteer.attachments?.[0]?.id, persisted.id);

          // Complete first steering run, then verify image-only board steering reuses the same chat cleanly.
          const firstShell = world.shells.get(steered.threadId)!;
          world.shells.set(steered.threadId, {
            ...firstShell,
            latestTurn: {
              turnId: TurnId.make("turn-done"),
              state: "completed",
              requestedAt: steered.steering.startedAt,
              startedAt: steered.steering.startedAt,
              completedAt: "2026-12-15T10:01:00.000Z",
              assistantMessageId: null,
            },
            session: {
              ...firstShell.session!,
              status: "ready",
              activeTurnId: null,
            },
          });
          yield* boards.reconcileBoardSteering();

          const imageOnly = yield* boards.steerBoard({
            projectId,
            prompt: "",
            attachments: [makeUpload("solo-screenshot.png")],
          });
          assert.strictEqual(imageOnly.threadId, steered.threadId);
          assert.strictEqual(imageOnly.steering.promptSummary, "Attached solo-screenshot.png");
          const secondTurnCmd = world.commands.findLast(
            (cmd): cmd is Extract<OrchestrationCommand, { type: "thread.turn.start" }> =>
              cmd.type === "thread.turn.start" && cmd.threadId === imageOnly.threadId,
          );
          assert.isDefined(secondTurnCmd);
          assert.strictEqual(secondTurnCmd.message.attachments.length, 1);
          assert.include(secondTurnCmd.message.text, "(See attached media.)");
        }).pipe(Effect.provide(makeTestLayer(world))),
        Effect.sync(() => {
          NodeFS.rmSync(attachmentsDir, { recursive: true, force: true });
        }),
      );
    },
  );

  it.effect(
    "treats a saturated steering chat with live background tasks as busy instead of rotating it",
    () => {
      const world: TestWorld = {
        commands: [],
        shells: new Map(),
        defaultModel: model,
      };
      return Effect.gen(function* () {
        yield* runMigrations();
        const nowMs = Date.parse("2026-12-15T10:05:00.000Z");
        yield* TestClock.setTime(nowMs);
        const sql = yield* SqlClient.SqlClient;
        const boards = yield* VibeBoards;
        const first = yield* boards.steerBoard({
          projectId,
          prompt: "Start background audit",
        });

        // Mark turn completed and saturate the turn count, while keeping a live background task.
        const shell = world.shells.get(first.threadId)!;
        world.shells.set(first.threadId, {
          ...shell,
          latestTurn: {
            turnId: TurnId.make("turn-settled"),
            state: "completed",
            requestedAt: "2026-12-15T10:00:00.000Z",
            startedAt: "2026-12-15T10:00:00.000Z",
            completedAt: "2026-12-15T10:00:30.000Z",
            assistantMessageId: null,
          },
          session: {
            ...shell.session!,
            status: "ready",
            activeTurnId: null,
          },
          backgroundTasks: {
            count: 1,
            startedAt: "2026-12-15T10:00:25.000Z",
            lastActivityAt: "2026-12-15T10:04:30.000Z",
          },
        });
        for (let i = 0; i < 40; i += 1) {
          yield* sql`
            INSERT INTO projection_thread_messages
              (message_id, thread_id, role, text, is_streaming, created_at, updated_at)
            VALUES (
              ${`steer-turn-${i}`},
              ${first.threadId},
              'user',
              ${`Turn ${i}`},
              0,
              '2026-12-15T10:00:00.000Z',
              '2026-12-15T10:00:00.000Z'
            )
          `;
        }

        const error = yield* Effect.flip(
          boards.steerBoard({
            projectId,
            prompt: "Follow up while background task runs",
          }),
        );
        assert.strictEqual(error._tag, "VibeInvalidRequestError");
        assert.include(error.message, "already running");
        assert.deepStrictEqual(
          world.commands.filter((cmd) => cmd.type === "thread.archive"),
          [],
        );
      }).pipe(Effect.provide(makeTestLayer(world)));
    },
  );
});
