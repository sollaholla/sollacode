// @effect-diagnostics nodeBuiltinImport:off - The worktree test builds a throwaway git repository in a temp directory.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import {
  IsoDateTime,
  VibeReleaseId,
  ThreadId,
  VIBE_MAX_WORKTREE_RESERVE_BYTES,
} from "@t3tools/contracts";
import { POLL_CHANGED_ATTRIBUTE } from "../observability/routinePollSpans.ts";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import { VibeStore } from "../persistence/Services/VibeStore.ts";
import { VibeBoards } from "./VibeBoards.ts";
import { VibeScheduler, VIBE_POLL_INTERVAL_MS } from "./VibeScheduler.ts";
import {
  type World,
  archiveThread,
  deployRecoveryFixture,
  getItem,
  handInAndOpenReview,
  launchTestDeploy,
  makeRepository,
  projectId,
  recordTraces,
  runGit,
  settleTurn,
  startItem,
} from "./VibeScheduler.test-fixture.ts";

describe("the trace log while a board is idle", () => {
  /** Drains `passes` times at the scheduler's own pace. */
  const poll = (passes: number) =>
    Effect.gen(function* () {
      const scheduler = yield* VibeScheduler;
      for (let pass = 0; pass < passes; pass++) {
        yield* scheduler.drain;
        yield* TestClock.adjust(Duration.millis(VIBE_POLL_INTERVAL_MS));
      }
    });

  const keepRunning = (world: World, threadId: ThreadId, messageId: string) =>
    settleTurn(world, { threadId, messageId, state: "running" });

  const startRunningItem = Effect.fn("test.startRunningItem")(function* (
    world: World,
    title: string,
  ) {
    const item = yield* startItem(world, title);
    assert.ok(item.workerThreadId && item.promptMessageId && item.worktreePath);
    NodeFS.writeFileSync(NodePath.join(item.worktreePath, `${title}.txt`), title);
    yield* keepRunning(world, item.workerThreadId, item.promptMessageId);
    return { ...item, workerThreadId: item.workerThreadId, worktreePath: item.worktreePath };
  });

  const openRunningReview = Effect.fn("test.openRunningReview")(function* (
    world: World,
    title: string,
  ) {
    const item = yield* startItem(world, title);
    NodeFS.writeFileSync(NodePath.join(item.worktreePath!, `${title}.txt`), title);
    const review = yield* handInAndOpenReview(world, item.itemId);
    yield* keepRunning(world, review.reviewerThreadId, review.promptMessageId);
    return item;
  });

  const IDLE_PASSES = 30;

  it.effect("writes almost nothing for a full board whose agents are all busy", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const store = yield* VibeStore;
        yield* boards.updateBoard({ projectId, maxConcurrentAgents: 3 });
        yield* startRunningItem(world, "first");
        yield* startRunningItem(world, "second");
        yield* openRunningReview(world, "reviewed");
        for (const title of ["next", "last"])
          yield* boards.createItem({ projectId, title, description: "" });
        const trace = yield* recordTraces(world);
        yield* trace.traced(poll(5));
        trace.reset();
        yield* trace.traced(poll(IDLE_PASSES));
        assert.sameMembers(
          (yield* store.listItems(projectId)).map((item) => item.status),
          ["working", "working", "reviewing", "queued", "queued"],
        );
        // The repository itself is looked at every 30 seconds, however many items there are.
        assert.isAtMost(trace.records.length, 8);
        assert.isAtMost(trace.gitRuns.length, 8);
      }),
    ),
  );

  it.effect("writes no per-item spans and runs no Git per item, whatever the items wait for", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const store = yield* VibeStore;
        yield* boards.updateBoard({
          projectId,
          maxConcurrentAgents: 8,
          autoReleaseReview: true,
          releaseApproval: "manual",
        });
        const merging = yield* startRunningItem(world, "merging");
        const staged = yield* startRunningItem(world, "staged");
        for (const { itemId } of [merging, staged])
          yield* boards.acceptItem({ itemId, shipImmediately: false });
        yield* boards.shipRelease({ projectId, itemIds: [merging.itemId] });
        // Their chats have no turn running, or the items would go straight back to work.
        const lowDisk = yield* startItem(world, "low-disk");
        const blocked = yield* startItem(world, "blocked");
        const waiting = yield* startItem(world, "waiting");
        const working = yield* startRunningItem(world, "working");
        yield* openRunningReview(world, "reviewed");
        yield* poll(3);
        const audited = yield* getItem(merging.itemId);
        assert.ok(audited.releaseThreadId && audited.releasePromptMessageId);
        yield* keepRunning(world, audited.releaseThreadId, audited.releasePromptMessageId);
        const at = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
        // Its checkout is gone and does not fit back.
        NodeFS.rmSync(lowDisk.worktreePath!, { recursive: true, force: true });
        for (const [{ itemId }, kind] of [
          [lowDisk, "low-disk"],
          [blocked, "merge-blocked"],
        ] as const)
          yield* store.saveItem({
            ...(yield* getItem(itemId)),
            status: "needs-you",
            attention: { kind, message: "Waiting.", at },
          });
        yield* store.saveItem({ ...(yield* getItem(waiting.itemId)), status: "waiting-merge" });
        yield* store.upsertMergeWait({
          projectId,
          itemId: waiting.itemId,
          targetItemId: working.itemId,
          targetItemTitle: working.title,
          reason: null,
          requestedAt: at,
        });
        yield* boards.updateBoard({
          projectId,
          worktreeReserveBytes: VIBE_MAX_WORKTREE_RESERVE_BYTES,
        });
        yield* boards.createItem({ projectId, title: "queued", description: "" });
        const deploying = yield* launchTestDeploy("v9.9.8");
        const queuedDeploy = VibeReleaseId.make("release-v9.9.9");
        const running = Option.getOrThrow(yield* store.getRelease(deploying.releaseId));
        yield* store.insertRelease({
          ...running,
          releaseId: queuedDeploy,
          createdAt: DateTime.formatIso(yield* DateTime.now),
          deployStatus: null,
          deployThreadId: null,
          deployPromptMessageId: null,
        });
        yield* boards.deployRelease({ releaseId: queuedDeploy });

        const trace = yield* recordTraces(world);
        yield* trace.traced(poll(5));
        trace.reset();
        yield* trace.traced(poll(IDLE_PASSES));
        const statuses = (yield* store.listItems(projectId)).map((item) => item.status);
        assert.sameMembers(statuses, [
          "merging",
          "ready-to-release",
          "needs-you",
          "needs-you",
          "waiting-merge",
          "working",
          "reviewing",
          "queued",
        ]);
        assert.sameMembers(
          (yield* store.listActiveDeploys()).map((release) => release.deployStatus),
          ["running", "queued"],
        );
        assert.deepStrictEqual(
          trace.records.filter((record) => !record.name.startsWith("Vibe.git.")),
          [],
        );
        assert.isAtMost(trace.gitRuns.length, 8);
      }),
    ),
  );

  it.effect("still writes a step that fails, and only that item's", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        const failing = yield* startRunningItem(world, "failing");
        yield* startRunningItem(world, "healthy");
        const trace = yield* recordTraces(world);
        yield* trace.traced(poll(5));
        trace.reset();
        world.onShellRead = (threadId) => {
          if (threadId === failing.workerThreadId) throw new Error("the chat could not be read");
        };
        yield* trace.traced(poll(1));
        const steps = trace.records.filter((record) => record.name === "VibeScheduler.stepItem");
        assert.deepStrictEqual(
          steps.map((record) => [record.attributes.itemId, record.exit._tag]),
          [[failing.itemId, "Failure"]],
        );
      }),
    ),
  );

  it.effect("still writes a quick step that changes its item, and only that item's", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        const stopped = yield* startRunningItem(world, "stopped");
        yield* startRunningItem(world, "healthy");
        const trace = yield* recordTraces(world);
        yield* trace.traced(poll(5));
        trace.reset();
        yield* archiveThread(world, stopped.workerThreadId);
        yield* trace.traced(poll(1));
        assert.strictEqual((yield* getItem(stopped.itemId)).status, "needs-you");
        const steps = trace.records.filter((record) => record.name === "VibeScheduler.stepItem");
        assert.deepStrictEqual(
          steps.map((record) => [
            record.attributes.itemId,
            record.exit._tag,
            record.durationMs,
            record.attributes[POLL_CHANGED_ATTRIBUTE],
          ]),
          [[stopped.itemId, "Success", 0, true]],
        );
        const passes = trace.records.filter((record) => record.name === "VibeScheduler.drain");
        assert.lengthOf(passes, 1);
      }),
    ),
  );

  it.effect("still writes a quick step whose only act is a command the board sends", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const { itemId, workerThreadId } = yield* startRunningItem(world, "working");
        const trace = yield* recordTraces(world);
        const step = Effect.withSpan("VibeScheduler.stepItem");
        yield* trace.traced(getItem(itemId).pipe(step));
        assert.deepStrictEqual(trace.records, []);
        yield* trace.traced(boards.clearThreadWorktreePath(workerThreadId).pipe(step));
        assert.deepStrictEqual(
          trace.records.map((record) => [record.name, record.attributes[POLL_CHANGED_ATTRIBUTE]]),
          [["VibeScheduler.stepItem", true]],
        );
      }),
    ),
  );

  it.effect("notices during a release audit that the checkout belongs to another repository", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        yield* boards.updateBoard({
          projectId,
          autoReleaseReview: true,
          releaseApproval: "manual",
        });
        const { itemId, worktreePath } = yield* startRunningItem(world, "merging");
        yield* boards.acceptItem({ itemId, shipImmediately: true });
        yield* poll(3);
        const audited = yield* getItem(itemId);
        assert.ok(audited.releaseThreadId && audited.releasePromptMessageId);
        yield* keepRunning(world, audited.releaseThreadId, audited.releasePromptMessageId);
        yield* poll(5);
        assert.strictEqual((yield* getItem(itemId)).status, "merging");
        const other = NodePath.join(NodePath.dirname(world.workspaceRoot), "other");
        makeRepository(other);
        NodeFS.writeFileSync(
          NodePath.join(worktreePath, ".git"),
          `gitdir: ${NodePath.join(other, ".git")}\n`,
        );
        yield* poll(1);
        const stopped = yield* getItem(itemId);
        assert.strictEqual(stopped.status, "needs-you");
        assert.include(stopped.attention?.message, "worktree could not be verified");
      }),
    ),
  );

  it.effect("asks Git again as soon as the branch a waiting item starts from moves", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        yield* boards.updateBoard({ projectId, maxConcurrentAgents: 1 });
        yield* startRunningItem(world, "working");
        yield* boards.createItem({ projectId, title: "queued", description: "" });
        const trace = yield* recordTraces(world);
        const measured = () => trace.gitRuns.filter((args) => args.at(-1) === "main^{tree}").length;
        yield* poll(10);
        trace.reset();
        yield* poll(10);
        assert.strictEqual(measured(), 0);
        const moved = runGit(world.workspaceRoot, ["commit", "-q", "--allow-empty", "-m", "More"]);
        assert.strictEqual(moved.exitCode, 0, moved.stderr);
        yield* poll(10);
        assert.strictEqual(measured(), 1);
      }),
    ),
  );
});
