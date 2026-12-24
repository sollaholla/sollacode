// @effect-diagnostics nodeBuiltinImport:off - Restart persistence test uses a temporary SQLite file.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  IsoDateTime,
  ProjectId,
  ProviderInstanceId,
  TurnId,
  type ModelSelection,
  type OrchestrationCommand,
  type OrchestrationProjectShell,
  type OrchestrationThreadShell,
  type VibeBoardUpdateInput,
  type VibeItemCreateInput,
  type VibeItemId,
  type VibeItemSchedule,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { VibeStoreLive } from "../persistence/Layers/VibeStore.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as NodeSqliteClient from "../persistence/NodeSqliteClient.ts";
import { VibeStore } from "../persistence/Services/VibeStore.ts";
import { GitVcsDriver } from "../vcs/GitVcsDriver.ts";
import { VibeBoards, VibeBoardsLive } from "./VibeBoards.ts";
import { VibeScheduler, VibeSchedulerLive } from "./VibeScheduler.ts";

const projectId = ProjectId.make("project-vibe-schedules");
const model: ModelSelection = {
  instanceId: ProviderInstanceId.make("mock-provider"),
  model: "mock-model",
};

interface TestWorld {
  readonly commands: Array<OrchestrationCommand>;
  readonly shells: Map<string, OrchestrationThreadShell>;
  readonly workspaceRoot: string;
}

const makeWorld = (workspaceRoot = "/tmp/vibe-schedules-test"): TestWorld => ({
  commands: [],
  shells: new Map(),
  workspaceRoot,
});

const makeLayer = (world: TestWorld, databasePath?: string) => {
  const projections = Layer.mock(ProjectionSnapshotQuery)({
    getProjectShellById: (id) =>
      Effect.succeed(
        id === projectId
          ? Option.some({
              id: projectId,
              title: "Acme",
              workspaceRoot: world.workspaceRoot,
              defaultModelSelection: model,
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
        snapshotSequence: 0,
        projects: [],
        threads: [...world.shells.values()],
        updatedAt: "2026-01-01T00:00:00.000Z",
      }),
    getThreadDetailById: () => Effect.succeed(Option.none()),
  });

  const engine = Layer.mock(OrchestrationEngineService)({
    dispatch: (command) =>
      Effect.sync(() => {
        world.commands.push(command);
        if (command.type === "thread.create") {
          world.shells.set(command.threadId, {
            id: command.threadId,
            projectId: command.projectId,
            title: command.title,
            isSideChat: command.isSideChat === true,
            sideChatParentThreadId:
              command.isSideChat === true ? (command.sideChatParentThreadId ?? null) : null,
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
          } as OrchestrationThreadShell);
        } else if (command.type === "thread.turn.start") {
          const existing = world.shells.get(command.threadId);
          if (existing) {
            world.shells.set(command.threadId, {
              ...existing,
              latestTurn: {
                turnId: TurnId.make(`turn:${command.message.messageId}`),
                state: "running",
                requestedAt: command.createdAt,
                startedAt: command.createdAt,
                completedAt: null,
                assistantMessageId: null,
              },
              session: {
                threadId: command.threadId,
                status: "running",
                providerName: "mock",
                runtimeMode: "full-access",
                activeTurnId: TurnId.make(`turn:${command.message.messageId}`),
                lastError: null,
                updatedAt: command.createdAt,
              },
            } as OrchestrationThreadShell);
          }
        }
        return { sequence: world.commands.length };
      }),
    streamDomainEvents: Stream.empty,
  });

  const git = Layer.mock(GitVcsDriver)({
    execute: () => Effect.succeed({ exitCode: 128, stdout: "", stderr: "not a git repo" } as never),
  });

  const sqlite = databasePath
    ? NodeSqliteClient.layer({ filename: databasePath })
    : NodeSqliteClient.layerMemory();
  const migrated = Layer.effectDiscard(runMigrations()).pipe(Layer.provideMerge(sqlite));
  const store = VibeStoreLive.pipe(Layer.provideMerge(migrated));
  const boards = VibeBoardsLive.pipe(
    Layer.provideMerge(store),
    Layer.provideMerge(projections),
    Layer.provideMerge(engine),
    Layer.provideMerge(git),
  );
  const scheduler = VibeSchedulerLive.pipe(
    Layer.provideMerge(boards),
    Layer.provideMerge(store),
    Layer.provideMerge(projections),
    Layer.provideMerge(engine),
  );

  return Layer.mergeAll(migrated, store, boards, scheduler);
};

const T0 = Date.UTC(2026, 11, 15, 10, 0, 0); // 2026-12-15T10:00:00.000Z

const setClockTo = (utcMs: number) => TestClock.setTime(utcMs);

const markItemDone = (itemId: VibeItemId) =>
  Effect.gen(function* () {
    const store = yield* VibeStore;
    const now = DateTime.formatIso(yield* DateTime.now);
    const current = Option.getOrThrow(yield* store.getItem(itemId));
    yield* store.saveItem({
      ...current,
      status: "done",
      completedAt: IsoDateTime.make(now),
      updatedAt: IsoDateTime.make(now),
    });
  });

describe("Vibe scheduled and recurring tickets", () => {
  it.effect(
    "holds future one-time items out of auto-dequeue while unscheduled items proceed, then starts when due",
    () =>
      Effect.gen(function* () {
        yield* setClockTo(T0);
        const boards = yield* VibeBoards;
        const scheduler = yield* VibeScheduler;

        const scheduled = yield* boards.createItem({
          projectId,
          title: "Future one-time audit",
          description: "Run at 11:00 UTC",
          schedule: {
            kind: "once",
            runAt: IsoDateTime.make("2026-12-15T11:00:00.000Z"),
            timezone: "UTC",
          },
        });
        assert.strictEqual(scheduled.status, "queued");
        assert.strictEqual(scheduled.nextRunAt, "2026-12-15T11:00:00.000Z");

        const immediate = yield* boards.createItem({
          projectId,
          title: "Immediate task",
          description: "Should not be blocked by scheduled item ahead of it",
        });

        // Overview counts the future-held item under `scheduled`.
        const ov = yield* boards.overview;
        assert.strictEqual(ov.boards[0]?.counts.scheduled, 1);

        // At 10:00, drain starts the unscheduled item and keeps the scheduled one queued.
        yield* scheduler.drain;
        const snap10 = yield* boards.snapshot(projectId);
        const scheduledAt10 = snap10.items.find((i) => i.itemId === scheduled.itemId)!;
        const immediateAt10 = snap10.items.find((i) => i.itemId === immediate.itemId)!;
        assert.strictEqual(scheduledAt10.status, "queued");
        assert.strictEqual(immediateAt10.status, "working");

        // Free the single folder slot by completing the immediate task, still before 11:00.
        yield* markItemDone(immediate.itemId);
        yield* TestClock.adjust(Duration.minutes(30)); // 10:30
        yield* scheduler.drain;
        assert.strictEqual((yield* boards.itemDetail(scheduled.itemId)).item.status, "queued");

        // Advance to 11:00 -> now eligible and auto-dequeued; one-time nextRunAt is consumed.
        yield* TestClock.adjust(Duration.minutes(30)); // 11:00
        yield* scheduler.drain;
        const started = (yield* boards.itemDetail(scheduled.itemId)).item;
        assert.strictEqual(started.status, "working");
        assert.strictEqual(started.nextRunAt, null);
        assert.strictEqual(started.lastTriggeredAt, "2026-12-15T11:00:00.000Z");
        assert.strictEqual(started.scheduleRunCount, 1);
      }).pipe(Effect.provide(makeLayer(makeWorld()))),
  );

  it.effect("supports early manual start, schedule pause/resume, and clearing a schedule", () =>
    Effect.gen(function* () {
      yield* setClockTo(T0);
      const boards = yield* VibeBoards;
      const scheduler = yield* VibeScheduler;

      const early = yield* boards.createItem({
        projectId,
        title: "Manual early start",
        description: "Scheduled 2h out",
        schedule: {
          kind: "once",
          runAt: IsoDateTime.make("2026-12-15T12:00:00.000Z"),
          timezone: "UTC",
        },
      });

      // Start now succeeds ahead of schedule and consumes nextRunAt.
      const started = yield* boards.startItem(early.itemId);
      assert.strictEqual(started.status, "working");
      assert.strictEqual(started.nextRunAt, null);
      assert.strictEqual(started.scheduleRunCount, 1);
      yield* markItemDone(early.itemId);

      // Paused recurring item stays held in queue until schedule is cleared.
      const pausedItem = yield* boards.createItem({
        projectId,
        title: "Paused recurring check",
        description: "Paused daily task",
        schedule: {
          kind: "daily",
          hour: 10,
          minute: 5,
          timezone: "UTC",
          enabled: false,
        },
      });
      assert.strictEqual(pausedItem.nextRunAt, null);
      yield* TestClock.adjust(Duration.minutes(15)); // 10:15
      yield* scheduler.drain;
      assert.strictEqual((yield* boards.itemDetail(pausedItem.itemId)).item.status, "queued");

      // Clearing the schedule makes it immediately auto-dequeueable.
      const cleared = yield* boards.updateItem({ itemId: pausedItem.itemId, schedule: null });
      assert.strictEqual(cleared.schedule ?? null, null);
      assert.strictEqual(cleared.nextRunAt ?? null, null);
      yield* scheduler.drain;
      assert.strictEqual((yield* boards.itemDetail(pausedItem.itemId)).item.status, "working");
    }).pipe(Effect.provide(makeLayer(makeWorld()))),
  );

  it.effect(
    "re-arms recurring tickets in place without duplicating items and protects active recurring items from clearDone",
    () =>
      Effect.gen(function* () {
        yield* setClockTo(T0);
        const boards = yield* VibeBoards;
        const scheduler = yield* VibeScheduler;
        const store = yield* VibeStore;

        const recurring = yield* boards.createItem({
          projectId,
          title: "Hourly lint audit",
          description: "Run lint check every hour",
          schedule: {
            kind: "interval",
            everyMinutes: 60,
            startAt: IsoDateTime.make("2026-12-15T11:00:00.000Z"),
            timezone: "UTC",
          },
        });

        // 11:00 -> Run #1 starts (drain 1 sets up worker chat, drain 2 dispatches prompt).
        yield* TestClock.adjust(Duration.hours(1));
        yield* scheduler.drain;
        yield* scheduler.drain;
        const run1 = Option.getOrThrow(yield* store.getItem(recurring.itemId));
        assert.strictEqual(run1.status, "working");
        assert.strictEqual(run1.scheduleRunCount, 1);
        assert.strictEqual(run1.nextRunAt, "2026-12-15T12:00:00.000Z");
        const run1ThreadId = run1.workerThreadId;
        const run1PromptSeq = run1.promptSeq;
        assert.isNotNull(run1ThreadId);
        assert.isAbove(run1PromptSeq, 0);

        // Finish Run #1 at 11:20 -> stays in `done`, protected from bulk `clearDone`.
        yield* TestClock.adjust(Duration.minutes(20)); // 11:20
        yield* markItemDone(recurring.itemId);
        const clearRes = yield* boards.clearDone({ projectId });
        assert.strictEqual(clearRes.deletedCount, 0);

        // Still before 12:00 -> remains done.
        yield* scheduler.drain;
        assert.strictEqual((yield* boards.itemDetail(recurring.itemId)).item.status, "done");

        // 12:00 -> re-arms the SAME item in place and immediately starts Run #2!
        yield* TestClock.adjust(Duration.minutes(40)); // 12:00
        yield* scheduler.drain;
        yield* scheduler.drain;
        const snap12 = yield* boards.snapshot(projectId);
        assert.strictEqual(snap12.items.length, 1);
        const run2 = Option.getOrThrow(yield* store.getItem(recurring.itemId));
        assert.strictEqual(run2.status, "working");
        assert.strictEqual(run2.scheduleRunCount, 2);
        assert.strictEqual(run2.nextRunAt, "2026-12-15T13:00:00.000Z");
        assert.notStrictEqual(run2.workerThreadId, run1ThreadId);
        assert.isAbove(run2.promptSeq, run1PromptSeq);
      }).pipe(Effect.provide(makeLayer(makeWorld()))),
  );

  it.effect(
    "coalesces overlapping triggers while working, in review, waiting in Needs you, or already queued",
    () => {
      const world = makeWorld();
      return Effect.gen(function* () {
        yield* setClockTo(T0);
        const boards = yield* VibeBoards;
        const scheduler = yield* VibeScheduler;
        const store = yield* VibeStore;

        const recurring = yield* boards.createItem({
          projectId,
          title: "Anti-flood recurring ticket",
          description: "Runs every 60 minutes",
          schedule: {
            kind: "interval",
            everyMinutes: 60,
            startAt: IsoDateTime.make("2026-12-15T11:00:00.000Z"),
            timezone: "UTC",
          },
        });

        // Case 1: Overlap while already `queued` (autoDequeue disabled).
        yield* boards.updateBoard({ projectId, autoDequeue: false });
        yield* TestClock.adjust(Duration.hours(1)); // 11:00 (due #1)
        yield* scheduler.drain;
        assert.strictEqual((yield* boards.snapshot(projectId)).items.length, 1);
        assert.strictEqual((yield* boards.itemDetail(recurring.itemId)).item.status, "queued");

        // Two more hourly ticks pass while still queued -> coalesced in place, still 1 item!
        yield* TestClock.adjust(Duration.hours(2)); // 13:00 (missed 12:00 & 13:00)
        yield* scheduler.drain;
        const queuedDetail = yield* boards.itemDetail(recurring.itemId);
        assert.strictEqual((yield* boards.snapshot(projectId)).items.length, 1);
        assert.strictEqual(queuedDetail.item.status, "queued");
        assert.isTrue(queuedDetail.notes.some((n) => n.text.toLowerCase().includes("coalesced")));

        // Re-enable autoDequeue -> starts ONCE at 13:00 and advances nextRunAt to 14:00.
        yield* boards.updateBoard({ projectId, autoDequeue: true });
        yield* scheduler.drain;
        const working = Option.getOrThrow(yield* store.getItem(recurring.itemId));
        assert.strictEqual(working.status, "working");
        assert.strictEqual(working.scheduleRunCount, 1);
        assert.strictEqual(working.nextRunAt, "2026-12-15T14:00:00.000Z");

        // Case 2: Overlap while still `working` at 14:05 -> advances nextRunAt to 15:00, no duplicate!
        yield* TestClock.adjust(Duration.minutes(65)); // 14:05
        yield* scheduler.drain;
        const stillWorking = Option.getOrThrow(yield* store.getItem(recurring.itemId));
        assert.strictEqual((yield* boards.snapshot(projectId)).items.length, 1);
        assert.strictEqual(stillWorking.status, "working");
        assert.strictEqual(stillWorking.scheduleRunCount, 1);
        assert.strictEqual(stillWorking.nextRunAt, "2026-12-15T15:00:00.000Z");

        // Case 3: Overlap while in `needs-you` (idle stopped worker) at 15:10 -> advances nextRunAt to 16:00, no duplicate!
        if (stillWorking.workerThreadId) {
          const shell = world.shells.get(stillWorking.workerThreadId);
          if (shell) {
            world.shells.set(stillWorking.workerThreadId, {
              ...shell,
              session: null,
              latestTurn: null,
            });
          }
        }
        yield* store.saveItem({
          ...stillWorking,
          status: "needs-you",
          attention: {
            kind: "stopped",
            message: "Paused for inspection",
            at: IsoDateTime.make("2026-12-15T14:10:00.000Z"),
          },
          updatedAt: IsoDateTime.make("2026-12-15T14:10:00.000Z"),
        });
        yield* TestClock.adjust(Duration.minutes(65)); // 15:10
        yield* scheduler.drain;
        const needsYouItem = Option.getOrThrow(yield* store.getItem(recurring.itemId));
        assert.strictEqual((yield* boards.snapshot(projectId)).items.length, 1);
        assert.strictEqual(needsYouItem.status, "needs-you");
        assert.strictEqual(needsYouItem.nextRunAt, "2026-12-15T16:00:00.000Z");
        const notesAfterNeedsYou = (yield* boards.itemDetail(recurring.itemId)).notes;
        assert.isTrue(
          notesAfterNeedsYou.some((n) => n.text.includes("Skipped overlapping scheduled run")),
        );

        // Case 4: Overlap while in `reviewing` at 16:10 -> advances nextRunAt to 17:00, no duplicate!
        yield* store.saveItem({
          ...needsYouItem,
          status: "reviewing",
          attention: null,
          updatedAt: IsoDateTime.make("2026-12-15T15:20:00.000Z"),
        });
        yield* TestClock.adjust(Duration.hours(1)); // 16:10
        yield* boards.reconcileSchedules();
        const reviewingItem = Option.getOrThrow(yield* store.getItem(recurring.itemId));
        assert.strictEqual((yield* boards.snapshot(projectId)).items.length, 1);
        assert.strictEqual(reviewingItem.status, "reviewing");
        assert.strictEqual(reviewingItem.nextRunAt, "2026-12-15T17:00:00.000Z");
      }).pipe(Effect.provide(makeLayer(world)));
    },
  );

  it.effect(
    "respects board pause and coalesces downtime/pause catch-up to at most one run across restarts",
    () =>
      Effect.gen(function* () {
        const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-sched-restart-"));
        const dbPath = NodePath.join(tmpDir, "state.sqlite");
        const schedule: VibeItemSchedule = {
          kind: "cron",
          expression: "0 * * * *", // top of every hour
          timezone: "UTC",
        };
        let itemId!: VibeItemId;

        try {
          // Server lifecycle 1: create recurring ticket, complete Run #1 at 11:05, then pause board.
          yield* Effect.gen(function* () {
            yield* setClockTo(T0); // 10:00
            const boards = yield* VibeBoards;
            const scheduler = yield* VibeScheduler;

            const created = yield* boards.createItem({
              projectId,
              title: "Hourly DB health check",
              description: "Check projections",
              schedule,
            });
            itemId = created.itemId;
            assert.strictEqual(created.nextRunAt, "2026-12-15T11:00:00.000Z");

            yield* TestClock.adjust(Duration.hours(1)); // 11:00
            yield* scheduler.drain;
            assert.strictEqual((yield* boards.itemDetail(itemId)).item.scheduleRunCount, 1);

            yield* TestClock.adjust(Duration.minutes(5)); // 11:05
            yield* markItemDone(itemId);

            // Pause board before downtime (11:05 -> 16:20 = 5 missed hourly runs: 12..16).
            yield* boards.updateBoard({ projectId, status: "paused" });
            yield* TestClock.adjust(Duration.hours(5)); // 16:05
            yield* scheduler.drain;
            assert.strictEqual((yield* boards.itemDetail(itemId)).item.status, "done");
          }).pipe(Effect.provide(makeLayer(makeWorld(), dbPath)));

          // Server lifecycle 2 (fresh instance after restart at 16:20):
          // Schedule & nextRunAt persisted intact; resuming triggers at most ONE catch-up run!
          yield* Effect.gen(function* () {
            yield* setClockTo(Date.UTC(2026, 11, 15, 16, 20, 0));
            const boards = yield* VibeBoards;
            const scheduler = yield* VibeScheduler;

            const restored = (yield* boards.itemDetail(itemId)).item;
            assert.strictEqual(restored.status, "done");
            assert.deepStrictEqual(restored.schedule, schedule);
            assert.strictEqual(restored.nextRunAt, "2026-12-15T12:00:00.000Z");
            assert.strictEqual(restored.scheduleRunCount, 1);

            // Still paused after restart -> does NOT trigger yet.
            yield* scheduler.drain;
            assert.strictEqual((yield* boards.itemDetail(itemId)).item.status, "done");

            // Resume board -> coalesces 12:00..16:00 into ONE single run and advances nextRunAt to 17:00!
            yield* boards.updateBoard({ projectId, status: "running" });
            yield* scheduler.drain;
            const afterResume = (yield* boards.itemDetail(itemId)).item;
            assert.strictEqual((yield* boards.snapshot(projectId)).items.length, 1);
            assert.strictEqual(afterResume.status, "working");
            assert.strictEqual(afterResume.scheduleRunCount, 2);
            assert.strictEqual(afterResume.nextRunAt, "2026-12-15T17:00:00.000Z");

            // Complete the catch-up run at 16:25 and drain repeatedly -> NO backlog burst!
            yield* TestClock.adjust(Duration.minutes(5)); // 16:25
            yield* markItemDone(itemId);
            yield* scheduler.drain;
            yield* scheduler.drain;
            const settled = (yield* boards.itemDetail(itemId)).item;
            assert.strictEqual(settled.status, "done");
            assert.strictEqual(settled.scheduleRunCount, 2);
            assert.strictEqual(settled.nextRunAt, "2026-12-15T17:00:00.000Z");
          }).pipe(Effect.provide(makeLayer(makeWorld(), dbPath)));
        } finally {
          NodeFS.rmSync(tmpDir, { recursive: true, force: true });
        }
      }),
  );

  describe("priority schedules", () => {
    const at = (iso: string) => IsoDateTime.make(`2026-12-15T${iso}:00.000Z`);
    const hourly = (startAt: string): VibeItemSchedule => ({
      kind: "interval",
      everyMinutes: 60,
      startAt: at(startAt),
      timezone: "UTC",
      priority: true,
    });
    const create = (title: string, more: Partial<VibeItemCreateInput> = {}) =>
      VibeBoards.pipe(
        Effect.flatMap((boards) =>
          boards.createItem({ projectId, title, description: "", ...more }),
        ),
      );
    const stored = (itemId: VibeItemId) =>
      VibeStore.pipe(
        Effect.flatMap((store) => store.getItem(itemId)),
        Effect.map(Option.getOrThrow),
      );
    const queuedIds = VibeBoards.pipe(
      Effect.flatMap((boards) => boards.snapshot(projectId)),
      Effect.map(({ items }) =>
        items.filter((item) => item.status === "queued").map((item) => item.itemId),
      ),
    );
    const systemNotes = (itemId: VibeItemId) =>
      VibeBoards.pipe(
        Effect.flatMap((boards) => boards.itemDetail(itemId)),
        Effect.map(({ notes }) => notes.map((note) => note.text).join("\n")),
      );

    it.effect("cuts ahead of older, higher-priority work only once it is due", () =>
      Effect.gen(function* () {
        yield* setClockTo(T0);
        const scheduler = yield* VibeScheduler;
        const store = yield* VibeStore;
        const running = yield* create("Running item");
        yield* scheduler.drain;
        const high = yield* create("Older high item", { priority: "high" });
        const audit = yield* create("Low audit", { priority: "low", schedule: hourly("11:00") });
        const second = yield* create("Second audit", {
          priority: "low",
          schedule: hourly("11:00"),
        });

        yield* scheduler.drain;
        assert.deepStrictEqual(yield* queuedIds, [high.itemId, audit.itemId, second.itemId]);
        assert.strictEqual(yield* store.nextQueuedItemId(projectId, at("10:30")), high.itemId);

        // Due: ahead of ordinary work, in schedule order, and it stays put on later passes.
        yield* TestClock.adjust(Duration.hours(1));
        yield* scheduler.drain;
        yield* scheduler.drain;
        assert.deepStrictEqual(yield* queuedIds, [audit.itemId, second.itemId, high.itemId]);
        assert.strictEqual(yield* store.nextQueuedItemId(projectId, at("11:00")), audit.itemId);
        const notes = yield* systemNotes(audit.itemId);
        assert.lengthOf(notes.match(/moved to the front of the queue/gu) ?? [], 1);

        // Tickets in a plain folder share its files, so the running one is never paused.
        assert.strictEqual((yield* stored(running.itemId)).status, "working");

        yield* markItemDone(running.itemId);
        yield* scheduler.drain;
        assert.strictEqual((yield* stored(audit.itemId)).status, "working");
        assert.strictEqual((yield* stored(high.itemId)).status, "queued");
        assert.include(yield* systemNotes(audit.itemId), "started ahead of the queue");
      }).pipe(Effect.provide(makeLayer(makeWorld()))),
    );

    it.effect("keeps the flag when it re-arms, as the same ticket at the front", () =>
      Effect.gen(function* () {
        yield* setClockTo(T0);
        const boards = yield* VibeBoards;
        const scheduler = yield* VibeScheduler;
        const audit = yield* create("Hourly audit", { schedule: hourly("11:00") });
        yield* TestClock.adjust(Duration.hours(1));
        yield* scheduler.drain;
        yield* markItemDone(audit.itemId);
        const running = yield* create("Running item");
        yield* scheduler.drain;
        const high = yield* create("High item", { priority: "high" });

        yield* TestClock.adjust(Duration.hours(1));
        yield* scheduler.drain;
        assert.deepStrictEqual(yield* queuedIds, [audit.itemId, high.itemId]);
        assert.include(yield* systemNotes(audit.itemId), "re-queued at the front");
        yield* markItemDone(running.itemId);
        yield* scheduler.drain;
        const second = yield* stored(audit.itemId);
        assert.strictEqual(second.status, "working");
        assert.strictEqual(second.schedule?.priority, true);
        assert.strictEqual(second.scheduleRunCount, 2);
        assert.lengthOf((yield* boards.snapshot(projectId)).items, 3);
      }).pipe(Effect.provide(makeLayer(makeWorld()))),
    );

    it.effect("turning it on or off never moves the next run or repeats a finished one", () =>
      Effect.gen(function* () {
        yield* setClockTo(T0);
        const boards = yield* VibeBoards;
        const scheduler = yield* VibeScheduler;
        const { priority: _on, ...plain } = hourly("11:00");
        const audit = yield* create("Hourly audit", {
          schedule: { kind: "interval", everyMinutes: 60, timezone: "UTC" },
        });
        yield* TestClock.adjust(Duration.minutes(20));
        const on = yield* boards.updateItem({
          itemId: audit.itemId,
          schedule: { kind: "interval", everyMinutes: 60, timezone: "UTC", priority: true },
        });
        assert.strictEqual(on.nextRunAt, audit.nextRunAt);
        assert.strictEqual(on.schedule?.priority, true);
        const off = yield* boards.updateItem({ itemId: audit.itemId, schedule: plain });
        assert.isUndefined(off.schedule?.priority);

        const once = { kind: "once" as const, runAt: at("10:30"), timezone: "UTC" };
        const single = yield* create("One-time audit", { schedule: once });
        yield* TestClock.adjust(Duration.minutes(10));
        yield* scheduler.drain;
        assert.strictEqual((yield* stored(single.itemId)).status, "working");
        yield* markItemDone(single.itemId);
        const toggled = yield* boards.updateItem({
          itemId: single.itemId,
          schedule: { ...once, priority: true },
        });
        assert.isNull(toggled.nextRunAt ?? null);
        yield* scheduler.drain;
        assert.strictEqual((yield* stored(single.itemId)).status, "done");
      }).pipe(Effect.provide(makeLayer(makeWorld()))),
    );
  });

  describe("a time that ends Manual dequeue", () => {
    const at = (iso: string) => IsoDateTime.make(`2026-12-15T${iso}:00.000Z`);
    const boardMode = VibeBoards.pipe(
      Effect.flatMap((boards) => boards.snapshot(projectId)),
      Effect.map(({ board }) => ({
        autoDequeue: board.autoDequeue,
        resumesAt: board.autoDequeueResumesAt,
      })),
    );
    const update = (input: Omit<VibeBoardUpdateInput, "projectId">) =>
      VibeBoards.pipe(Effect.flatMap((boards) => boards.updateBoard({ projectId, ...input })));
    const createItem = (title: string) =>
      VibeBoards.pipe(
        Effect.flatMap((boards) => boards.createItem({ projectId, title, description: "" })),
      );
    const statusOf = (itemId: VibeItemId) =>
      VibeStore.pipe(
        Effect.flatMap((store) => store.getItem(itemId)),
        Effect.map((item) => Option.getOrThrow(item).status),
      );
    const manual = { autoDequeue: false, resumesAt: null };
    const auto = { autoDequeue: true, resumesAt: null };

    it.effect("turns Auto-dequeue back on once, and the same pass starts the queue", () =>
      Effect.gen(function* () {
        yield* setClockTo(T0);
        const scheduler = yield* VibeScheduler;
        assert.deepStrictEqual(yield* boardMode, auto);
        yield* update({ autoDequeue: false, autoDequeueResumesAt: at("11:00") });
        const queued = yield* createItem("Add shared schema");

        // Saving another setting keeps the time.
        yield* update({ targetGrade: "B" });
        assert.deepStrictEqual(yield* boardMode, { autoDequeue: false, resumesAt: at("11:00") });
        yield* TestClock.adjust(Duration.minutes(59));
        yield* scheduler.drain;
        assert.strictEqual(yield* statusOf(queued.itemId), "queued");

        yield* TestClock.adjust(Duration.minutes(1));
        yield* scheduler.drain;
        assert.deepStrictEqual(yield* boardMode, auto);
        assert.strictEqual(yield* statusOf(queued.itemId), "working");

        // It was for that hold only: the next one lasts until someone ends it.
        yield* update({ autoDequeue: false });
        yield* TestClock.adjust(Duration.hours(24));
        yield* scheduler.drain;
        assert.deepStrictEqual(yield* boardMode, manual);
      }).pipe(Effect.provide(makeLayer(makeWorld()))),
    );

    it.effect("can be changed or cleared, and switching to Auto by hand leaves no timer", () =>
      Effect.gen(function* () {
        yield* setClockTo(T0);
        const scheduler = yield* VibeScheduler;
        yield* update({ autoDequeue: false, autoDequeueResumesAt: at("11:00") });
        // Any offset is accepted and stored as the same moment in UTC.
        yield* update({ autoDequeueResumesAt: IsoDateTime.make("2026-12-15T07:00:00-05:00") });
        yield* TestClock.adjust(Duration.minutes(90)); // 11:30
        yield* scheduler.drain;
        assert.deepStrictEqual(yield* boardMode, { autoDequeue: false, resumesAt: at("12:00") });

        yield* update({ autoDequeueResumesAt: null });
        assert.deepStrictEqual(yield* boardMode, manual);
        yield* TestClock.adjust(Duration.hours(1)); // 12:30
        yield* scheduler.drain;
        assert.deepStrictEqual(yield* boardMode, manual);

        yield* update({ autoDequeueResumesAt: at("14:00") });
        yield* update({ autoDequeue: true });
        assert.deepStrictEqual(yield* boardMode, auto);
        yield* update({ autoDequeue: false });
        assert.deepStrictEqual(yield* boardMode, manual);
        yield* TestClock.adjust(Duration.hours(2)); // 14:30
        yield* scheduler.drain;
        assert.deepStrictEqual(yield* boardMode, manual);
      }).pipe(Effect.provide(makeLayer(makeWorld()))),
    );

    it.effect("leaves a paused board paused", () =>
      Effect.gen(function* () {
        yield* setClockTo(T0);
        const scheduler = yield* VibeScheduler;
        const boards = yield* VibeBoards;
        yield* update({
          status: "paused",
          autoDequeue: false,
          autoDequeueResumesAt: at("11:00"),
        });
        const queued = yield* createItem("Add shared schema");
        yield* TestClock.adjust(Duration.hours(1));
        yield* scheduler.drain;
        assert.deepStrictEqual(yield* boardMode, auto);
        assert.strictEqual((yield* boards.snapshot(projectId)).board.status, "paused");
        assert.strictEqual(yield* statusOf(queued.itemId), "queued");
      }).pipe(Effect.provide(makeLayer(makeWorld()))),
    );

    it.effect("takes effect at the next start when the time passed while Solla was closed", () =>
      Effect.gen(function* () {
        const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-dequeue-restart-"));
        const dbPath = NodePath.join(tmpDir, "state.sqlite");
        try {
          const itemId = yield* Effect.gen(function* () {
            yield* setClockTo(T0);
            yield* update({ autoDequeue: false, autoDequeueResumesAt: at("11:00") });
            return (yield* createItem("Add shared schema")).itemId;
          }).pipe(Effect.provide(makeLayer(makeWorld(), dbPath)));

          yield* Effect.gen(function* () {
            yield* setClockTo(Date.UTC(2026, 11, 16, 8, 0, 0));
            const scheduler = yield* VibeScheduler;
            assert.deepStrictEqual(yield* boardMode, {
              autoDequeue: false,
              resumesAt: at("11:00"),
            });
            yield* scheduler.drain;
            assert.deepStrictEqual(yield* boardMode, auto);
            assert.strictEqual(yield* statusOf(itemId), "working");
          }).pipe(Effect.provide(makeLayer(makeWorld(), dbPath)));
        } finally {
          NodeFS.rmSync(tmpDir, { recursive: true, force: true });
        }
      }),
    );

    it.effect("refuses a time that has passed, is unreadable, or is set on Auto", () =>
      Effect.gen(function* () {
        yield* setClockTo(T0);
        const refusal = (input: Omit<VibeBoardUpdateInput, "projectId">) =>
          Effect.flip(update(input)).pipe(Effect.map(({ message }) => message));
        const later = { autoDequeueResumesAt: at("11:00") };
        assert.include(yield* refusal(later), "Switch to Manual dequeue first");
        assert.include(
          yield* refusal({ ...later, autoDequeue: true }),
          "Switch to Manual dequeue first",
        );
        for (const autoDequeueResumesAt of [at("10:00"), at("09:00"), "tomorrow-ish"]) {
          assert.include(
            yield* refusal({ autoDequeue: false, autoDequeueResumesAt }),
            "Choose a time in the future",
          );
        }
        assert.deepStrictEqual(yield* boardMode, auto);
      }).pipe(Effect.provide(makeLayer(makeWorld()))),
    );
  });

  it.effect("rejects invalid timezones and invalid cron expressions on create/update", () =>
    Effect.gen(function* () {
      yield* setClockTo(T0);
      const boards = yield* VibeBoards;

      const badTz = yield* boards
        .createItem({
          projectId,
          title: "Bad timezone",
          description: "",
          schedule: { kind: "daily", hour: 9, minute: 0, timezone: "Invalid/Zone" },
        })
        .pipe(Effect.result);
      assert.strictEqual(badTz._tag, "Failure");

      const badCron = yield* boards
        .createItem({
          projectId,
          title: "Bad cron",
          description: "",
          schedule: { kind: "cron", expression: "99 99 * * *", timezone: "UTC" },
        })
        .pipe(Effect.result);
      assert.strictEqual(badCron._tag, "Failure");
    }).pipe(Effect.provide(makeLayer(makeWorld()))),
  );
});
