// @effect-diagnostics nodeBuiltinImport:off - Attachment directory verification uses a throwaway temp directory in tests.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  VIBE_INTAKE_THREAD_ID_PREFIX,
  VIBE_INTAKE_THREAD_TITLE,
  isVibeIntakeThreadId,
  type ModelSelection,
  type OrchestrationCommand,
  type OrchestrationEvent,
  type OrchestrationProjectShell,
  type OrchestrationThreadShell,
  type UploadChatImageAttachment,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { ServerConfig } from "../config.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import { VibeStoreLive } from "../persistence/Layers/VibeStore.ts";
import * as NodeSqliteClient from "../persistence/NodeSqliteClient.ts";
import { ProviderService } from "../provider/Services/ProviderService.ts";
import { GitVcsDriver } from "../vcs/GitVcsDriver.ts";
import { VibeBoards, VibeBoardsLive } from "./VibeBoards.ts";
import { shouldWakeVibeSchedulerForEvent } from "./VibeScheduler.ts";

const encodeUnknownJson = Schema.encodeEffect(Schema.UnknownFromJsonString);

const projectA = ProjectId.make("project-alpha");
const projectB = ProjectId.make("project-beta");
const model: ModelSelection = {
  instanceId: ProviderInstanceId.make("mock-provider"),
  model: "mock-model",
};

const TINY_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2m0AAAAASUVORK5CYII=";

interface TestWorld {
  readonly steers?: Array<import("@t3tools/contracts").ProviderSendTurnInput>;
  readonly commands: Array<OrchestrationCommand>;
  readonly shells: Map<string, OrchestrationThreadShell>;
  defaultModel: ModelSelection | null;
  attachmentsDir?: string;
  failTurnStart?: boolean;
  /** Refuses `thread.archive`, as the engine does while a side chat is still working. */
  refuseArchive?: boolean;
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
        id === projectA || id === projectB
          ? Option.some({
              id,
              title: id === projectA ? "Alpha" : "Beta",
              workspaceRoot: id === projectA ? "/Users/me/alpha" : "/Users/me/beta",
              defaultModelSelection: world.defaultModel,
              scripts: [],
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
            } satisfies OrchestrationProjectShell)
          : Option.none(),
      ),
    // Like the real query, an archived chat has no live shell.
    getThreadShellById: (threadId) =>
      Effect.succeed(
        Option.fromNullishOr(world.shells.get(threadId)).pipe(
          Option.filter((shell) => shell.archivedAt === null),
        ),
      ),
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
            } else if (command.type === "thread.unarchive") {
              const shell = world.shells.get(command.threadId);
              if (!shell || shell.archivedAt === null) {
                return yield* Effect.fail(new Error("The chat is not archived") as never);
              }
              world.shells.set(command.threadId, { ...shell, archivedAt: null });
              yield* sql`
                UPDATE projection_threads SET archived_at = NULL WHERE thread_id = ${command.threadId}
              `.pipe(Effect.ignoreCause({ log: false }));
            } else if (command.type === "thread.archive") {
              if (world.refuseArchive) {
                return yield* Effect.fail(new Error("A side chat is still working") as never);
              }
              const now = IsoDateTime.make("2026-01-01T00:10:00.000Z");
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
                  latestUserMessageAt: command.createdAt,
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
  ).pipe(Layer.provide(database));

  const providerService = Layer.mock(ProviderService)({
    sendTurn: (input) =>
      Effect.sync(() => {
        world.steers?.push(input);
        return { threadId: input.threadId, turnId: input.liveSteerTarget!.activeTurnId };
      }),
    rollbackConversation: () => Effect.void,
    stopSession: () => Effect.void,
  });

  const git = Layer.mock(GitVcsDriver)({});
  const store = VibeStoreLive.pipe(Layer.provide(database));

  const configLayer =
    world.attachmentsDir !== undefined
      ? Layer.succeed(ServerConfig, { attachmentsDir: world.attachmentsDir } as never)
      : Layer.empty;

  const boards = VibeBoardsLive.pipe(
    Layer.provide(Layer.mergeAll(store, projections, engine, providerService, git, configLayer)),
  );

  return Layer.mergeAll(database, store, boards);
};

type IntakeThreadEventType =
  | "thread.turn-start-requested"
  | "thread.turn-interrupt-requested"
  | "thread.session-stop-requested"
  | "thread.unarchived";

/** Appends persisted thread events; `actorKind` separates the person's Stop from the server's own. */
const makeThreadEventInserter = (sql: SqlClient.SqlClient) => {
  let seq = 0;
  return (
    threadId: ThreadId,
    eventType: IntakeThreadEventType,
    occurredAt: string,
    actorKind: "client" | "server" = "client",
    commandId?: string,
  ) => {
    seq += 1;
    return sql`
      INSERT INTO orchestration_events (
        event_id, aggregate_kind, stream_id, stream_version, event_type,
        occurred_at, command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json
      ) VALUES (
        ${`evt-intake-${seq}`}, 'thread', ${threadId}, ${seq}, ${eventType},
        ${occurredAt}, ${commandId ?? `${actorKind === "server" ? "server:" : ""}cmd-${seq}`}, NULL, NULL,
        ${actorKind}, '{}', '{}'
      )
    `;
  };
};

/** Ends the chat's current turn, the way a provider's last event would. */
const settleShell = (
  world: TestWorld,
  threadId: ThreadId,
  state: "completed" | "incomplete" | "interrupted" | "error",
  sessionStatus: "ready" | "stopped" | "error",
) => {
  const shell = world.shells.get(threadId)!;
  world.shells.set(threadId, {
    ...shell,
    latestTurn: {
      ...shell.latestTurn!,
      state,
      completedAt: IsoDateTime.make("2026-01-01T00:05:00.000Z"),
    },
    session: { ...shell.session!, status: sessionStatus, activeTurnId: null, lastError: null },
  });
};

describe("VibeBoards failed Auto intake durability and recovery", () => {
  it.effect(
    "queues overlapping Auto-route requests onto the single shared chat, steers only the active turn, and never restarts finished routing",
    () => {
      const world: TestWorld = { commands: [], shells: new Map(), defaultModel: model, steers: [] };
      return Effect.gen(function* () {
        yield* runMigrations();
        const boards = yield* VibeBoards;
        const canonicalId = ThreadId.make(`${VIBE_INTAKE_THREAD_ID_PREFIX}${projectA}`);
        const first = yield* boards.autoIntake({ projectId: projectA, prompt: "First request" });
        const second = yield* boards.autoIntake({ projectId: projectA, prompt: "Second request" });
        assert.equal(first.threadId, canonicalId);
        assert.equal(second.threadId, canonicalId);
        assert.equal(world.shells.get(canonicalId)?.title, VIBE_INTAKE_THREAD_TITLE);
        assert.equal(
          world.commands.filter((cmd) => cmd.type === "thread.create").length,
          1,
          "overlapping Auto-route submissions must not spawn duplicate threads",
        );

        const activeRuns = (yield* boards.snapshot(projectA)).activeAutoIntakeRuns ?? [];
        assert.deepEqual(
          activeRuns.map((run) => [run.prompt, run.status]),
          [
            ["First request", "running"],
            ["Second request", "queued"],
          ],
        );

        const threadId = first.threadId;
        const session = world.shells.get(threadId)!.session!;
        const activeTurnId = session.activeTurnId!;
        const input = { projectId: projectA, threadId, activeTurnId, message: "Only mobile" };
        const before = world.commands.length;
        yield* Effect.flip(boards.steerAutoIntake({ ...input, projectId: projectB }));
        yield* Effect.flip(
          boards.steerAutoIntake({ ...input, activeTurnId: TurnId.make("old-turn") }),
        );
        yield* boards.steerAutoIntake(input);
        assert.equal(world.commands.length, before);
        yield* boards.createItem(
          { projectId: projectA, title: "Routed", description: "First request" },
          { intakeThreadId: threadId },
        );
        const after = world.commands.length;
        yield* Effect.flip(boards.steerAutoIntake(input));
        assert.equal(world.commands.length, after);
        assert.deepEqual(world.steers, [
          {
            threadId,
            input: "Only mobile",
            liveSteerTarget: {
              providerInstanceId: session.providerInstanceId ?? model.instanceId,
              activeTurnId,
            },
          },
        ]);

        // Once the first turn completes, reconcile pumps the queued second request onto the same chat.
        const s1 = world.shells.get(canonicalId)!;
        world.shells.set(canonicalId, {
          ...s1,
          latestTurn: {
            ...s1.latestTurn!,
            state: "completed",
            completedAt: IsoDateTime.make("2026-01-01T00:01:00.000Z"),
          },
          session: { ...s1.session!, status: "ready", activeTurnId: null, lastError: null },
        });
        yield* boards.reconcileAutoIntakeRuns();
        const afterPump = (yield* boards.snapshot(projectA)).activeAutoIntakeRuns ?? [];
        assert.deepEqual(
          afterPump.map((run) => [run.prompt, run.status]),
          [["Second request", "running"]],
        );
        assert.equal(world.commands.filter((cmd) => cmd.type === "thread.create").length, 1);
      }).pipe(Effect.provide(makeTestLayer(world)));
    },
  );

  it.effect("persists a failed Auto intake run when turn dispatch fails at startup", () => {
    const world: TestWorld = {
      commands: [],
      shells: new Map(),
      defaultModel: model,
      failTurnStart: true,
    };
    return Effect.gen(function* () {
      yield* runMigrations();
      const boards = yield* VibeBoards;
      const exit = yield* boards
        .autoIntake({
          projectId: projectA,
          prompt: "Fix broken sidebar collapse on narrow screens",
        })
        .pipe(Effect.exit);

      assert.equal(exit._tag, "Failure");

      const snap = yield* boards.snapshot(projectA);
      const runs = snap.autoIntakeRuns ?? [];
      assert.equal(runs.length, 1);
      assert.equal(runs[0]?.status, "failed");
      assert.equal(runs[0]?.failureKind, "start_failed");
      assert.equal(runs[0]?.prompt, "Fix broken sidebar collapse on narrow screens");
      assert.isTrue((runs[0]?.failureMessage ?? "").length > 0);
      assert.equal(runs[0]?.threadExists, true);

      // Isolated per project: projectB sees zero runs.
      const otherSnap = yield* boards.snapshot(projectB);
      assert.equal((otherSnap.autoIntakeRuns ?? []).length, 0);
    }).pipe(Effect.provide(makeTestLayer(world)));
  });

  it.effect(
    "surfaces async turn failure, interrupted, and completed-without-routing failures",
    () => {
      const world: TestWorld = {
        commands: [],
        shells: new Map(),
        defaultModel: model,
      };
      return Effect.gen(function* () {
        yield* runMigrations();
        const boards = yield* VibeBoards;

        const res1 = yield* boards.autoIntake({ projectId: projectA, prompt: "Error case" });
        const res2 = yield* boards.autoIntake({ projectId: projectA, prompt: "No routing case" });
        assert.isTrue(isVibeIntakeThreadId(res1.threadId));
        assert.equal(res2.threadId, res1.threadId);

        // Simulate provider turn error on res1 -> reconcile records turn_failed and starts queued res2 on the same chat.
        const s1 = world.shells.get(res1.threadId)!;
        world.shells.set(res1.threadId, {
          ...s1,
          latestTurn: {
            ...s1.latestTurn!,
            state: "error",
            completedAt: IsoDateTime.make("2026-01-01T00:01:00.000Z"),
          },
          session: {
            ...s1.session!,
            status: "error",
            activeTurnId: null,
            lastError: "Provider session crashed with 503",
          },
        });
        yield* boards.reconcileAutoIntakeRuns();

        // Simulate silent completion without routing on res2 -> reconcile records no_routing_result.
        const s2 = world.shells.get(res2.threadId)!;
        world.shells.set(res2.threadId, {
          ...s2,
          latestTurn: {
            ...s2.latestTurn!,
            state: "completed",
            completedAt: IsoDateTime.make("2026-01-01T00:02:00.000Z"),
          },
          session: { ...s2.session!, status: "ready", activeTurnId: null, lastError: null },
        });

        yield* boards.reconcileAutoIntakeRuns();
        const snap = yield* boards.snapshot(projectA);
        const runs = snap.autoIntakeRuns ?? [];
        assert.equal(runs.length, 2);

        const errRun = runs.find((r) => r.prompt === "Error case");
        const noRouteRun = runs.find((r) => r.prompt === "No routing case");
        assert.equal(errRun?.status, "failed");
        assert.equal(errRun?.failureKind, "turn_failed");
        assert.equal(errRun?.threadExists, true);
        assert.include(errRun?.failureMessage ?? "", "Auto-route ran into a problem");
        assert.notInclude(errRun?.failureMessage ?? "", "503");

        assert.equal(noRouteRun?.status, "failed");
        assert.equal(noRouteRun?.failureKind, "no_routing_result");
        assert.equal(noRouteRun?.threadExists, true);
      }).pipe(Effect.provide(makeTestLayer(world)));
    },
  );

  it.effect("reconciles late routing without duplicating on retry, and clears on dismiss", () => {
    const world: TestWorld = {
      commands: [],
      shells: new Map(),
      defaultModel: model,
    };
    return Effect.gen(function* () {
      yield* runMigrations();
      const boards = yield* VibeBoards;

      const started = yield* boards.autoIntake({ projectId: projectA, prompt: "Late router" });
      const s1 = world.shells.get(started.threadId)!;
      world.shells.set(started.threadId, {
        ...s1,
        latestTurn: {
          ...s1.latestTurn!,
          state: "error",
          completedAt: IsoDateTime.make("2026-01-01T00:01:00.000Z"),
        },
        session: { ...s1.session!, status: "error", activeTurnId: null, lastError: "Timed out" },
      });
      yield* boards.reconcileAutoIntakeRuns();

      const snapBefore = yield* boards.snapshot(projectA);
      const failedRun = snapBefore.autoIntakeRuns?.[0];
      assert.isDefined(failedRun);
      assert.equal(failedRun?.status, "failed");

      // Late success arrives via createItem linked to the intake thread.
      const created = yield* boards.createItem(
        { projectId: projectA, title: "Routed late", description: "Created late" },
        { intakeThreadId: started.threadId },
      );

      // Failed card clears immediately from snapshot, and retry reconciles without creating a duplicate.
      const snapAfter = yield* boards.snapshot(projectA);
      assert.equal((snapAfter.autoIntakeRuns ?? []).length, 0);

      const retryRes = yield* boards.retryAutoIntake({
        projectId: projectA,
        intakeId: failedRun!.intakeId,
      });
      assert.equal(retryRes.status, "reconciled");
      assert.equal(retryRes.routedItemId, created.itemId);
    }).pipe(Effect.provide(makeTestLayer(world)));
  });

  it.effect("releases the board lock after retrying with a changed worktree preference", () => {
    const world: TestWorld = {
      commands: [],
      shells: new Map(),
      defaultModel: model,
      failTurnStart: true,
    };
    return Effect.gen(function* () {
      yield* runMigrations();
      const boards = yield* VibeBoards;
      yield* boards.autoIntake({ projectId: projectA, prompt: "Add a chip" }).pipe(Effect.exit);
      const failed = (yield* boards.snapshot(projectA)).autoIntakeRuns?.[0];
      assert.isDefined(failed);
      world.failTurnStart = false;
      const retry = yield* boards.retryAutoIntake({
        projectId: projectA,
        intakeId: failed!.intakeId,
        keepWorktree: false,
      });
      assert.equal(retry.status, "started");
      assert.equal((yield* boards.snapshot(projectA)).board.keepWorktreeDefault, false);
      const item = yield* boards.createItem(
        { projectId: projectA, title: "Add a chip", description: "" },
        { intakeThreadId: retry.threadId! },
      );
      assert.equal(item.keepWorktree, false);
      yield* boards.createItem({ projectId: projectB, title: "Second board", description: "" });
    }).pipe(Effect.provide(makeTestLayer(world)));
  });

  it.effect(
    "preserves attachments on edit-and-retry and clears dismissed runs across reloads",
    () => {
      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-auto-intake-test-"));
      const world: TestWorld = {
        commands: [],
        shells: new Map(),
        defaultModel: model,
        attachmentsDir: tmpDir,
        failTurnStart: true,
      };
      const upload: UploadChatImageAttachment = {
        type: "image",
        name: "broken-card.png",
        mimeType: "image/png",
        sizeBytes: NonNegativeInt.make(68),
        dataUrl: TINY_PNG_DATA_URL,
      };
      return Effect.gen(function* () {
        yield* runMigrations();
        const boards = yield* VibeBoards;

        yield* boards
          .autoIntake({
            projectId: projectA,
            prompt: "Original prompt with screenshot",
            attachments: [upload],
          })
          .pipe(Effect.exit);

        const failedSnap = yield* boards.snapshot(projectA);
        const failedRun = failedSnap.autoIntakeRuns?.[0];
        assert.isDefined(failedRun);
        assert.equal(failedRun?.attachments.length, 1);
        const keptId = failedRun!.attachments[0]!.id;

        // Turn dispatch succeeds on retry; keep attachment and edit prompt.
        world.failTurnStart = false;
        const retried = yield* boards.retryAutoIntake({
          projectId: projectA,
          intakeId: failedRun!.intakeId,
          prompt: "Updated prompt keeping screenshot",
          keepAttachmentIds: [keptId],
        });
        assert.equal(retried.status, "started");
        assert.isNotNull(retried.threadId);

        // Verify the retried thread.turn.start received the preserved attachment.
        const lastTurnStart = [...world.commands]
          .toReversed()
          .find((cmd) => cmd.type === "thread.turn.start");
        assert.isDefined(lastTurnStart);
        if (lastTurnStart?.type === "thread.turn.start") {
          assert.equal(lastTurnStart.message.attachments.length, 1);
          assert.equal(lastTurnStart.message.attachments[0]?.id, keptId);
        }

        // Now simulate failure again and test dismiss persistence.
        const s2 = world.shells.get(retried.threadId!)!;
        world.shells.set(retried.threadId!, {
          ...s2,
          latestTurn: {
            ...s2.latestTurn!,
            state: "interrupted",
            completedAt: IsoDateTime.make("2026-01-01T00:02:00.000Z"),
          },
          session: { ...s2.session!, status: "stopped", activeTurnId: null, lastError: null },
        });
        yield* boards.reconcileAutoIntakeRuns();
        const snapFailedAgain = yield* boards.snapshot(projectA);
        assert.equal(snapFailedAgain.autoIntakeRuns?.length, 1);

        yield* boards.dismissAutoIntake({ projectId: projectA, intakeId: failedRun!.intakeId });
        const snapDismissed = yield* boards.snapshot(projectA);
        assert.equal((snapDismissed.autoIntakeRuns ?? []).length, 0);
        // Stays dismissed after reconciliation.
        yield* boards.reconcileAutoIntakeRuns();
        const snapAfterReconcile = yield* boards.snapshot(projectA);
        assert.equal((snapAfterReconcile.autoIntakeRuns ?? []).length, 0);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            NodeFS.rmSync(tmpDir, { recursive: true, force: true });
          }),
        ),
        Effect.provide(makeTestLayer(world)),
      );
    },
  );

  it.effect("keeps successful consult-notified Auto intake clean with zero error cards", () => {
    const world: TestWorld = {
      commands: [],
      shells: new Map(),
      defaultModel: model,
    };
    return Effect.gen(function* () {
      yield* runMigrations();
      const boards = yield* VibeBoards;

      const started = yield* boards.autoIntake({
        projectId: projectA,
        prompt: "Forward to active worker",
      });
      yield* boards.recordAutoIntakeRouting({
        intakeThreadId: started.threadId,
        outcome: "notified_thread",
        targetThreadId: ThreadId.make("vibe-item:existing:worker"),
      });

      const s = world.shells.get(started.threadId)!;
      world.shells.set(started.threadId, {
        ...s,
        latestTurn: {
          ...s.latestTurn!,
          state: "completed",
          completedAt: IsoDateTime.make("2026-01-01T00:01:00.000Z"),
        },
        session: { ...s.session!, status: "ready", activeTurnId: null, lastError: null },
      });
      yield* boards.reconcileAutoIntakeRuns();

      const snap = yield* boards.snapshot(projectA);
      assert.equal((snap.autoIntakeRuns ?? []).length, 0);
    }).pipe(Effect.provide(makeTestLayer(world)));
  });

  it.effect(
    "shares device resource presets and custom resources into Auto intake prompts and persists requiredResources on heavy tickets while keeping routine tickets unreserved",
    () => {
      const world: TestWorld = {
        commands: [],
        shells: new Map(),
        defaultModel: model,
      };
      return Effect.gen(function* () {
        yield* runMigrations();
        const boards = yield* VibeBoards;

        // Configure device pool from Project A — Project B shares the exact same execution device pool.
        yield* boards.updateBoard({
          projectId: projectA,
          hostResources: [
            {
              name: "CPU" as never,
              capacity: NonNegativeInt.make(2),
              kind: "preset",
              presetId: "cpu",
            },
            {
              name: "Unity Editor" as never,
              capacity: NonNegativeInt.make(1),
              kind: "custom",
              presetId: null,
            },
          ],
        });

        const snapB = yield* boards.snapshot(projectB);
        assert.deepEqual(
          (snapB.board.hostResources ?? []).map((entry) => entry.name),
          ["CPU", "Unity Editor"],
        );

        // Start Auto intake on Project B and verify the agent prompt exposes device resources + opt-in guidance.
        yield* boards.autoIntake({
          projectId: projectB,
          prompt: "Rebuild scene lightmaps in Unity and also fix a README typo",
        });
        const turnStart = [...world.commands]
          .toReversed()
          .find((cmd) => cmd.type === "thread.turn.start");
        assert.isDefined(turnStart);
        if (turnStart?.type === "thread.turn.start") {
          assert.include(turnStart.message.text, "Unity Editor");
          assert.include(turnStart.message.text, "CPU");
          assert.include(turnStart.message.text, "requiredResources");
        }

        // Heavy ticket persists requiredResources; routine ticket remains unreserved without extra prompt.
        const heavy = yield* boards.createItem({
          projectId: projectB,
          title: "Rebuild scene lightmaps",
          description: "Open Unity Editor and rebake lighting",
          requiredResources: ["Unity Editor" as never],
        });
        const routine = yield* boards.createItem({
          projectId: projectB,
          title: "Fix README typo",
          description: "Routine documentation edit",
        });

        assert.deepEqual(heavy.requiredResources, [
          { resource: "Unity Editor", amount: 1, unit: "count", legacyFallback: true },
        ]);
        assert.deepEqual(routine.requiredResources ?? [], []);
      }).pipe(Effect.provide(makeTestLayer(world)));
    },
  );

  it.effect(
    "tracks live overview routing counts across entry, concurrency, routing completion, failure, cancellation, deletion, retry, and project isolation",
    () => {
      const world: TestWorld = {
        commands: [],
        shells: new Map(),
        defaultModel: model,
      };
      return Effect.gen(function* () {
        yield* runMigrations();
        const boards = yield* VibeBoards;

        // Seed queued + future-scheduled items on projectA and ensure projectB exists.
        yield* boards.createItem({
          projectId: projectA,
          title: "Ready item",
          description: "Ready to run now",
        });
        yield* boards.createItem({
          projectId: projectA,
          title: "Scheduled item",
          description: "Runs in the future",
          schedule: {
            kind: "once",
            runAt: IsoDateTime.make("2099-01-01T00:00:00.000Z"),
            timezone: "UTC",
          },
        });
        yield* boards.createItem({
          projectId: projectB,
          title: "Beta item",
          description: "Isolated project",
        });

        const countsFor = (
          overview: {
            readonly boards: ReadonlyArray<{
              readonly projectId: ProjectId;
              readonly counts: {
                readonly queued: number;
                readonly scheduled?: number;
                readonly routing?: number;
              };
            }>;
          },
          pid: ProjectId,
        ) => overview.boards.find((entry) => entry.projectId === pid)?.counts;

        // Baseline: zero routing, independent queued and scheduled totals.
        const initial = yield* boards.overview;
        assert.equal(countsFor(initial, projectA)?.routing, undefined);
        assert.equal(countsFor(initial, projectA)?.queued, 2);
        assert.equal(countsFor(initial, projectA)?.scheduled, 1);
        assert.equal(countsFor(initial, projectB)?.routing, undefined);

        // Enter routing: 1 then 2 concurrent runs on projectA; projectB stays isolated at 0.
        const run1 = yield* boards.autoIntake({ projectId: projectA, prompt: "First route" });
        const afterOne = yield* boards.overview;
        assert.equal(countsFor(afterOne, projectA)?.routing, 1);
        assert.equal(countsFor(afterOne, projectA)?.queued, 2);
        assert.equal(countsFor(afterOne, projectA)?.scheduled, 1);
        assert.equal(countsFor(afterOne, projectB)?.routing, undefined);

        const run2 = yield* boards.autoIntake({ projectId: projectA, prompt: "Second route" });
        const afterTwo = yield* boards.overview;
        assert.equal(countsFor(afterTwo, projectA)?.routing, 2);
        assert.equal(countsFor(afterTwo, projectA)?.queued, 2);
        assert.equal(countsFor(afterTwo, projectA)?.scheduled, 1);
        assert.equal(countsFor(afterTwo, projectB)?.routing, undefined);

        // Leave routing via successful createItem (routed): routing drops 2 -> 1 (run2 stays queued), queued increases 2 -> 3.
        yield* boards.createItem(
          {
            projectId: projectA,
            title: "Created by first route",
            description: "Routed cleanly",
          },
          { intakeThreadId: run1.threadId },
        );
        const afterRouted = yield* boards.overview;
        assert.equal(countsFor(afterRouted, projectA)?.routing, 1);
        assert.equal(countsFor(afterRouted, projectA)?.queued, 3);
        assert.equal(countsFor(afterRouted, projectA)?.scheduled, 1);

        // Complete run1's turn and reconcile so queued run2 starts on the shared chat.
        const shell1 = world.shells.get(run1.threadId)!;
        world.shells.set(run1.threadId, {
          ...shell1,
          latestTurn: {
            ...shell1.latestTurn!,
            state: "completed",
            completedAt: IsoDateTime.make("2026-01-01T00:01:00.000Z"),
          },
          session: { ...shell1.session!, status: "ready", activeTurnId: null, lastError: null },
        });
        yield* boards.reconcileAutoIntakeRuns();
        assert.equal(countsFor(yield* boards.overview, projectA)?.routing, 1);

        // Leave routing via cancellation (interrupted turn) -> drops 1 -> 0 (omitted).
        const shell2 = world.shells.get(run2.threadId)!;
        world.shells.set(run2.threadId, {
          ...shell2,
          latestTurn: {
            ...shell2.latestTurn!,
            state: "interrupted",
            completedAt: IsoDateTime.make("2026-01-01T00:02:00.000Z"),
          },
          session: { ...shell2.session!, status: "ready", activeTurnId: null, lastError: null },
        });
        // Even before reconciliation runs, overview excludes settled/cancelled shells.
        const beforeReconcile = yield* boards.overview;
        assert.equal(countsFor(beforeReconcile, projectA)?.routing, undefined);
        yield* boards.reconcileAutoIntakeRuns();
        const afterCancel = yield* boards.overview;
        assert.equal(countsFor(afterCancel, projectA)?.routing, undefined);

        // Retry failed run2: counts once (1), never duplicated.
        assert.isDefined(run2.intakeId);
        const retried = yield* boards.retryAutoIntake({
          projectId: projectA,
          intakeId: run2.intakeId!,
        });
        assert.equal(retried.status, "started");
        const afterRetry = yield* boards.overview;
        assert.equal(countsFor(afterRetry, projectA)?.routing, 1);

        // Explicit deletion of intake thread within grace window clears routing immediately.
        world.shells.delete(retried.threadId!);
        yield* boards.reconcileAutoIntakeRuns(undefined, { deletedThreadId: retried.threadId! });
        const afterDelete = yield* boards.overview;
        assert.equal(countsFor(afterDelete, projectA)?.routing, undefined);

        // Startup failure never leaves a stale routing count.
        world.failTurnStart = true;
        const failExit = yield* boards
          .autoIntake({ projectId: projectA, prompt: "Startup failure" })
          .pipe(Effect.exit);
        assert.equal(failExit._tag, "Failure");
        const afterStartFailure = yield* boards.overview;
        assert.equal(countsFor(afterStartFailure, projectA)?.routing, undefined);
      }).pipe(Effect.provide(makeTestLayer(world)));
    },
  );

  it.effect(
    "isolates keepWorktree across sequential runs on the reused Auto-route chat, supports legacy suffix fallback, updates modelSelection, reopens an archived chat, and rotates at the cap",
    () => {
      const world: TestWorld = { commands: [], shells: new Map(), defaultModel: model };
      const alternateModel: ModelSelection = {
        instanceId: ProviderInstanceId.make("mock-provider"),
        model: "mock-model-v2",
      };
      const prevMaxIntakeTurns = process.env.T3CODE_VIBE_MAX_INTAKE_THREAD_TURNS;
      return Effect.ensuring(
        Effect.gen(function* () {
          yield* runMigrations();
          const boards = yield* VibeBoards;
          const sql = yield* SqlClient.SqlClient;
          const canonical0 = ThreadId.make(`${VIBE_INTAKE_THREAD_ID_PREFIX}${projectA}`);

          // Run 1 with keepWorktree: true
          const run1 = yield* boards.autoIntake({
            projectId: projectA,
            prompt: "Keep worktree task",
            keepWorktree: true,
          });
          assert.equal(run1.threadId, canonical0);
          const item1 = yield* boards.createItem(
            { projectId: projectA, title: "Item 1", description: "From run 1" },
            { intakeThreadId: canonical0 },
          );
          assert.equal(item1.keepWorktree, true);
          // Second item in the same turn still inherits Run 1's keepWorktree: true
          const item1b = yield* boards.createItem(
            { projectId: projectA, title: "Item 1b", description: "Also from run 1" },
            { intakeThreadId: canonical0 },
          );
          assert.equal(item1b.keepWorktree, true);

          // Finish Run 1's turn on canonical0
          const s1 = world.shells.get(canonical0)!;
          world.shells.set(canonical0, {
            ...s1,
            latestTurn: {
              ...s1.latestTurn!,
              state: "completed",
              completedAt: IsoDateTime.make("2026-01-01T00:01:00.000Z"),
            },
            session: { ...s1.session!, status: "ready", activeTurnId: null, lastError: null },
          });

          // Run 2 with keepWorktree: false and a different model reuses canonical0 without leaking Run 1's keepWorktree
          const run2 = yield* boards.autoIntake({
            projectId: projectA,
            prompt: "Clean worktree task",
            keepWorktree: false,
            modelSelection: alternateModel,
          });
          assert.equal(run2.threadId, canonical0);
          assert.equal(world.commands.filter((cmd) => cmd.type === "thread.create").length, 1);
          assert.deepEqual(world.shells.get(canonical0)?.modelSelection, alternateModel);

          const item2 = yield* boards.createItem(
            { projectId: projectA, title: "Item 2", description: "From run 2" },
            { intakeThreadId: canonical0 },
          );
          assert.equal(item2.keepWorktree, false);

          // Legacy :keep / :clean thread suffix fallback still works when no run record matches
          const legacyKeepItem = yield* boards.createItem(
            { projectId: projectA, title: "Legacy keep", description: "" },
            {
              intakeThreadId: ThreadId.make(`${VIBE_INTAKE_THREAD_ID_PREFIX}${projectA}:old1:keep`),
            },
          );
          assert.equal(legacyKeepItem.keepWorktree, true);

          // Complete Run 2 and hit turn cap (2 turns) -> archives canonical0 and rotates to :e1
          process.env.T3CODE_VIBE_MAX_INTAKE_THREAD_TURNS = "2";
          const s2 = world.shells.get(canonical0)!;
          world.shells.set(canonical0, {
            ...s2,
            latestTurn: {
              ...s2.latestTurn!,
              state: "completed",
              completedAt: IsoDateTime.make("2026-01-01T00:02:00.000Z"),
            },
            session: { ...s2.session!, status: "ready", activeTurnId: null, lastError: null },
          });
          const run3 = yield* boards.autoIntake({
            projectId: projectA,
            prompt: "Rotate after turn cap",
          });
          const canonical1 = ThreadId.make(`${VIBE_INTAKE_THREAD_ID_PREFIX}${projectA}:e1`);
          assert.equal(run3.threadId, canonical1);
          assert.equal(world.shells.get(canonical1)?.title, VIBE_INTAKE_THREAD_TITLE);
          assert.isTrue(
            world.commands.some(
              (cmd) => cmd.type === "thread.archive" && cmd.threadId === canonical0,
            ),
          );

          // An archived :e1 with a turn to spare is reopened rather than replaced by :e2
          const s3 = world.shells.get(canonical1)!;
          world.shells.set(canonical1, {
            ...s3,
            archivedAt: IsoDateTime.make("2026-01-01T00:03:00.000Z"),
            latestTurn: {
              ...s3.latestTurn!,
              state: "completed",
              completedAt: IsoDateTime.make("2026-01-01T00:03:00.000Z"),
            },
            session: { ...s3.session!, status: "ready", activeTurnId: null, lastError: null },
          });
          yield* sql`
            UPDATE projection_threads SET archived_at = '2026-01-01T00:03:00.000Z' WHERE thread_id = ${canonical1}
          `;
          // Someone archived it mid-route, so the unfinished run first has to outlast its grace period.
          yield* TestClock.adjust(Duration.seconds(16));
          yield* boards.reconcileAutoIntakeRuns();
          const run4 = yield* boards.autoIntake({
            projectId: projectA,
            prompt: "Reopen after archive",
          });
          assert.equal(run4.threadId, canonical1);
          assert.isNull(world.shells.get(canonical1)?.archivedAt);
        }).pipe(Effect.provide(makeTestLayer(world))),
        Effect.sync(() => {
          if (prevMaxIntakeTurns === undefined)
            delete process.env.T3CODE_VIBE_MAX_INTAKE_THREAD_TURNS;
          else process.env.T3CODE_VIBE_MAX_INTAKE_THREAD_TURNS = prevMaxIntakeTurns;
        }),
      );
    },
  );

  it.effect(
    "never spin-wakes or rewrites queued runs while a mid-turn routed run finishes, guards dismissAutoIntake on running runs, and protects canonical Deploy and Release epochs from auto-archival",
    () => {
      const world: TestWorld = { commands: [], shells: new Map(), defaultModel: model };
      return Effect.gen(function* () {
        yield* runMigrations();
        const boards = yield* VibeBoards;
        const sql = yield* SqlClient.SqlClient;
        const canonical0 = ThreadId.make(`${VIBE_INTAKE_THREAD_ID_PREFIX}${projectA}`);

        // 1. Run 1 starts, Run 2 queues behind it on the same canonical thread.
        const run1 = yield* boards.autoIntake({ projectId: projectA, prompt: "First live route" });
        const run2 = yield* boards.autoIntake({
          projectId: projectA,
          prompt: "Second queued route",
        });
        assert.equal(run1.threadId, canonical0);
        assert.equal(run2.threadId, canonical0);

        // Guard: dismissAutoIntake rejects active running runs without mutating status.
        const runningDismissErr = yield* boards
          .dismissAutoIntake({ projectId: projectA, intakeId: run1.intakeId! })
          .pipe(Effect.flip);
        assert.equal(runningDismissErr._tag, "VibeInvalidRequestError");
        const run1StillRunning = Option.getOrThrow(
          yield* boards.store.getAutoIntakeRun(run1.intakeId!),
        );
        assert.equal(run1StillRunning.status, "running");

        // Run 1 routes mid-turn via createItem (marks run1 'succeeded' while its provider turn is still running).
        yield* boards.createItem(
          { projectId: projectA, title: "Created mid-turn", description: "Still wrapping up" },
          { intakeThreadId: canonical0 },
        );

        // Snapshot keeps Run 1's summary while its turn is still active alongside queued Run 2.
        const wrappingActive = (yield* boards.snapshot(projectA)).activeAutoIntakeRuns ?? [];
        assert.deepEqual(
          wrappingActive.map((entry) => [entry.prompt, entry.status]),
          [
            ["First live route", "succeeded"],
            ["Second queued route", "queued"],
          ],
        );

        // Drain any pre-existing wake signal from createItem, then run reconcileAutoIntakeRuns 3 times
        // while Run 1's turn is still running: must emit 0 wakes and perform 0 writes on queued Run 2.
        const pollWake = Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(
            boards.takeWake.pipe(Effect.timeoutOption(Duration.millis(10))),
          );
          yield* TestClock.adjust(Duration.millis(20));
          return yield* Fiber.join(fiber);
        });
        while (Option.isSome(yield* pollWake)) {
          // drain prior wakes
        }
        const queuedBefore = Option.getOrThrow(
          yield* boards.store.getAutoIntakeRun(run2.intakeId!),
        );
        for (let i = 0; i < 3; i += 1) {
          yield* boards.reconcileAutoIntakeRuns();
        }
        const wakeDuringBusy = yield* pollWake;
        assert.isTrue(Option.isNone(wakeDuringBusy), "reconcile must not self-wake while busy");
        const queuedAfter = Option.getOrThrow(yield* boards.store.getAutoIntakeRun(run2.intakeId!));
        assert.equal(queuedAfter.status, "queued");
        assert.equal(queuedAfter.updatedAt, queuedBefore.updatedAt);

        // Dismissing a queued run before it starts succeeds cleanly.
        const run3 = yield* boards.autoIntake({ projectId: projectA, prompt: "Cancel me queued" });
        yield* boards.dismissAutoIntake({ projectId: projectA, intakeId: run3.intakeId! });
        assert.equal(
          Option.getOrThrow(yield* boards.store.getAutoIntakeRun(run3.intakeId!)).status,
          "dismissed",
        );

        // Once Run 1's turn completes, reconcile pumps Run 2 once onto the same canonical chat.
        const s1 = world.shells.get(canonical0)!;
        world.shells.set(canonical0, {
          ...s1,
          latestTurn: {
            ...s1.latestTurn!,
            state: "completed",
            completedAt: IsoDateTime.make("2026-01-01T00:01:00.000Z"),
          },
          session: { ...s1.session!, status: "ready", activeTurnId: null, lastError: null },
        });
        yield* boards.reconcileAutoIntakeRuns();
        assert.equal(
          Option.getOrThrow(yield* boards.store.getAutoIntakeRun(run2.intakeId!)).status,
          "running",
        );

        // 2. Archive eligibility protects canonical epoch 0 and :e1+ threads across deploy/release
        // while keeping legacy non-canonical release/deploy threads archive-eligible. Auto-route
        // chats are never archived by age: that path takes no board lock.
        const oldSettled = "2020-01-01T00:00:00.000Z";
        const canonicalProtected = [
          ThreadId.make(`vibe-intake:${projectA}:e1`),
          ThreadId.make(`vibe-intake:${projectA}:abc123:clean`),
          ThreadId.make(`vibe-deploy:${projectA}`),
          ThreadId.make(`vibe-deploy:${projectA}:e1`),
          ThreadId.make(`vibe-release:${projectA}`),
          ThreadId.make(`vibe-release:${projectA}:e1`),
        ];
        const legacyArchiveable = [
          ThreadId.make(`vibe-deploy:rel-legacy:xyz`),
          ThreadId.make(`vibe-release:item-legacy:xyz`),
        ];
        for (const tid of [...canonicalProtected, ...legacyArchiveable]) {
          yield* sql`
            INSERT INTO projection_threads (
              thread_id, project_id, title, created_at, updated_at, settled_override, settled_at
            ) VALUES (
              ${tid}, ${projectA}, 'Settled thread', ${oldSettled}, ${oldSettled}, 'settled', ${oldSettled}
            )
          `;
        }
        const eligible = yield* boards.store.listArchiveEligibleVibeThreads({
          helperSettledBeforeIso: "2026-01-01T00:00:00.000Z",
          doneSettledBeforeIso: "2026-01-01T00:00:00.000Z",
          limit: 50,
        });
        for (const tid of canonicalProtected) {
          assert.notInclude(eligible, tid);
        }
        for (const tid of legacyArchiveable) {
          assert.include(eligible, tid);
        }
      }).pipe(Effect.provide(makeTestLayer(world)));
    },
  );

  it.effect(
    "keeps a cancelled Auto-route neutral across teardown, late completion, and board refresh while preserving uncancelled no-result failures on reused chats",
    () => {
      const world: TestWorld = {
        commands: [],
        shells: new Map(),
        defaultModel: model,
      };
      return Effect.gen(function* () {
        yield* runMigrations();
        const boards = yield* VibeBoards;
        const insertEvent = makeThreadEventInserter(yield* SqlClient.SqlClient);

        // 1. User cancels an in-progress Auto-route (queued sibling preserved).
        const run1 = yield* boards.autoIntake({
          projectId: projectA,
          prompt: "Cancel this auto-route",
        });
        const run2 = yield* boards.autoIntake({
          projectId: projectA,
          prompt: "Queued behind cancelled route",
        });
        const sharedThreadId = run1.threadId;
        assert.equal(run2.threadId, sharedThreadId);

        yield* insertEvent(
          sharedThreadId,
          "thread.turn-start-requested",
          "2026-01-01T00:00:01.000Z",
        );
        yield* insertEvent(
          sharedThreadId,
          "thread.turn-interrupt-requested",
          "2026-01-01T00:00:30.000Z",
        );
        yield* boards.cancelStoppedAutoIntake(sharedThreadId);

        // While the provider session is still tearing down:
        // - overview routing count drops from 2 to 1 (only queued run2 remains pending)
        // - cancelledAutoIntakeRuns keeps run1 attached, apart from the active runs (no title/routing flicker)
        // - autoIntakeRuns (failed cards) stays empty
        const duringTeardownOverview = yield* boards.overview;
        assert.equal(
          duringTeardownOverview.boards.find((entry) => entry.projectId === projectA)?.counts
            .routing,
          1,
        );
        const teardownSnap = yield* boards.snapshot(projectA);
        assert.equal((teardownSnap.autoIntakeRuns ?? []).length, 0);
        assert.deepEqual(
          (teardownSnap.activeAutoIntakeRuns ?? []).map((entry) => [entry.prompt, entry.status]),
          [["Queued behind cancelled route", "queued"]],
        );
        assert.deepEqual(
          (teardownSnap.cancelledAutoIntakeRuns ?? []).map((entry) => [entry.prompt, entry.status]),
          [["Cancel this auto-route", "cancelled"]],
        );

        // Late completion event lands without creating or matching a Vibe item, followed by reconcile and refresh.
        const shellAfterRun1 = world.shells.get(sharedThreadId)!;
        world.shells.set(sharedThreadId, {
          ...shellAfterRun1,
          latestTurn: {
            ...shellAfterRun1.latestTurn!,
            state: "completed",
            completedAt: IsoDateTime.make("2026-01-01T00:01:00.000Z"),
          },
          session: {
            ...shellAfterRun1.session!,
            status: "ready",
            activeTurnId: null,
            lastError: null,
          },
        });
        yield* boards.reconcileAutoIntakeRuns();

        const run1Record = Option.getOrThrow(yield* boards.store.getAutoIntakeRun(run1.intakeId!));
        assert.equal(run1Record.status, "cancelled");
        assert.isNull(run1Record.failureKind);
        assert.isNull(run1Record.errorSummary);

        // Board refresh shows zero failed cards, and queued run2 has been pumped cleanly onto the shared chat.
        const afterRun1Snap = yield* boards.snapshot(projectA);
        assert.equal((afterRun1Snap.autoIntakeRuns ?? []).length, 0);
        assert.deepEqual(
          (afterRun1Snap.activeAutoIntakeRuns ?? []).map((entry) => [entry.prompt, entry.status]),
          [["Queued behind cancelled route", "running"]],
        );
        assert.isUndefined(afterRun1Snap.cancelledAutoIntakeRuns);

        // 2. Event-log fallback: if reconcile runs after thread.turn-interrupt-requested (before the live cancel),
        // even a trailing "completed" turn still settles as "cancelled" instead of "no_routing_result".
        yield* insertEvent(
          sharedThreadId,
          "thread.turn-start-requested",
          "2026-01-01T00:01:01.000Z",
        );
        yield* insertEvent(
          sharedThreadId,
          "thread.turn-interrupt-requested",
          "2026-01-01T00:01:05.000Z",
        );
        const shellAfterRun2 = world.shells.get(sharedThreadId)!;
        world.shells.set(sharedThreadId, {
          ...shellAfterRun2,
          latestTurn: {
            ...shellAfterRun2.latestTurn!,
            state: "completed",
            completedAt: IsoDateTime.make("2026-01-01T00:01:06.000Z"),
          },
          session: {
            ...shellAfterRun2.session!,
            status: "stopped",
            activeTurnId: null,
            lastError: null,
          },
        });
        yield* boards.reconcileAutoIntakeRuns();

        const run2Record = Option.getOrThrow(yield* boards.store.getAutoIntakeRun(run2.intakeId!));
        assert.equal(run2Record.status, "cancelled");
        assert.isNull(run2Record.failureKind);
        const afterRun2Snap = yield* boards.snapshot(projectA);
        assert.equal((afterRun2Snap.autoIntakeRuns ?? []).length, 0);
        assert.equal((afterRun2Snap.activeAutoIntakeRuns ?? []).length, 0);
        const afterRun2Overview = yield* boards.overview;
        assert.equal(
          afterRun2Overview.boards.find((entry) => entry.projectId === projectA)?.counts.routing,
          undefined,
        );

        // 3. Subsequent uncancelled run on the SAME reused chat that finishes without routing
        // MUST still surface as a genuine no_routing_result failure (prior cancel must not taint it).
        const run3 = yield* boards.autoIntake({
          projectId: projectA,
          prompt: "Uncancelled no-result route",
        });
        assert.equal(run3.threadId, sharedThreadId);
        yield* insertEvent(
          sharedThreadId,
          "thread.turn-start-requested",
          "2026-01-01T00:02:00.000Z",
        );
        const shellAfterRun3 = world.shells.get(sharedThreadId)!;
        world.shells.set(sharedThreadId, {
          ...shellAfterRun3,
          latestTurn: {
            ...shellAfterRun3.latestTurn!,
            state: "completed",
            completedAt: IsoDateTime.make("2026-01-01T00:02:10.000Z"),
          },
          session: {
            ...shellAfterRun3.session!,
            status: "ready",
            activeTurnId: null,
            lastError: null,
          },
        });
        yield* boards.reconcileAutoIntakeRuns();

        const afterRun3Snap = yield* boards.snapshot(projectA);
        assert.equal((afterRun3Snap.autoIntakeRuns ?? []).length, 1);
        const failedRun3 = afterRun3Snap.autoIntakeRuns![0]!;
        assert.equal(failedRun3.intakeId, run3.intakeId);
        assert.equal(failedRun3.status, "failed");
        assert.equal(failedRun3.failureKind, "no_routing_result");
        assert.include(
          failedRun3.failureMessage ?? "",
          "Auto-route finished without creating or matching a Vibe item",
        );

        // 4. Session stop event (thread.session-stop-requested) also reconciles as cancelled, never failed.
        const run4 = yield* boards.autoIntake({
          projectId: projectA,
          prompt: "Session-stopped route",
        });
        yield* insertEvent(
          sharedThreadId,
          "thread.turn-start-requested",
          "2026-01-01T00:03:00.000Z",
        );
        yield* insertEvent(
          sharedThreadId,
          "thread.session-stop-requested",
          "2026-01-01T00:03:05.000Z",
        );
        const shellAfterRun4 = world.shells.get(sharedThreadId)!;
        world.shells.set(sharedThreadId, {
          ...shellAfterRun4,
          latestTurn: {
            ...shellAfterRun4.latestTurn!,
            state: "incomplete",
            completedAt: IsoDateTime.make("2026-01-01T00:03:06.000Z"),
          },
          session: {
            ...shellAfterRun4.session!,
            status: "stopped",
            activeTurnId: null,
            lastError: null,
          },
        });
        yield* boards.reconcileAutoIntakeRuns();

        const run4Record = Option.getOrThrow(yield* boards.store.getAutoIntakeRun(run4.intakeId!));
        assert.equal(run4Record.status, "cancelled");
        assert.isNull(run4Record.failureKind);
        // Only the genuine uncancelled failure (run3) appears in failed autoIntakeRuns.
        const finalSnap = yield* boards.snapshot(projectA);
        assert.deepEqual(
          (finalSnap.autoIntakeRuns ?? []).map((entry) => entry.intakeId),
          [run3.intakeId],
        );
      }).pipe(Effect.provide(makeTestLayer(world)));
    },
  );

  it.effect("keeps a route the server itself stopped as a retryable failure", () => {
    const world: TestWorld = { commands: [], shells: new Map(), defaultModel: model };
    return Effect.gen(function* () {
      yield* runMigrations();
      const boards = yield* VibeBoards;
      const insertEvent = makeThreadEventInserter(yield* SqlClient.SqlClient);

      for (const [eventType, turnState, sessionStatus, failureKind] of [
        // A question or approval card ends its own turn.
        ["thread.turn-interrupt-requested", "interrupted", "ready", "interrupted"],
        // Recovery stops a session whose turn the provider already dropped.
        ["thread.session-stop-requested", "incomplete", "stopped", "no_routing_result"],
      ] as const) {
        const run = yield* boards.autoIntake({ projectId: projectA, prompt: `Route ${eventType}` });
        yield* insertEvent(run.threadId, "thread.turn-start-requested", "2026-01-01T00:00:01.000Z");
        yield* insertEvent(run.threadId, eventType, "2026-01-01T00:00:02.000Z", "server");
        yield* boards.cancelStoppedAutoIntake(run.threadId);
        settleShell(world, run.threadId, turnState, sessionStatus);
        yield* boards.reconcileAutoIntakeRuns();

        const record = Option.getOrThrow(yield* boards.store.getAutoIntakeRun(run.intakeId!));
        assert.equal(record.status, "failed", eventType);
        assert.equal(record.failureKind, failureKind);
      }
      assert.equal((yield* boards.snapshot(projectA)).autoIntakeRuns?.length, 2);
    }).pipe(Effect.provide(makeTestLayer(world)));
  });

  it.effect("never lets a late stop for one route cancel the next route on the shared chat", () => {
    const world: TestWorld = { commands: [], shells: new Map(), defaultModel: model };
    return Effect.gen(function* () {
      yield* runMigrations();
      const boards = yield* VibeBoards;
      const insertEvent = makeThreadEventInserter(yield* SqlClient.SqlClient);

      const first = yield* boards.autoIntake({ projectId: projectA, prompt: "Stopped route" });
      const next = yield* boards.autoIntake({ projectId: projectA, prompt: "Next route" });
      const statusOf = (run: typeof first) =>
        boards.store
          .getAutoIntakeRun(run.intakeId!)
          .pipe(Effect.map((record) => Option.getOrThrow(record).status));

      yield* insertEvent(first.threadId, "thread.turn-start-requested", "2026-01-01T00:00:01.000Z");
      yield* insertEvent(
        first.threadId,
        "thread.turn-interrupt-requested",
        "2026-01-01T00:00:02.000Z",
      );
      settleShell(world, first.threadId, "interrupted", "ready");
      // A routine pass settles the stopped route and starts the next one first.
      yield* boards.reconcileAutoIntakeRuns();
      yield* insertEvent(next.threadId, "thread.turn-start-requested", "2026-01-01T00:00:03.000Z");
      assert.deepEqual([yield* statusOf(first), yield* statusOf(next)], ["cancelled", "running"]);

      // Only now is the first route's stop event handled.
      yield* boards.cancelStoppedAutoIntake(first.threadId);
      assert.equal(yield* statusOf(next), "running");

      yield* insertEvent(
        next.threadId,
        "thread.session-stop-requested",
        "2026-01-01T00:00:04.000Z",
      );
      yield* boards.cancelStoppedAutoIntake(next.threadId);
      assert.equal(yield* statusOf(next), "cancelled");
    }).pipe(Effect.provide(makeTestLayer(world)));
  });

  it.effect("wakes scheduler immediately on intake turn interruption and session stop events", () =>
    Effect.sync(() => {
      const intakeThreadId = ThreadId.make(`vibe-intake:${projectA}:abc123:clean`);
      assert.equal(
        shouldWakeVibeSchedulerForEvent({
          type: "thread.turn-interrupt-requested",
          payload: { threadId: intakeThreadId },
        } as OrchestrationEvent),
        true,
      );
      assert.equal(
        shouldWakeVibeSchedulerForEvent({
          type: "thread.session-stop-requested",
          payload: { threadId: intakeThreadId },
        } as OrchestrationEvent),
        true,
      );
    }),
  );
});

describe("VibeBoards Auto-route chat archiving", () => {
  const canonical = ThreadId.make(`${VIBE_INTAKE_THREAD_ID_PREFIX}${projectA}`);
  const epoch = (index: number) => ThreadId.make(`${canonical}:e${index}`);
  const newWorld = (overrides: Partial<TestWorld> = {}): TestWorld => ({
    commands: [],
    shells: new Map(),
    defaultModel: model,
    ...overrides,
  });
  const targetsOf = (
    world: TestWorld,
    type: "thread.archive" | "thread.unarchive" | "thread.create" | "thread.turn.start",
  ) =>
    world.commands.flatMap((command) =>
      command.type === type && "threadId" in command ? [command.threadId] : [],
    );
  const patchShell = (
    world: TestWorld,
    threadId: ThreadId,
    patch: Partial<OrchestrationThreadShell>,
  ) => world.shells.set(threadId, { ...world.shells.get(threadId)!, ...patch });
  const route = (outcome: "created_item" | "notified_thread" = "notified_thread") =>
    Effect.flatMap(VibeBoards, (boards) =>
      boards.recordAutoIntakeRouting({
        intakeThreadId: canonical,
        outcome,
        targetThreadId: ThreadId.make("vibe-item:existing:worker"),
      }),
    );
  /** A chat left over from an earlier version: idle, settled, and never archived. */
  const seedLeftover = (world: TestWorld, threadId: ThreadId, archivedAt: string | null = null) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const at = IsoDateTime.make("2026-01-01T00:00:00.000Z");
      world.shells.set(threadId, {
        ...makeShell({
          type: "thread.create",
          threadId,
          projectId: projectA,
          title: VIBE_INTAKE_THREAD_TITLE,
          modelSelection: model,
          runtimeMode: "full-access",
          interactionMode: "agent",
          branch: null,
          worktreePath: null,
          createdAt: at,
        } as Extract<OrchestrationCommand, { type: "thread.create" }>),
        settledOverride: "settled",
        settledAt: at,
        archivedAt: archivedAt === null ? null : IsoDateTime.make(archivedAt),
      });
      yield* sql`
        INSERT INTO projection_threads (
          thread_id, project_id, title, created_at, updated_at, settled_override, settled_at, archived_at
        ) VALUES (
          ${threadId}, ${projectA}, ${VIBE_INTAKE_THREAD_TITLE}, ${at}, ${at}, 'settled', ${at}, ${archivedAt}
        )
      `;
    });
  const run = <A, E>(
    world: TestWorld,
    test: Effect.Effect<A, E, VibeBoards | SqlClient.SqlClient>,
  ) => runMigrations().pipe(Effect.andThen(test), Effect.provide(makeTestLayer(world)));

  for (const [label, turnState, sessionStatus, status] of [
    ["succeeded", "completed", "ready", "succeeded"],
    ["cancelled", "interrupted", "stopped", "cancelled"],
    ["failed", "error", "error", "failed"],
  ] as const) {
    it.effect(`archives the chat once, as soon as a ${label} route's turn has ended`, () => {
      const world = newWorld();
      return run(
        world,
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const insertEvent = makeThreadEventInserter(yield* SqlClient.SqlClient);
          const started = yield* boards.autoIntake({ projectId: projectA, prompt: "Route me" });
          if (label === "succeeded") yield* route();
          if (label === "cancelled") {
            yield* insertEvent(
              canonical,
              "thread.turn-start-requested",
              "2026-01-01T00:00:01.000Z",
            );
            yield* insertEvent(
              canonical,
              "thread.turn-interrupt-requested",
              "2026-01-01T00:00:02.000Z",
            );
            yield* boards.cancelStoppedAutoIntake(canonical);
          }

          // The turn is still finishing, even where the route already has its result.
          yield* boards.reconcileAutoIntakeRuns();
          assert.deepEqual(targetsOf(world, "thread.archive"), []);

          settleShell(world, canonical, turnState, sessionStatus);
          yield* boards.reconcileAutoIntakeRuns();
          yield* boards.reconcileAutoIntakeRuns();
          const record = Option.getOrThrow(yield* boards.store.getAutoIntakeRun(started.intakeId!));
          assert.equal(record.status, status);
          assert.deepEqual(targetsOf(world, "thread.archive"), [canonical]);
        }),
      );
    });
  }

  it.effect(
    "archives a chat whose first turn never started, and keeps its failed card usable",
    () => {
      const world = newWorld({ failTurnStart: true });
      return run(
        world,
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          yield* boards
            .autoIntake({ projectId: projectA, prompt: "Never starts" })
            .pipe(Effect.exit);
          assert.isNull(world.shells.get(canonical)?.latestTurn);
          yield* boards.reconcileAutoIntakeRuns();
          assert.deepEqual(targetsOf(world, "thread.archive"), [canonical]);

          // Open chat reads `threadExists`; an archived chat still opens.
          const failed = (yield* boards.snapshot(projectA)).autoIntakeRuns![0]!;
          assert.equal(failed.threadId, canonical);
          assert.equal(failed.threadExists, true);

          // Edit & retry reopens the same chat.
          world.failTurnStart = false;
          const retried = yield* boards.retryAutoIntake({
            projectId: projectA,
            intakeId: failed.intakeId,
            prompt: "Edited request",
          });
          assert.equal(retried.status, "started");
          assert.equal(retried.threadId, canonical);
          assert.isNull(world.shells.get(canonical)?.archivedAt);

          // Fails again, is archived again, and a plain Retry works the same way.
          settleShell(world, canonical, "error", "error");
          yield* boards.reconcileAutoIntakeRuns();
          assert.isNotNull(world.shells.get(canonical)?.archivedAt);
          yield* boards.retryAutoIntake({ projectId: projectA, intakeId: failed.intakeId });
          assert.isNull(world.shells.get(canonical)?.archivedAt);

          // Dismiss clears the card without bringing the chat back.
          settleShell(world, canonical, "error", "error");
          yield* boards.reconcileAutoIntakeRuns();
          yield* boards.dismissAutoIntake({ projectId: projectA, intakeId: failed.intakeId });
          yield* boards.reconcileAutoIntakeRuns();
          assert.isUndefined((yield* boards.snapshot(projectA)).autoIntakeRuns);
          assert.isNotNull(world.shells.get(canonical)?.archivedAt);
          assert.equal(targetsOf(world, "thread.create").length, 1);
        }),
      );
    },
  );

  it.effect("reports a failed route's chat as gone once it is deleted", () => {
    const world = newWorld();
    return run(
      world,
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const sql = yield* SqlClient.SqlClient;
        yield* boards.autoIntake({ projectId: projectA, prompt: "Route me" });
        settleShell(world, canonical, "error", "error");
        yield* boards.reconcileAutoIntakeRuns();
        yield* sql`UPDATE projection_threads SET deleted_at = '2026-01-02T00:00:00.000Z' WHERE thread_id = ${canonical}`;
        assert.equal((yield* boards.snapshot(projectA)).autoIntakeRuns?.[0]?.threadExists, false);
      }),
    );
  });

  it.effect(
    "drains queued routes in order before archiving, then reopens the chat for the next",
    () => {
      const world = newWorld();
      return run(
        world,
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          yield* boards.autoIntake({ projectId: projectA, prompt: "Route A" });
          yield* TestClock.adjust(Duration.seconds(1));
          yield* boards.autoIntake({ projectId: projectA, prompt: "Route B" });
          yield* TestClock.adjust(Duration.seconds(1));
          yield* boards.autoIntake({ projectId: projectA, prompt: "Route C" });

          for (const next of ["Route B", "Route C"]) {
            yield* route();
            settleShell(world, canonical, "completed", "ready");
            yield* boards.reconcileAutoIntakeRuns();
            assert.deepEqual(targetsOf(world, "thread.archive"), [], `before ${next} has run`);
            const active = (yield* boards.snapshot(projectA)).activeAutoIntakeRuns ?? [];
            assert.equal(active.find((entry) => entry.status === "running")?.prompt, next);
          }
          yield* route();
          settleShell(world, canonical, "completed", "ready");
          yield* boards.reconcileAutoIntakeRuns();
          assert.deepEqual(targetsOf(world, "thread.archive"), [canonical]);

          const later = yield* boards.autoIntake({ projectId: projectA, prompt: "Route D" });
          assert.equal(later.threadId, canonical);
          assert.deepEqual(targetsOf(world, "thread.unarchive"), [canonical]);
          assert.deepEqual(targetsOf(world, "thread.create"), [canonical]);
          // The event log must not read this as the person restoring the chat.
          const unarchive = world.commands.find((command) => command.type === "thread.unarchive");
          assert.isTrue(unarchive?.commandId.startsWith("server:"));
          // A live turn on the reopened chat is never archived.
          yield* boards.reconcileAutoIntakeRuns();
          assert.equal(targetsOf(world, "thread.archive").length, 1);
        }),
      );
    },
  );

  it.effect("starts a fresh chat instead of reopening one that reached its turn cap", () => {
    const world = newWorld();
    const previous = process.env.T3CODE_VIBE_MAX_INTAKE_THREAD_TURNS;
    process.env.T3CODE_VIBE_MAX_INTAKE_THREAD_TURNS = "1";
    return run(
      world,
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        for (const expected of [canonical, epoch(1), epoch(2)]) {
          const started = yield* boards.autoIntake({ projectId: projectA, prompt: "Route" });
          assert.equal(started.threadId, expected);
          settleShell(world, expected, "completed", "ready");
          yield* boards.reconcileAutoIntakeRuns();
        }
        assert.deepEqual(targetsOf(world, "thread.unarchive"), []);
        assert.deepEqual(targetsOf(world, "thread.archive"), [canonical, epoch(1), epoch(2)]);
      }),
    ).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (previous === undefined) delete process.env.T3CODE_VIBE_MAX_INTAKE_THREAD_TURNS;
          else process.env.T3CODE_VIBE_MAX_INTAKE_THREAD_TURNS = previous;
        }),
      ),
    );
  });

  it.effect("prefers an active later chat over reopening an archived earlier one", () => {
    const world = newWorld();
    return run(
      world,
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        yield* seedLeftover(world, canonical, "2026-01-01T00:00:00.000Z");
        yield* seedLeftover(world, epoch(1));
        const started = yield* boards.autoIntake({ projectId: projectA, prompt: "Route" });
        assert.equal(started.threadId, epoch(1));
        assert.deepEqual(targetsOf(world, "thread.unarchive"), []);
        assert.deepEqual(targetsOf(world, "thread.create"), []);
      }),
    );
  });

  it.effect("archives chats an earlier version left behind, whatever their id", () => {
    const world = newWorld();
    return run(
      world,
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const leftovers = [canonical, ThreadId.make(`${canonical}:abc123:clean`), epoch(1)];
        for (const threadId of leftovers) yield* seedLeftover(world, threadId);
        yield* boards.reconcileAutoIntakeRuns();
        assert.sameMembers(targetsOf(world, "thread.archive"), leftovers);
      }),
    );
  });

  it.effect(
    "leaves a chat alone while anything in it is unfinished or waiting on the person",
    () => {
      const world = newWorld();
      return run(
        world,
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          yield* boards.autoIntake({ projectId: projectA, prompt: "Route" });
          yield* route();
          settleShell(world, canonical, "completed", "ready");
          const idle = world.shells.get(canonical)!;
          const now = IsoDateTime.make("2026-01-01T00:06:00.000Z");
          yield* TestClock.setTime(Date.parse(now));
          const holds: ReadonlyArray<readonly [string, Partial<OrchestrationThreadShell>]> = [
            ["approval", { hasPendingApprovals: true }],
            ["question", { hasPendingUserInput: true }],
            [
              "pending work",
              { pendingWork: { state: "pending" } as OrchestrationThreadShell["pendingWork"] },
            ],
            ["message no turn has picked up", { latestUserMessageAt: now }],
            [
              "background task",
              { backgroundTasks: { count: 1, startedAt: now, lastActivityAt: now } },
            ],
          ];
          for (const [label, patch] of holds) {
            world.shells.set(canonical, { ...idle, ...patch });
            yield* boards.reconcileAutoIntakeRuns();
            assert.deepEqual(targetsOf(world, "thread.archive"), [], label);
          }
          world.shells.set(canonical, idle);
          yield* boards.reconcileAutoIntakeRuns();
          assert.deepEqual(targetsOf(world, "thread.archive"), [canonical]);
        }),
      );
    },
  );

  it.effect("keeps a chat the person restored until its next route finishes", () => {
    const world = newWorld();
    return run(
      world,
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const sql = yield* SqlClient.SqlClient;
        const insertEvent = makeThreadEventInserter(sql);
        const at = "2026-01-01T00:00:00.000Z";
        yield* boards.autoIntake({ projectId: projectA, prompt: "First" });
        yield* insertEvent(
          canonical,
          "thread.turn-start-requested",
          at,
          "client",
          "vibe-intake-turn:1",
        );
        yield* route();
        settleShell(world, canonical, "completed", "ready");
        yield* boards.reconcileAutoIntakeRuns();
        assert.equal(targetsOf(world, "thread.archive").length, 1);

        // Restored, then used: the person's own message is not a new route.
        patchShell(world, canonical, { archivedAt: null });
        yield* sql`UPDATE projection_threads SET archived_at = NULL WHERE thread_id = ${canonical}`;
        yield* insertEvent(canonical, "thread.unarchived", at);
        yield* insertEvent(canonical, "thread.turn-start-requested", at);
        yield* boards.reconcileAutoIntakeRuns();
        assert.equal(targetsOf(world, "thread.archive").length, 1);

        const next = yield* boards.autoIntake({ projectId: projectA, prompt: "Second" });
        assert.equal(next.threadId, canonical);
        yield* insertEvent(
          canonical,
          "thread.turn-start-requested",
          at,
          "client",
          "vibe-intake-turn:2",
        );
        yield* route();
        settleShell(world, canonical, "completed", "ready");
        yield* boards.reconcileAutoIntakeRuns();
        assert.equal(targetsOf(world, "thread.archive").length, 2);

        // The server reopening a chat is not a person's restore.
        yield* insertEvent(canonical, "thread.unarchived", at, "server");
        patchShell(world, canonical, { archivedAt: null });
        yield* sql`UPDATE projection_threads SET archived_at = NULL WHERE thread_id = ${canonical}`;
        yield* boards.reconcileAutoIntakeRuns();
        assert.equal(targetsOf(world, "thread.archive").length, 3);
      }),
    );
  });

  it.effect("waits a minute before retrying an archive the engine refused", () => {
    const world = newWorld({ refuseArchive: true });
    return run(
      world,
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        yield* seedLeftover(world, canonical);
        yield* boards.reconcileAutoIntakeRuns();
        yield* boards.reconcileAutoIntakeRuns();
        assert.equal(targetsOf(world, "thread.archive").length, 1);
        world.refuseArchive = false;
        yield* TestClock.adjust(Duration.seconds(61));
        yield* boards.reconcileAutoIntakeRuns();
        assert.equal(targetsOf(world, "thread.archive").length, 2);
        assert.isNotNull(world.shells.get(canonical)?.archivedAt);
      }),
    );
  });
});
