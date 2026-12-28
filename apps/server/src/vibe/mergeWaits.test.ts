// @effect-diagnostics nodeBuiltinImport:off - Tests use temporary SQLite databases and git repos.
import * as NodePath from "node:path";

import {
  NonNegativeInt,
  ProviderInstanceId,
  ThreadId,
  VibeHostResourceName,
  VibeItemId,
  VibeReleaseId,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import {
  describeVibeStuckWait,
  findVibeStuckWaits,
  formatVibeMergeWaitLabel,
} from "@t3tools/shared/vibe";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { runMigrations } from "../persistence/Migrations.ts";
import { VibeStore } from "../persistence/Services/VibeStore.ts";
import { findMergeWaitCycle } from "./mergeWaits.ts";
import {
  buildServerLayer,
  callMergeWait,
  finishTurn,
  makeWorld,
  model,
  projectA,
  projectB,
  withTempRepos,
} from "./testing/waitHarness.ts";
import { VibeBoards } from "./VibeBoards.ts";
import { VibeScheduler } from "./VibeScheduler.ts";

describe("findMergeWaitCycle", () => {
  const a = VibeItemId.make("item-a");
  const b = VibeItemId.make("item-b");
  const c = VibeItemId.make("item-c");

  it("detects self-waits, direct cycles, and transitive cycles while permitting acyclic chains", () => {
    assert.deepStrictEqual(findMergeWaitCycle([], a, a), [a, a]);

    const existing = [
      { itemId: a, targetItemId: b, state: "waiting" as const },
      { itemId: b, targetItemId: c, state: "waiting" as const },
    ];
    // Direct cycle: b -> a
    assert.deepStrictEqual(findMergeWaitCycle(existing, b, a), [b, a, b]);
    // Transitive cycle: c -> a -> b -> c
    assert.deepStrictEqual(findMergeWaitCycle(existing, c, a), [c, a, b, c]);
    // Acyclic: updating a to wait directly on c
    assert.strictEqual(findMergeWaitCycle(existing, a, c), null);
    // Ready waits do not form waiting cycles
    assert.strictEqual(
      findMergeWaitCycle([{ itemId: a, targetItemId: b, state: "ready" }], b, a),
      null,
    );
  });
});

describe("Vibe item merge waits", () => {
  it.effect(
    "frees board concurrency slot while waiting so the queued dependency can run, and rejects invalid/cyclic targets",
    () =>
      withTempRepos(({ rootA, rootB }) => {
        const world = makeWorld(rootA, rootB);
        const layer = buildServerLayer({ world, runtimeEpoch: "epoch-1" });
        return Effect.gen(function* () {
          yield* runMigrations();
          const boards = yield* VibeBoards;
          const scheduler = yield* VibeScheduler;
          const store = yield* VibeStore;

          yield* boards.updateBoard({
            projectId: projectA,
            status: "running",
            maxConcurrentAgents: NonNegativeInt.make(1),
          });
          yield* boards.updateBoard({
            projectId: projectB,
            status: "running",
            maxConcurrentAgents: NonNegativeInt.make(1),
          });

          const itemA = yield* boards.createItem({
            projectId: projectA,
            title: "Build dashboard widget",
            description: "Depends on shared schema.",
          });
          const itemB = yield* boards.createItem({
            projectId: projectA,
            title: "Add shared schema",
            description: "Prerequisite schema change.",
          });
          const itemOtherBoard = yield* boards.createItem({
            projectId: projectB,
            title: "Unrelated API task",
            description: "Other board.",
          });

          // Step scheduler so Item A starts working while Item B stays queued (capacity = 1).
          yield* scheduler.drain;
          const startedA = Option.getOrThrow(yield* store.getItem(itemA.itemId));
          assert.strictEqual(startedA.status, "working");
          assert.ok(startedA.workerThreadId);
          const workerA = startedA.workerThreadId;

          // Non-worker threads are refused cleanly.
          const reviewerErr = yield* Effect.flip(
            callMergeWait(ThreadId.make(`vibe-review:${itemA.itemId}:r1`), {
              action: "wait",
              itemId: itemB.itemId,
            }),
          );
          assert.include(reviewerErr.detail, "Only an active Vibe Builder worker");

          // Validation rejects self-wait, unknown item ID, and cross-board item ID.
          const selfErr = yield* Effect.flip(
            callMergeWait(workerA, { action: "wait", itemId: itemA.itemId }),
          );
          assert.include(selfErr.detail, "cannot wait on itself");

          const unknownErr = yield* Effect.flip(
            callMergeWait(workerA, {
              action: "wait",
              itemId: VibeItemId.make("nonexistent-item"),
            }),
          );
          assert.include(unknownErr.detail, "was not found");

          const crossBoardErr = yield* Effect.flip(
            callMergeWait(workerA, { action: "wait", itemId: itemOtherBoard.itemId }),
          );
          assert.include(crossBoardErr.detail, "different board/project");

          // Item A declares wait on queued Item B -> transitions to waiting-merge and frees slot!
          const waitRes = yield* callMergeWait(workerA, {
            action: "wait",
            itemId: itemB.itemId,
            reason: "Needs shared schema types from B",
          });
          assert.strictEqual(waitRes.result.status, "waiting");
          assert.strictEqual(waitRes.result.targetItemId, itemB.itemId);
          assert.strictEqual(waitRes.result.targetItemTitle, "Add shared schema");
          assert.include(waitRes.result.detail, "AGENT_STOP");

          // Builder ends its turn cleanly.
          finishTurn(world, workerA);

          // Status inspection reports the active wait.
          const statusRes = yield* callMergeWait(workerA, { action: "status" });
          assert.strictEqual(statusRes.result.status, "waiting");
          assert.strictEqual(statusRes.result.targetItemId, itemB.itemId);
          assert.strictEqual(statusRes.result.reason, "Needs shared schema types from B");

          // Board snapshot exposes waiting-merge item & metadata.
          const snap1 = yield* boards.snapshot(projectA);
          const snapA = snap1.items.find((entry) => entry.itemId === itemA.itemId);
          assert.strictEqual(snapA?.status, "waiting-merge");
          assert.strictEqual(snapA?.mergeWait?.targetItemId, itemB.itemId);
          assert.strictEqual(snapA?.mergeWait?.targetItemTitle, "Add shared schema");
          assert.strictEqual(snapA?.mergeWait?.state, "waiting");
          assert.strictEqual(snapA?.mergeWait?.reason, "Needs shared schema types from B");

          // Because Item A freed its concurrency slot, scheduler immediately picks up Item B!
          yield* scheduler.drain;
          const startedB = Option.getOrThrow(yield* store.getItem(itemB.itemId));
          assert.strictEqual(startedB.status, "working");
          assert.ok(startedB.workerThreadId);

          // Direct cycle B -> A is rejected!
          const directCycleErr = yield* Effect.flip(
            callMergeWait(startedB.workerThreadId, { action: "wait", itemId: itemA.itemId }),
          );
          assert.include(directCycleErr.detail, "Dependency cycle detected");

          // Transitive cycle check: add C, let B wait on C (acyclic: A -> B -> C), then reject C -> A!
          const itemC = yield* boards.createItem({
            projectId: projectA,
            title: "Base migration",
            description: "Lowest layer.",
          });
          const bWaitsOnC = yield* callMergeWait(startedB.workerThreadId, {
            action: "wait",
            itemId: itemC.itemId,
            reason: "Needs base migration first",
          });
          assert.strictEqual(bWaitsOnC.result.status, "waiting");
          finishTurn(world, startedB.workerThreadId);

          yield* scheduler.drain;
          const startedC = Option.getOrThrow(yield* store.getItem(itemC.itemId));
          assert.strictEqual(startedC.status, "working");
          assert.ok(startedC.workerThreadId);

          const transitiveCycleErr = yield* Effect.flip(
            callMergeWait(startedC.workerThreadId, { action: "wait", itemId: itemA.itemId }),
          );
          assert.include(transitiveCycleErr.detail, "Dependency cycle detected");
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "returns already_merged without stalling when target is already done, and survives restarts before auto-resuming ahead of queued items",
    () =>
      withTempRepos(({ tmp, rootA, rootB }) => {
        const dbPath = NodePath.join(tmp, "vibe-restart.sqlite");
        const world1 = makeWorld(rootA, rootB);
        const layer1 = buildServerLayer({
          world: world1,
          databasePath: dbPath,
          runtimeEpoch: "epoch-1",
        });

        let itemAId!: VibeItemId;
        let itemBId!: VibeItemId;
        let itemCId!: VibeItemId;
        let workerA!: ThreadId;

        return Effect.gen(function* () {
          // Phase 1: create items, have A wait on B, verify already-merged returns immediately.
          yield* Effect.gen(function* () {
            yield* runMigrations();
            const boards = yield* VibeBoards;
            const scheduler = yield* VibeScheduler;
            const store = yield* VibeStore;

            yield* boards.updateBoard({
              projectId: projectA,
              status: "running",
              maxConcurrentAgents: NonNegativeInt.make(1),
            });

            const itemA = yield* boards.createItem({
              projectId: projectA,
              title: "Consume API client",
              description: "Wait for API client merge.",
            });
            const itemB = yield* boards.createItem({
              projectId: projectA,
              title: "Publish API client",
              description: "Prerequisite.",
            });
            const itemC = yield* boards.createItem({
              projectId: projectA,
              title: "Normal queued follow-up",
              description: "Should wait behind resumed A.",
            });
            const itemAlreadyDone = yield* boards.createItem({
              projectId: projectA,
              title: "Pre-existing shipped fix",
              description: "Already landed.",
            });

            const doneRec = Option.getOrThrow(yield* store.getItem(itemAlreadyDone.itemId));
            yield* store.saveItem({
              ...doneRec,
              status: "done",
              baseBranch: "main",
              mergedCommit: "deadbeef1234567890abcdef1234567890abcdef",
            });

            itemAId = itemA.itemId;
            itemBId = itemB.itemId;
            itemCId = itemC.itemId;

            yield* scheduler.drain;
            const startedA = Option.getOrThrow(yield* store.getItem(itemAId));
            assert.strictEqual(startedA.status, "working");
            workerA = startedA.workerThreadId!;

            // Waiting on an already-merged item does NOT park A and returns merge details.
            const alreadyMerged = yield* callMergeWait(workerA, {
              action: "wait",
              itemId: itemAlreadyDone.itemId,
            });
            assert.strictEqual(alreadyMerged.result.status, "already_merged");
            assert.strictEqual(
              alreadyMerged.result.mergedCommit,
              "deadbeef1234567890abcdef1234567890abcdef",
            );
            assert.strictEqual(alreadyMerged.result.mergedBranch, "main");
            assert.strictEqual(Option.getOrThrow(yield* store.getItem(itemAId)).status, "working");

            // Now A waits on B; turn 1 finishes; B starts running.
            const parked = yield* callMergeWait(workerA, {
              action: "wait",
              itemId: itemBId,
              reason: "Waiting for typed client exports",
            });
            assert.strictEqual(parked.result.status, "waiting");
            finishTurn(world1, workerA);

            yield* scheduler.drain;
            assert.strictEqual(Option.getOrThrow(yield* store.getItem(itemBId)).status, "working");
          }).pipe(Effect.provide(layer1));

          // Phase 2: simulate full Solla restart against the same SQLite database.
          const world2 = makeWorld(rootA, rootB);
          // Re-populate workerA shell as ready (settled after restart).
          const now = "2026-12-14T12:05:00.000Z";
          world2.shells.set(workerA, {
            id: workerA,
            projectId: projectA,
            title: "Consume API client",
            modelSelection: model,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            latestTurn: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            session: {
              threadId: workerA,
              status: "ready",
              providerName: "codex",
              providerInstanceId: ProviderInstanceId.make("mock-provider"),
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: now,
            },
            latestUserMessageAt: null,
            pendingWork: null,
            hasPendingApprovals: false,
            hasPendingUserInput: false,
            hasActionableProposedPlan: false,
            settledAt: null,
            settledOverride: null,
            isSideChat: false,
            sideChatParentThreadId: null,
          });
          const layer2 = buildServerLayer({
            world: world2,
            databasePath: dbPath,
            runtimeEpoch: "epoch-2",
          });

          yield* Effect.gen(function* () {
            const boards = yield* VibeBoards;
            const scheduler = yield* VibeScheduler;
            const store = yield* VibeStore;

            // Persisted merge wait survives restart cleanly in snapshot & detail.
            const snapAfterRestart = yield* boards.snapshot(projectA);
            const itemAAfterRestart = snapAfterRestart.items.find((i) => i.itemId === itemAId);
            assert.strictEqual(itemAAfterRestart?.status, "waiting-merge");
            assert.strictEqual(itemAAfterRestart?.mergeWait?.targetItemId, itemBId);
            assert.strictEqual(itemAAfterRestart?.mergeWait?.state, "waiting");

            const detailAfterRestart = yield* boards.itemDetail(itemAId);
            assert.strictEqual(detailAfterRestart.item.mergeWait?.targetItemId, itemBId);
            assert.strictEqual(
              detailAfterRestart.item.mergeWait?.reason,
              "Waiting for typed client exports",
            );

            // Simulate Item B landing on main with a merge commit.
            const recB = Option.getOrThrow(yield* store.getItem(itemBId));
            const mergedSha = "0123456789abcdef0123456789abcdef01234567";
            yield* store.saveItem({
              ...recB,
              status: "done",
              baseBranch: "main",
              mergedCommit: mergedSha,
              completedAt: now,
              updatedAt: now,
            });

            // Stepping the scheduler reconciles the merge wait and resumes Item A ahead of queued Item C!
            yield* scheduler.drain;

            const resumedA = Option.getOrThrow(yield* store.getItem(itemAId));
            const queuedC = Option.getOrThrow(yield* store.getItem(itemCId));
            assert.strictEqual(resumedA.status, "working");
            assert.strictEqual(queuedC.status, "queued");
            assert.strictEqual(Option.isNone(yield* store.getMergeWait(itemAId)), true);

            // Verify the dispatched resume prompt mentions B's title, branch, and merged commit SHA.
            const resumeTurn = world2.commands.find(
              (cmd) => cmd.type === "thread.turn.start" && cmd.threadId === workerA,
            );
            assert.ok(resumeTurn && resumeTurn.type === "thread.turn.start");
            assert.include(resumeTurn.message.text, "Publish API client");
            assert.include(resumeTurn.message.text, mergedSha);
            assert.include(resumeTurn.message.text, "main");
          }).pipe(Effect.provide(layer2));
        });
      }),
  );

  it.effect("a recovery whose fix merged but still needs its deploy counts as merged", () =>
    withTempRepos(({ rootA, rootB }) => {
      const world = makeWorld(rootA, rootB);
      return Effect.gen(function* () {
        yield* runMigrations();
        const boards = yield* VibeBoards;
        const scheduler = yield* VibeScheduler;
        const store = yield* VibeStore;
        yield* boards.updateBoard({
          projectId: projectA,
          status: "running",
          maxConcurrentAgents: NonNegativeInt.make(1),
        });
        const add = (title: string) =>
          boards.createItem({ projectId: projectA, title, description: "Acme work" });
        const waiter = yield* add("Build dashboard widget");
        const target = yield* add("Resolve failed deploy");
        yield* scheduler.drain; // claim + chat
        yield* scheduler.drain; // first prompt
        const worker = Option.getOrThrow(yield* store.getItem(waiter.itemId)).workerThreadId;
        assert.ok(worker);
        const parked = yield* callMergeWait(worker, { action: "wait", itemId: target.itemId });
        assert.strictEqual(parked.result.status, "waiting");

        const mergedCommit = "deadbeef1234567890abcdef1234567890abcdef";
        const recovery = Option.getOrThrow(yield* store.getItem(target.itemId));
        yield* store.saveItem({
          ...recovery,
          status: "needs-you",
          baseBranch: "main",
          mergedCommit,
          attention: {
            kind: "turn-failed",
            message: "The fix is merged, but v1.0.0 could not be deployed again.",
            at: recovery.updatedAt,
          },
          deployRecovery: {
            releaseId: VibeReleaseId.make("release-v1.0.0"),
            targetBranch: "main",
            deployThreadId: null,
            failedAt: recovery.updatedAt,
            reason: "The build broke.",
            manual: true,
          },
        });
        yield* boards.reconcileMergeWaits(projectA);
        assert.isEmpty(
          (yield* store.listMergeWaits(projectA)).filter((wait) => wait.state !== "ready"),
        );
        const again = yield* callMergeWait(worker, { action: "wait", itemId: target.itemId });
        assert.strictEqual(again.result.status, "already_merged");
        assert.strictEqual(again.result.mergedCommit, mergedCommit);
      }).pipe(Effect.provide(buildServerLayer({ world, runtimeEpoch: "epoch-1" })));
    }),
  );

  it.effect("pausing the board clears a merge wait and tells the builder on resume", () =>
    withTempRepos(({ rootA, rootB }) => {
      const world = makeWorld(rootA, rootB);
      return Effect.gen(function* () {
        yield* runMigrations();
        const boards = yield* VibeBoards;
        const scheduler = yield* VibeScheduler;
        const store = yield* VibeStore;
        yield* boards.updateBoard({
          projectId: projectA,
          status: "running",
          maxConcurrentAgents: NonNegativeInt.make(1),
        });
        const add = (title: string) =>
          boards.createItem({ projectId: projectA, title, description: "Acme work" });
        const waiter = yield* add("Build dashboard widget");
        const target = yield* add("Add shared schema");
        yield* scheduler.drain; // claim + chat
        yield* scheduler.drain; // first prompt
        const worker = Option.getOrThrow(yield* store.getItem(waiter.itemId)).workerThreadId;
        assert.ok(worker);
        yield* callMergeWait(worker, { action: "wait", itemId: target.itemId });
        finishTurn(world, worker);

        yield* boards.updateBoard({ projectId: projectA, status: "paused" });
        const paused = Option.getOrThrow(yield* store.getItem(waiter.itemId));
        assert.strictEqual(paused.status, "queued");
        assert.isNull(paused.attention);
        assert.isEmpty(yield* store.listMergeWaits(projectA));

        // The builder's chat confirms it has stopped, which lets its item start again.
        for (const stop of yield* store.listPendingInterrupts(projectA)) {
          assert.strictEqual(stop.threadId, worker);
          yield* store.recordInterruptOutcome({ ...stop, stopped: true });
        }
        yield* boards.updateBoard({ projectId: projectA, status: "running" });
        yield* scheduler.drain;
        yield* scheduler.drain;
        assert.strictEqual(
          Option.getOrThrow(yield* store.getItem(waiter.itemId)).status,
          "working",
        );
        const prompt = world.commands.findLast(
          (command) => command.type === "thread.turn.start" && command.threadId === worker,
        );
        assert.ok(prompt && prompt.type === "thread.turn.start");
        assert.include(prompt.message.text, "Add shared schema");
        assert.include(prompt.message.text, "call vibe_merge_wait again");
      }).pipe(Effect.provide(buildServerLayer({ world, runtimeEpoch: "epoch-1" })));
    }),
  );

  it.effect(
    "wakes waiting items cleanly when the waited-on item is deleted or cancelled without merging",
    () =>
      withTempRepos(({ rootA, rootB }) => {
        const world = makeWorld(rootA, rootB);
        const layer = buildServerLayer({ world, runtimeEpoch: "epoch-1" });
        return Effect.gen(function* () {
          yield* runMigrations();
          const boards = yield* VibeBoards;
          const scheduler = yield* VibeScheduler;
          const store = yield* VibeStore;

          yield* boards.updateBoard({
            projectId: projectA,
            status: "running",
            maxConcurrentAgents: NonNegativeInt.make(2),
          });

          const itemA = yield* boards.createItem({
            projectId: projectA,
            title: "Wait on deleted dependency",
            description: "Tests deletion recovery.",
          });
          const itemB = yield* boards.createItem({
            projectId: projectA,
            title: "Wait on cancelled dependency",
            description: "Tests cancellation recovery.",
          });
          const depToDelete = yield* boards.createItem({
            projectId: projectA,
            title: "Dependency that gets deleted",
            description: "Will be deleted.",
          });
          const depToCancel = yield* boards.createItem({
            projectId: projectA,
            title: "Dependency that gets cancelled",
            description: "Will be cancelled.",
          });

          yield* scheduler.drain;
          const startedA = Option.getOrThrow(yield* store.getItem(itemA.itemId));
          const startedB = Option.getOrThrow(yield* store.getItem(itemB.itemId));
          assert.strictEqual(startedA.status, "working");
          assert.strictEqual(startedB.status, "working");

          yield* callMergeWait(startedA.workerThreadId!, {
            action: "wait",
            itemId: depToDelete.itemId,
          });
          yield* callMergeWait(startedB.workerThreadId!, {
            action: "wait",
            itemId: depToCancel.itemId,
          });
          finishTurn(world, startedA.workerThreadId!);
          finishTurn(world, startedB.workerThreadId!);

          // An already paused board keeps depToDelete / depToCancel non-working while we delete & cancel them.
          yield* store.saveBoard({ ...(yield* boards.ensureBoard(projectA)), status: "paused" });

          // 1. Delete depToDelete -> itemA's merge wait transitions immediately to ready/deleted.
          yield* boards.deleteItem(depToDelete.itemId);
          const snapAfterDelete = yield* boards.snapshot(projectA);
          const waitingA = snapAfterDelete.items.find((i) => i.itemId === itemA.itemId);
          assert.strictEqual(waitingA?.status, "waiting-merge");
          assert.strictEqual(waitingA?.mergeWait?.state, "ready");
          assert.strictEqual(waitingA?.mergeWait?.resolution, "deleted");

          // 2. Cancel depToCancel -> reconcileMergeWaits transitions itemB to ready/cancelled.
          const cancelRec = Option.getOrThrow(yield* store.getItem(depToCancel.itemId));
          yield* store.saveItem({
            ...cancelRec,
            status: "needs-you",
            attention: {
              kind: "reviewer-edit-cancelled",
              message: "Cancelled by owner.",
              at: "2026-12-14T12:10:00.000Z",
            },
          });
          yield* boards.reconcileMergeWaits(projectA);
          const snapAfterCancel = yield* boards.snapshot(projectA);
          const waitingB = snapAfterCancel.items.find((i) => i.itemId === itemB.itemId);
          assert.strictEqual(waitingB?.status, "waiting-merge");
          assert.strictEqual(waitingB?.mergeWait?.state, "ready");
          assert.strictEqual(waitingB?.mergeWait?.resolution, "cancelled");

          // Resume the board -> both A and B wake up with clear recovery prompts!
          yield* boards.updateBoard({ projectId: projectA, status: "running" });
          yield* scheduler.drain;

          assert.strictEqual(
            Option.getOrThrow(yield* store.getItem(itemA.itemId)).status,
            "working",
          );
          assert.strictEqual(
            Option.getOrThrow(yield* store.getItem(itemB.itemId)).status,
            "working",
          );

          const resumeTurnsA = world.commands.filter(
            (cmd) => cmd.type === "thread.turn.start" && cmd.threadId === startedA.workerThreadId,
          );
          const lastA = resumeTurnsA.at(-1);
          assert.ok(lastA && lastA.type === "thread.turn.start");
          assert.include(lastA.message.text, "was deleted before merging");

          const resumeTurnsB = world.commands.filter(
            (cmd) => cmd.type === "thread.turn.start" && cmd.threadId === startedB.workerThreadId,
          );
          const lastB = resumeTurnsB.at(-1);
          assert.ok(lastB && lastB.type === "thread.turn.start");
          assert.include(lastB.message.text, "was cancelled before merging");
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "supports owner manual override (clearMergeWait), worker self-clear, and releases held host resource leases when parking",
    () =>
      withTempRepos(({ rootA, rootB }) => {
        const world = makeWorld(rootA, rootB);
        const layer = buildServerLayer({ world, runtimeEpoch: "epoch-1" });
        return Effect.gen(function* () {
          yield* runMigrations();
          const boards = yield* VibeBoards;
          const scheduler = yield* VibeScheduler;
          const store = yield* VibeStore;

          yield* boards.updateBoard({
            projectId: projectA,
            status: "running",
            maxConcurrentAgents: NonNegativeInt.make(2),
            hostResources: [
              { name: VibeHostResourceName.make("gpu-sim"), capacity: NonNegativeInt.make(1) },
            ],
          });

          const itemA = yield* boards.createItem({
            projectId: projectA,
            title: "Feature A",
            description: "Starts first.",
          });
          const itemB = yield* boards.createItem({
            projectId: projectA,
            title: "Feature B",
            description: "Prerequisite.",
          });

          yield* scheduler.drain;
          const startedA = Option.getOrThrow(yield* store.getItem(itemA.itemId));
          assert.strictEqual(startedA.status, "working");
          const workerA = startedA.workerThreadId!;

          // Acquire a host resource lease first.
          const leaseRes = yield* boards.requestResourceLease({
            threadId: workerA,
            resource: "gpu-sim",
          });
          assert.strictEqual(leaseRes.status, "granted");
          assert.strictEqual((yield* store.listItemResourceLeases(itemA.itemId)).length, 1);

          // Park A in waiting-merge -> its host resource lease is released automatically!
          const parked = yield* callMergeWait(workerA, {
            action: "wait",
            itemId: itemB.itemId,
            reason: "Waiting on Feature B",
          });
          assert.strictEqual(parked.result.status, "waiting");
          assert.strictEqual((yield* store.listItemResourceLeases(itemA.itemId)).length, 0);

          // Worker self-clear when a slot is free reclaims working status immediately.
          const clearedByWorker = yield* callMergeWait(workerA, { action: "clear" });
          assert.strictEqual(clearedByWorker.result.status, "cleared");
          assert.strictEqual(
            Option.getOrThrow(yield* store.getItem(itemA.itemId)).status,
            "working",
          );

          // Park A again, finish its turn, and test owner override (`boards.clearMergeWait`).
          yield* callMergeWait(workerA, {
            action: "wait",
            itemId: itemB.itemId,
            reason: "Waiting again",
          });
          finishTurn(world, workerA);

          const overridden = yield* boards.clearMergeWait(itemA.itemId);
          assert.strictEqual(overridden.status, "waiting-merge");
          assert.strictEqual(overridden.mergeWait?.state, "ready");
          assert.strictEqual(overridden.mergeWait?.resolution, "cleared");

          yield* scheduler.drain;
          assert.strictEqual(
            Option.getOrThrow(yield* store.getItem(itemA.itemId)).status,
            "working",
          );
          const resumeTurns = world.commands.filter(
            (cmd) => cmd.type === "thread.turn.start" && cmd.threadId === workerA,
          );
          const lastTurn = resumeTurns.at(-1);
          assert.ok(lastTurn && lastTurn.type === "thread.turn.start");
          assert.include(lastTurn.message.text, "owner manually cleared your merge wait");
        }).pipe(Effect.provide(layer));
      }),
  );

  // What a card on this board says it is stuck on, read from the same snapshot clients get.
  const stuckOn = (itemId: VibeItemId) =>
    Effect.gen(function* () {
      const boards = yield* VibeBoards;
      const { board, items } = yield* boards.snapshot(projectA);
      const waiter = items.find((entry) => entry.itemId === itemId)!;
      const stuck = findVibeStuckWaits({
        items,
        boardStatus: board.status,
        autoDequeue: board.autoDequeue !== false,
        nowMs: (yield* DateTime.now).epochMilliseconds,
      }).get(itemId);
      return {
        label: formatVibeMergeWaitLabel(waiter.mergeWait!),
        stuck: stuck ? { ...stuck, text: describeVibeStuckWait(waiter, stuck) } : null,
      };
    });
  const statusOf = (itemId: VibeItemId) =>
    VibeStore.pipe(
      Effect.flatMap((store) => store.getItem(itemId)),
      Effect.map((item) => Option.getOrThrow(item).status),
    );

  it.effect(
    "on Manual, names the queued ticket that needs Start; starting it lands the wait by itself",
    () =>
      withTempRepos(({ rootA, rootB }) => {
        const world = makeWorld(rootA, rootB);
        return Effect.gen(function* () {
          yield* runMigrations();
          const boards = yield* VibeBoards;
          const scheduler = yield* VibeScheduler;
          const store = yield* VibeStore;
          yield* boards.updateBoard({
            projectId: projectA,
            status: "running",
            maxConcurrentAgents: NonNegativeInt.make(1),
          });
          const waiter = yield* boards.createItem({
            projectId: projectA,
            title: "Build dashboard",
            description: "",
          });
          const target = yield* boards.createItem({
            projectId: projectA,
            title: "Add shared schema",
            description: "",
          });
          yield* scheduler.drain;
          const worker = Option.getOrThrow(yield* store.getItem(waiter.itemId)).workerThreadId!;
          yield* callMergeWait(worker, { action: "wait", itemId: target.itemId });
          finishTurn(world, worker);

          // On Auto the target starts by itself, so nothing is stuck and the wording stays.
          assert.deepStrictEqual(yield* stuckOn(waiter.itemId), {
            label: "Waiting on Add shared schema to merge",
            stuck: null,
          });

          yield* boards.updateBoard({ projectId: projectA, autoDequeue: false });
          assert.deepStrictEqual((yield* stuckOn(waiter.itemId)).stuck, {
            itemId: target.itemId,
            title: "Add shared schema",
            reason: "needs-start",
            action: "start",
            text: "Waiting on Add shared schema, which is queued and needs Start.",
          });
          yield* scheduler.drain;
          assert.strictEqual(yield* statusOf(target.itemId), "queued");

          // The waiting ticket gave its slot back, so Start works on a one-slot board.
          yield* boards.startItem(target.itemId);
          assert.strictEqual(yield* statusOf(target.itemId), "working");
          assert.isNull((yield* stuckOn(waiter.itemId)).stuck);

          const running = Option.getOrThrow(yield* store.getItem(target.itemId));
          finishTurn(world, running.workerThreadId!);
          yield* store.saveItem({
            ...running,
            status: "done",
            mergedCommit: "deadbeef1234567890abcdef1234567890abcdef",
          });
          yield* scheduler.drain;
          assert.strictEqual(yield* statusOf(waiter.itemId), "working");
          const { board } = yield* boards.snapshot(projectA);
          assert.isFalse(board.autoDequeue);
        }).pipe(Effect.provide(buildServerLayer({ world, runtimeEpoch: "epoch-1" })));
      }),
  );

  it.effect(
    "on Manual, a wait on a merge parked behind a blocker names a stopped blocker, while a runnable queued blocker auto-dequeues",
    () =>
      withTempRepos(({ rootA, rootB }) => {
        const world = makeWorld(rootA, rootB);
        return Effect.gen(function* () {
          yield* runMigrations();
          const boards = yield* VibeBoards;
          const scheduler = yield* VibeScheduler;
          const store = yield* VibeStore;
          yield* boards.updateBoard({
            projectId: projectA,
            status: "running",
            maxConcurrentAgents: NonNegativeInt.make(1),
          });
          const create = (title: string) =>
            boards.createItem({ projectId: projectA, title, description: "" });
          const waiter = yield* create("Build dashboard");
          const parked = yield* create("Add shared schema");
          const blocker = yield* create("Fix login redirect");
          yield* scheduler.drain;
          const worker = Option.getOrThrow(yield* store.getItem(waiter.itemId)).workerThreadId!;
          yield* callMergeWait(worker, { action: "wait", itemId: parked.itemId });
          finishTurn(world, worker);

          yield* boards.updateBoard({ projectId: projectA, autoDequeue: false });
          yield* store.saveItem({
            ...Option.getOrThrow(yield* store.getItem(parked.itemId)),
            status: "merging",
            workspaceKind: "worktree",
          });
          const mergeResolution = {
            source: "merge-conflict" as const,
            targetBranch: "main",
            conflictFiles: ["README.md"],
            reviewedCommit: null,
            detail: null,
            since: "2026-12-14T12:00:00.000Z",
          };
          yield* store.saveItem({
            ...Option.getOrThrow(yield* store.getItem(blocker.itemId)),
            status: "needs-you",
            mergePriority: true,
            mergeResolution,
            attention: {
              kind: "turn-failed",
              message: "Builder stopped.",
              at: "2026-12-14T12:00:00.000Z",
            },
          });

          assert.deepStrictEqual((yield* stuckOn(waiter.itemId)).stuck, {
            itemId: blocker.itemId,
            title: "Fix login redirect",
            reason: "needs-you",
            action: "open",
            text: "Waiting on Add shared schema to merge. It is held up by Fix login redirect, which needs you.",
          });

          // Once the blocker is back in Queue, Manual dequeue does not flag it as needs-start
          // and the scheduler dequeues it automatically on the open slot.
          yield* store.saveItem({
            ...Option.getOrThrow(yield* store.getItem(blocker.itemId)),
            status: "queued",
            attention: null,
            mergePriority: true,
            mergeResolution,
          });
          assert.isNull((yield* stuckOn(waiter.itemId)).stuck);
          yield* scheduler.drain;
          assert.strictEqual(yield* statusOf(blocker.itemId), "working");
          assert.isNull((yield* stuckOn(waiter.itemId)).stuck);
          assert.isFalse((yield* boards.snapshot(projectA)).board.autoDequeue);
        }).pipe(Effect.provide(buildServerLayer({ world, runtimeEpoch: "epoch-1" })));
      }),
  );

  it.effect("circles between a Builder's wait and a held merge are refused from both sides", () =>
    withTempRepos(({ rootA, rootB }) => {
      const world = makeWorld(rootA, rootB);
      return Effect.gen(function* () {
        yield* runMigrations();
        const boards = yield* VibeBoards;
        const scheduler = yield* VibeScheduler;
        const store = yield* VibeStore;
        yield* boards.updateBoard({
          projectId: projectA,
          status: "running",
          maxConcurrentAgents: NonNegativeInt.make(1),
        });
        const create = (title: string) =>
          boards.createItem({ projectId: projectA, title, description: "" });
        const holdAfter = (itemId: VibeItemId, target: VibeItemId) =>
          boards.setMergeAfter(
            { itemId, condition: { kind: "items", itemIds: [target] } },
            { kind: "owner" },
          );
        const builder = yield* create("Build dashboard");
        const middle = yield* create("Add shared schema");
        const last = yield* create("Fix login redirect");
        yield* scheduler.drain;
        const worker = Option.getOrThrow(yield* store.getItem(builder.itemId)).workerThreadId!;

        // builder waits for middle, middle is held after last: last cannot be held after builder.
        yield* holdAfter(middle.itemId, last.itemId);
        yield* callMergeWait(worker, { action: "wait", itemId: middle.itemId });
        const heldLast = yield* Effect.flip(holdAfter(last.itemId, builder.itemId));
        assert.include("detail" in heldLast ? heldLast.detail : "", "Dependency cycle detected");

        // The other way round: a Builder cannot wait for a ticket held after its own.
        yield* callMergeWait(worker, { action: "clear" });
        yield* holdAfter(last.itemId, builder.itemId);
        const waiting = yield* Effect.flip(
          callMergeWait(worker, { action: "wait", itemId: middle.itemId }),
        );
        assert.include(waiting.detail, "Dependency cycle detected");
      }).pipe(Effect.provide(buildServerLayer({ world, runtimeEpoch: "epoch-1" })));
    }),
  );
});
