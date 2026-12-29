import {
  NonNegativeInt,
  ProviderInstanceId,
  type ModelSelection,
  type VibeItemId,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import { VibeStore } from "../persistence/Services/VibeStore.ts";
import { HOST_MEMORY_CACHE_MS } from "./hostMemory.ts";
import { VibeBoards } from "./VibeBoards.ts";
import { VibeScheduler } from "./VibeScheduler.ts";
import {
  type World,
  deployRecoveryFixture,
  drainSettled,
  getItem,
  projectId,
  settleTurn,
  spaceWaitOf,
  startItem,
  submitInspected,
} from "./VibeScheduler.test-fixture.ts";

/** What used to keep the ticket that holds a board from starting, apart from devices. */
describe("VibeScheduler blockers", () => {
  const drain = Effect.flatMap(VibeScheduler, (scheduler) => scheduler.drain);
  const statusOf = (itemId: VibeItemId) => Effect.map(getItem(itemId), (item) => item.status);
  const setSlots = (maxConcurrentAgents: number) =>
    Effect.flatMap(VibeBoards, (boards) =>
      boards.updateBoard({
        projectId,
        maxConcurrentAgents: NonNegativeInt.make(maxConcurrentAgents),
      }),
    );
  const waitCause = Effect.gen(function* () {
    return (yield* (yield* VibeBoards).snapshot(projectId)).blockerWait?.cause;
  });
  const interrupted = (world: World) =>
    world.commands.flatMap((command) =>
      command.type === "thread.turn.interrupt" ? [command.threadId] : [],
    );
  /** Queues a ticket whose merge needs work, which holds the board. */
  const queueBlocker = (builderModelSelection: ModelSelection | null = null) =>
    Effect.gen(function* () {
      const store = yield* VibeStore;
      const { itemId } = yield* (yield* VibeBoards).createItem({
        projectId,
        title: "Merge fix",
        description: "[inspection] Inspect the settings page source.",
      });
      yield* store.saveItem({
        ...(yield* getItem(itemId)),
        builderModelSelection,
        mergePriority: true,
        mergeResolution: {
          source: "release-kickback",
          targetBranch: "main",
          conflictFiles: [],
          reviewedCommit: null,
          detail: "Fix the check.",
          since: DateTime.formatIso(yield* DateTime.now),
        },
      });
      return itemId;
    });

  it.effect(
    "a ticket paused on a usage limit stops the blocker only when both need that account",
    () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const store = yield* VibeStore;
          const paused = yield* startItem(world, "Out of usage");
          yield* store.saveItem({
            ...(yield* getItem(paused.itemId)),
            status: "needs-you",
            attention: {
              kind: "usage-limit",
              message: "Builder paused on a usage limit.",
              at: paused.createdAt,
            },
          });

          // The board's own model runs on the account that is out of usage.
          const itemId = yield* queueBlocker();
          yield* drain;
          assert.strictEqual(yield* statusOf(itemId), "queued");
          assert.deepStrictEqual(yield* waitCause, { kind: "usage-limit", title: "Out of usage" });

          yield* store.saveItem({
            ...(yield* getItem(itemId)),
            builderModelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: "claude-other-account",
            },
          });
          yield* drain;
          assert.strictEqual(yield* statusOf(itemId), "working");
          assert.isUndefined(yield* waitCause);
          assert.strictEqual(yield* statusOf(paused.itemId), "needs-you");
        }),
      ),
  );

  it.effect("takes the place of one running ticket while the computer is short of memory", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        yield* setSlots(4);
        const first = yield* startItem(world, "First");
        yield* TestClock.adjust(Duration.seconds(5));
        const second = yield* startItem(world, "Second");
        world.hostMemory = { freePercent: 5, lowPercent: 25 };
        yield* TestClock.adjust(Duration.millis(HOST_MEMORY_CACHE_MS));

        // Two slots are free, but more work would push the computer into swapping.
        const itemId = yield* queueBlocker();
        yield* drain;
        yield* drain;
        assert.strictEqual(yield* statusOf(itemId), "working");
        assert.isUndefined(yield* spaceWaitOf(itemId));
        assert.strictEqual(yield* statusOf(first.itemId), "working");
        assert.strictEqual(yield* statusOf(second.itemId), "queued");
        assert.deepStrictEqual(interrupted(world), [second.workerThreadId!]);

        // The paused ticket goes on once there is memory again and the hold is over.
        const store = yield* VibeStore;
        yield* store.saveItem({ ...(yield* getItem(itemId)), status: "done" });
        world.hostMemory = { freePercent: 60, lowPercent: 25 };
        yield* TestClock.adjust(Duration.millis(HOST_MEMORY_CACHE_MS));
        yield* drain;
        assert.strictEqual(yield* statusOf(second.itemId), "working");
      }),
    ),
  );

  it.effect("its review takes the place of one running ticket while Windows is out of memory", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        yield* setSlots(3);
        const itemId = yield* queueBlocker();
        yield* drain;
        yield* drain;
        const store = yield* VibeStore;
        // Both started before the hold, so they go on beside it.
        yield* store.saveItem({ ...(yield* getItem(itemId)), mergePriority: false });
        const first = yield* startItem(world, "First");
        yield* TestClock.adjust(Duration.seconds(5));
        const second = yield* startItem(world, "Second");
        yield* store.saveItem({ ...(yield* getItem(itemId)), mergePriority: true });

        const GIB = 1024 ** 3;
        world.hostMemory = {
          freePercent: 60,
          lowPercent: 10,
          commit: { availableBytes: GIB, limitBytes: 80 * GIB },
        };
        yield* TestClock.adjust(Duration.millis(HOST_MEMORY_CACHE_MS));
        const { workerThreadId, promptMessageId } = yield* getItem(itemId);
        assert.ok(workerThreadId && promptMessageId);
        yield* submitInspected({ threadId: workerThreadId, summary: "Built and verified." });
        yield* settleTurn(world, {
          threadId: workerThreadId,
          messageId: promptMessageId,
          state: "completed",
        });
        yield* drainSettled;
        yield* drain;
        assert.strictEqual(yield* statusOf(itemId), "reviewing");
        assert.isUndefined(yield* spaceWaitOf(itemId));
        assert.strictEqual(yield* statusOf(first.itemId), "working");
        assert.strictEqual(yield* statusOf(second.itemId), "queued");
        assert.deepStrictEqual(interrupted(world), [second.workerThreadId!]);
      }),
    ),
  );

  it.effect("starts beside a chat of other work that is still stopping when a slot is free", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const stopping = yield* startItem(world, "Still stopping");
        world.failInterrupts.add(stopping.workerThreadId!);
        const itemId = yield* queueBlocker();
        yield* boards.updateBoard({ projectId, status: "paused" });
        yield* boards.updateBoard({ projectId, status: "running" });
        yield* drain;
        // The board tells its clients that this chat keeps others waiting, not the blocker.
        const board = yield* boards.snapshot(projectId);
        assert.isTrue(board.pendingInterrupts);
        assert.isFalse(board.blockerInterrupts);
        assert.strictEqual(yield* statusOf(itemId), "working");
        assert.strictEqual(yield* statusOf(stopping.itemId), "queued");
      }),
    ),
  );
});
