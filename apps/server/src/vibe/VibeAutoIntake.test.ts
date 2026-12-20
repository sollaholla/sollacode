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
  isVibeIntakeThreadId,
  type ModelSelection,
  type OrchestrationCommand,
  type OrchestrationEvent,
  type OrchestrationProjectShell,
  type OrchestrationThreadShell,
  type UploadChatImageAttachment,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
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

describe("VibeBoards failed Auto intake durability and recovery", () => {
  it.effect(
    "steers only the selected live Auto-route turn and never restarts finished routing",
    () => {
      const world: TestWorld = { commands: [], shells: new Map(), defaultModel: model, steers: [] };
      return Effect.gen(function* () {
        yield* runMigrations();
        const boards = yield* VibeBoards;
        const first = yield* boards.autoIntake({ projectId: projectA, prompt: "First request" });
        const second = yield* boards.autoIntake({ projectId: projectA, prompt: "Second request" });
        assert.notEqual(first.threadId, second.threadId);
        const threadId = second.threadId;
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
          { projectId: projectA, title: "Routed", description: "Second request" },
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
        assert.isTrue(isVibeIntakeThreadId(res2.threadId));

        // Simulate provider turn error on res1 and silent completion without routing on res2.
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
        const s2 = world.shells.get(res2.threadId)!;
        world.shells.set(res2.threadId, {
          ...s2,
          latestTurn: {
            ...s2.latestTurn!,
            state: "completed",
            completedAt: IsoDateTime.make("2026-01-01T00:01:00.000Z"),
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

        // Leave routing via successful createItem (routed): routing drops 2 -> 1, queued increases 2 -> 3.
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

        // Leave routing via cancellation (interrupted turn) -> drops 1 -> 0 (omitted).
        const shell2 = world.shells.get(run2.threadId)!;
        world.shells.set(run2.threadId, {
          ...shell2,
          latestTurn: {
            ...shell2.latestTurn!,
            state: "interrupted",
            completedAt: IsoDateTime.make("2026-01-01T00:01:00.000Z"),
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
