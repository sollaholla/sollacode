// @effect-diagnostics nodeBuiltinImport:off - The restart tests keep their database in a temp directory.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { IsoDateTime, MessageId, ThreadId, type VibeItemId } from "@t3tools/contracts";
import { VIBE_BUILDER_NUDGED_LEAD } from "@t3tools/shared/vibeAttention";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { VibeStore } from "../persistence/Services/VibeStore.ts";
import { VIBE_PROMPT_START_STALL_MS, VibeBoards } from "./VibeBoards.ts";
import {
  VIBE_NO_SUBMIT_GRACE_MS,
  VIBE_RESTART_RESUME_GRACE_MS,
  VIBE_TURN_ERROR_GRACE_MS,
  VibeScheduler,
  make as makeScheduler,
} from "./VibeScheduler.ts";
import {
  type World,
  decodeInspectionRevision,
  drainSettled,
  encodeUnknownJson,
  getItem,
  handInAndOpenReview,
  lastTurnStart,
  makeLayer,
  model,
  newWorld,
  projectId,
  recordEvent,
  setUp,
  settleTurn,
  startItem,
  turnStarts,
  useUpNudges,
} from "./VibeScheduler.test-fixture.ts";

type Settle = Parameters<typeof settleTurn>[1];

const NUDGE = "this work has not been handed in";
const NO_HAND_IN = "The agent stopped without handing the work in for review.";
const LONGEST_GRACE_MS = Math.max(VIBE_NO_SUBMIT_GRACE_MS, VIBE_TURN_ERROR_GRACE_MS);

/** Ends the Builder's current turn, without waiting out any grace. */
const endTurn = (
  world: World,
  itemId: VibeItemId,
  turn: Omit<Settle, "threadId" | "messageId"> = { state: "completed", reply: "Tests are next." },
) =>
  Effect.gen(function* () {
    const item = yield* getItem(itemId);
    assert.ok(item.workerThreadId && item.promptMessageId);
    const ended = { threadId: item.workerThreadId, messageId: item.promptMessageId };
    yield* settleTurn(world, { ...ended, ...turn });
    return ended;
  });

/** Lets the loop see a settled turn and waits until it may act on it. */
const afterGrace = (graceMs = LONGEST_GRACE_MS) =>
  Effect.gen(function* () {
    yield* drainSettled;
    yield* TestClock.adjust(Duration.millis(graceMs));
    yield* (yield* VibeScheduler).drain;
  });

const stopAgain = (world: World, itemId: VibeItemId, turn?: Parameters<typeof endTurn>[2]) =>
  endTurn(world, itemId, turn).pipe(Effect.andThen(afterGrace()));

const nudgeNotes = (itemId: VibeItemId) =>
  Effect.gen(function* () {
    const notes = yield* (yield* VibeStore).listItemNotes(itemId, 100);
    return notes.map(({ text }) => text).filter((text) => text.startsWith("Nudged the Builder"));
  });

const nudgesSent = (world: World) =>
  turnStarts(world).filter(({ message }) => message.text.includes(NUDGE));

/** The item works on after its latest nudge, and nobody was asked anything. */
const assertNudged = (world: World, itemId: VibeItemId, count: number, why: string) =>
  Effect.gen(function* () {
    const item = yield* getItem(itemId);
    assert.strictEqual(item.status, "working");
    assert.isNull(item.attention);
    assert.lengthOf(yield* (yield* VibeStore).attentionItems(), 0);
    assert.strictEqual(item.builderNudges, count);
    const sent = nudgesSent(world);
    assert.lengthOf(sent, count);
    assert.strictEqual(new Set(sent.map(({ message }) => message.messageId)).size, count);
    assert.isTrue(sent.every(({ threadId }) => threadId === item.workerThreadId));
    assert.include(
      yield* nudgeNotes(itemId),
      `Nudged the Builder to carry on (${count} of 2): ${why}.`,
    );
    assert.lengthOf(yield* nudgeNotes(itemId), count);
  });

/** The item waits for the owner as it always did, and its Builder was told nothing. */
const assertNotNudged = (world: World, itemId: VibeItemId, kind: string) =>
  Effect.gen(function* () {
    const item = yield* getItem(itemId);
    assert.strictEqual(item.status, "needs-you");
    assert.strictEqual(item.attention?.kind, kind);
    assert.notInclude(item.attention?.message, VIBE_BUILDER_NUDGED_LEAD);
    assert.lengthOf(nudgesSent(world), 0);
    assert.lengthOf(yield* nudgeNotes(itemId), 0);
    return item;
  });

const scenario = <A, E, R>(test: (world: World) => Effect.Effect<A, E, R>) => {
  const world = newWorld();
  return setUp.pipe(Effect.andThen(test(world)), Effect.provide(makeLayer(world)));
};

describe("a Builder that stops without handing in", () => {
  it.effect("is told to carry on, and what it then hands in is reviewed", () =>
    scenario((world) =>
      Effect.gen(function* () {
        const { itemId } = yield* startItem(world);
        yield* endTurn(world, itemId);
        yield* drainSettled;
        assert.lengthOf(turnStarts(world), 1, "within the grace");
        yield* afterGrace();
        yield* assertNudged(world, itemId, 1, "it stopped without handing in");
        const nudge = lastTurnStart(world).message.text;
        for (const way of ["vibe_submit_work", "vibe_merge_wait", "question tool"])
          assert.include(nudge, way);

        yield* handInAndOpenReview(world, itemId);
        const reviewing = yield* getItem(itemId);
        assert.strictEqual(reviewing.status, "reviewing");
        assert.isUndefined(reviewing.builderNudges, "a hand-in ends the streak");
      }),
    ),
  );

  it.effect("goes to the owner after two nudges, and Retry starts the count again", () =>
    scenario((world) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const { itemId } = yield* startItem(world);
        yield* stopAgain(world, itemId);
        yield* stopAgain(world, itemId);
        yield* assertNudged(world, itemId, 2, "it stopped without handing in");

        yield* stopAgain(world, itemId);
        const asked = yield* getItem(itemId);
        assert.strictEqual(asked.status, "needs-you");
        assert.strictEqual(asked.attention?.kind, "no-submit");
        assert.strictEqual(asked.attention?.message, `${VIBE_BUILDER_NUDGED_LEAD} ${NO_HAND_IN}`);
        yield* afterGrace(60 * 60_000);
        assert.strictEqual((yield* getItem(itemId)).status, "needs-you");
        assert.lengthOf(turnStarts(world), 3);

        yield* boards.retryItem(itemId, "front");
        yield* drainSettled;
        const retried = yield* getItem(itemId);
        assert.strictEqual(retried.status, "working");
        assert.isUndefined(retried.builderNudges);
        assert.lengthOf(turnStarts(world), 4);
        yield* stopAgain(world, itemId);
        assert.strictEqual((yield* getItem(itemId)).builderNudges, 1);
        assert.lengthOf(nudgesSent(world), 3);
      }),
    ),
  );

  const otherModel = { ...model, model: "mock-model-2" };
  for (const [label, act] of [
    [
      "steers the ticket",
      (itemId: VibeItemId, world: World) =>
        Effect.gen(function* () {
          yield* TestClock.adjust(Duration.seconds(5));
          yield* (yield* VibeBoards).steerItem({ itemId, message: "Go on." });
          // The ticket is back at work once the steered turn runs.
          world.liveBackgroundTaskThread = (yield* getItem(itemId)).workerThreadId!;
          yield* (yield* VibeScheduler).drain;
        }),
    ],
    [
      "picks another Builder model for the ticket",
      (itemId: VibeItemId) =>
        Effect.flatMap(VibeBoards, (boards) =>
          boards.updateItem({ itemId, builderModelSelection: otherModel }),
        ),
    ],
    [
      "picks another Builder model for the board",
      () =>
        Effect.flatMap(VibeBoards, (boards) =>
          boards.updateBoard({ projectId, modelSelection: otherModel }),
        ),
    ],
    [
      "picked another Builder model while the ticket could not go on",
      (itemId: VibeItemId) =>
        Effect.gen(function* () {
          yield* (yield* VibeStore).saveItem({
            ...(yield* getItem(itemId)),
            builderModelSelection: otherModel,
          });
          yield* (yield* VibeScheduler).drain;
        }),
    ],
  ] as const) {
    it.effect(`starts the count again once the owner ${label}`, () =>
      scenario((world) =>
        Effect.gen(function* () {
          const { itemId } = yield* startItem(world);
          yield* useUpNudges(itemId);
          yield* stopAgain(world, itemId, { state: "error", lastError: null });
          const waiting = yield* getItem(itemId);
          assert.strictEqual(waiting.status, "needs-you");
          assert.strictEqual(waiting.builderNudges, 2);
          yield* act(itemId, world);
          const sentOn = yield* getItem(itemId);
          assert.notStrictEqual(sentOn.status, "needs-you");
          assert.isUndefined(sentOn.builderNudges);
        }),
      ),
    );
  }

  it.effect("starts the count again when the owner steers it right after it stopped", () =>
    scenario((world) =>
      Effect.gen(function* () {
        const { itemId } = yield* startItem(world);
        yield* useUpNudges(itemId);
        yield* endTurn(world, itemId);
        yield* drainSettled;
        yield* (yield* VibeBoards).steerItem({ itemId, message: "Go on." });
        const steered = yield* getItem(itemId);
        assert.strictEqual(steered.status, "working");
        assert.isUndefined(steered.builderNudges);
      }),
    ),
  );

  it.effect("starts the count again once the owner wrote in the chat of the waiting ticket", () =>
    scenario((world) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const scheduler = yield* VibeScheduler;
        const { itemId, workerThreadId } = yield* startItem(world);
        assert.ok(workerThreadId);
        const work = (from: "owner" | "nobody") =>
          Effect.gen(function* () {
            yield* useUpNudges(itemId);
            yield* stopAgain(world, itemId);
            assert.strictEqual((yield* getItem(itemId)).status, "needs-you");
            yield* TestClock.adjust(Duration.seconds(5));
            const now = DateTime.formatIso(yield* DateTime.now);
            if (from === "owner") {
              yield* sql`INSERT INTO projection_thread_messages
                (message_id, thread_id, role, text, is_streaming, created_at, updated_at)
                VALUES ('from-the-owner', ${workerThreadId}, 'user', 'Go on.', 0, ${now}, ${now})`;
            }
            world.liveBackgroundTaskThread = workerThreadId;
            yield* scheduler.drain;
            world.liveBackgroundTaskThread = undefined;
            const resumed = yield* getItem(itemId);
            assert.strictEqual(resumed.status, "working");
            return resumed.builderNudges;
          });
        assert.strictEqual(yield* work("nobody"), 2, "work that goes on by itself is no retry");
        yield* sql`DELETE FROM projection_turns WHERE thread_id = ${workerThreadId}`;
        yield* sql`DELETE FROM projection_thread_messages WHERE thread_id = ${workerThreadId}`;
        assert.isUndefined(yield* work("owner"));
      }),
    ),
  );

  it.effect("counts the first nudge of a ticket whose earlier hand-in was never graded", () =>
    scenario((world) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const { itemId, workerThreadId } = yield* startItem(world);
        assert.ok(workerThreadId);
        const review = yield* handInAndOpenReview(world, itemId);
        assert.ok(review.reviewerThreadId && review.promptMessageId);
        yield* settleTurn(world, {
          threadId: review.reviewerThreadId,
          messageId: review.promptMessageId,
          state: "error",
          lastError: "You've hit your weekly limit · resets Dec 5",
        });
        yield* afterGrace();
        const waiting = yield* getItem(itemId);
        assert.strictEqual(waiting.attention?.kind, "usage-limit");
        assert.isNotNull(waiting.submittedAt);

        yield* TestClock.adjust(Duration.seconds(5));
        const now = DateTime.formatIso(yield* DateTime.now);
        const messageId = "from-the-owner";
        yield* sql`INSERT INTO projection_thread_messages
          (message_id, thread_id, role, text, is_streaming, created_at, updated_at)
          VALUES (${messageId}, ${workerThreadId}, 'user', 'Fix the title too.', 0, ${now}, ${now})`;
        world.liveBackgroundTaskThread = workerThreadId;
        yield* (yield* VibeScheduler).drain;
        world.liveBackgroundTaskThread = undefined;
        assert.strictEqual((yield* getItem(itemId)).status, "working");

        yield* settleTurn(world, {
          threadId: workerThreadId,
          messageId,
          state: "completed",
          reply: "The title is next.",
        });
        yield* afterGrace();
        yield* assertNudged(world, itemId, 1, "it stopped without handing in");
        const nudged = yield* getItem(itemId);
        assert.isNull(nudged.submittedAt);
        assert.isNull(nudged.submittedSummary, "the old hand-in no longer describes this work");
        yield* stopAgain(world, itemId);
        yield* assertNudged(world, itemId, 2, "it stopped without handing in");
        yield* stopAgain(world, itemId);
        const asked = yield* getItem(itemId);
        assert.strictEqual(asked.status, "needs-you");
        assert.strictEqual(asked.attention?.message, `${VIBE_BUILDER_NUDGED_LEAD} ${NO_HAND_IN}`);
        assert.lengthOf(nudgesSent(world), 2);
      }),
    ),
  );
});

describe("a Builder whose turn failed", () => {
  for (const [label, lastError] of [
    ["without a reason", null],
    ["because its provider was overloaded", "API error: 503 overloaded"],
    ["because its provider process ended", "The provider session ended unexpectedly."],
  ] as const) {
    it.effect(`${label} is told to carry on`, () =>
      scenario((world) =>
        Effect.gen(function* () {
          const { itemId } = yield* startItem(world);
          yield* endTurn(world, itemId, { state: "error", lastError });
          yield* afterGrace(VIBE_TURN_ERROR_GRACE_MS / 2);
          assert.lengthOf(turnStarts(world), 1, "the provider's own retries come first");
          yield* afterGrace();
          yield* assertNudged(world, itemId, 1, "its turn ended in an error");
        }),
      ),
    );
  }

  for (const [label, lastError] of [
    ["a sign-in", "Failed to authenticate: OAuth session expired and could not be refreshed"],
    ["a missing model", "API Error: 404 model: mock-model does not exist"],
    ["a refused request", 'API Error: 400 {"type":"invalid_request_error","message":"Bad image"}'],
    ["a full drive", "ENOSPC: no space left on device"],
  ] as const) {
    it.effect(`by ${label} goes to the owner`, () =>
      scenario((world) =>
        Effect.gen(function* () {
          const { itemId } = yield* startItem(world);
          yield* stopAgain(world, itemId, { state: "error", lastError });
          const item = yield* assertNotNudged(world, itemId, "turn-failed");
          assert.strictEqual(item.attention?.message, lastError);
        }),
      ),
    );
  }

  it.effect("stays with the owner once its nudges are used up", () =>
    scenario((world) =>
      Effect.gen(function* () {
        const { itemId } = yield* startItem(world);
        yield* useUpNudges(itemId);
        const { threadId, messageId } = yield* endTurn(world, itemId, {
          state: "error",
          lastError: "API error: 503 overloaded",
        });
        // The records that let Vibe bring a failed Builder back by itself.
        yield* recordEvent(threadId, 1, "thread.turn-start-requested", { messageId });
        yield* settleTurn(world, {
          threadId,
          messageId: `startup-auto-resume-message:${threadId}:turn-${messageId}`,
          state: "error",
          lastError: "API error: 503 overloaded",
        });
        yield* afterGrace();
        const asked = yield* getItem(itemId);
        assert.strictEqual(asked.attention?.kind, "turn-failed");
        assert.strictEqual(
          asked.attention?.message,
          `${VIBE_BUILDER_NUDGED_LEAD} API error: 503 overloaded`,
        );
        yield* afterGrace(5 * 60_000);
        assert.strictEqual((yield* getItem(itemId)).status, "needs-you");
        assert.lengthOf(turnStarts(world), 1);
      }),
    ),
  );
});

describe("a Builder whose turn was cut off", () => {
  it.effect("by a provider that went quiet is told to carry on", () =>
    scenario((world) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const { itemId } = yield* startItem(world);
        const { threadId, messageId } = yield* endTurn(world, itemId, { state: "interrupted" });
        yield* recordEvent(threadId, 1, "thread.turn-start-requested", { messageId });
        yield* sql`INSERT INTO projection_thread_activities
          (activity_id, thread_id, turn_id, kind, tone, summary, payload_json, created_at)
          VALUES ('restart', ${threadId}, ${`turn-${messageId}`}, 'provider.silence.restart', 'info',
            'Restarted', ${yield* encodeUnknownJson({ silentForMs: 900_000 })},
            ${DateTime.formatIso(yield* DateTime.now)})`;
        yield* drainSettled;
        assert.lengthOf(turnStarts(world), 1, "Solla's own resume comes first");
        yield* afterGrace(VIBE_RESTART_RESUME_GRACE_MS);
        yield* assertNudged(world, itemId, 1, "its provider went quiet and did not come back");
      }),
    ),
  );

  it.effect("by nobody on record is told to carry on", () =>
    scenario((world) =>
      Effect.gen(function* () {
        const { itemId } = yield* startItem(world);
        const { threadId, messageId } = yield* endTurn(world, itemId, { state: "interrupted" });
        yield* recordEvent(threadId, 1, "thread.turn-start-requested", { messageId });
        yield* afterGrace(VIBE_RESTART_RESUME_GRACE_MS);
        yield* assertNudged(world, itemId, 1, "its turn was cut off");
      }),
    ),
  );

  it.effect("goes to the owner when nothing says who ended it", () =>
    scenario((world) =>
      Effect.gen(function* () {
        const { itemId } = yield* startItem(world);
        yield* stopAgain(world, itemId, { state: "interrupted" });
        yield* assertNotNudged(world, itemId, "stopped");
      }),
    ),
  );
});

describe("a Builder that a person stopped", () => {
  for (const state of ["completed", "error"] as const) {
    it.effect(`is left alone when its turn then reads as ${state}`, () =>
      scenario((world) =>
        Effect.gen(function* () {
          const { itemId } = yield* startItem(world);
          const { threadId, messageId } = yield* endTurn(world, itemId, { state, lastError: null });
          yield* recordEvent(threadId, 1, "thread.turn-interrupt-requested", {
            turnId: `turn-${messageId}`,
          });
          yield* afterGrace();
          yield* assertNotNudged(world, itemId, state === "error" ? "turn-failed" : "no-submit");
        }),
      ),
    );
  }

  it.effect("goes back to the queue when its turn reads as interrupted", () =>
    scenario((world) =>
      Effect.gen(function* () {
        const { itemId } = yield* startItem(world);
        const { threadId, messageId } = yield* endTurn(world, itemId, { state: "interrupted" });
        yield* recordEvent(threadId, 1, "thread.turn-start-requested", { messageId });
        yield* recordEvent(threadId, 2, "thread.turn-interrupt-requested");
        yield* afterGrace();
        assert.isNull((yield* getItem(itemId)).attention);
        assert.lengthOf(nudgesSent(world), 0);
        assert.lengthOf(yield* nudgeNotes(itemId), 0);
      }),
    ),
  );
});

describe("a Builder out of usage", () => {
  const WEEKLY = "You've hit your weekly limit · resets Dec 5 · out of usage credits";
  for (const [label, turn] of [
    ["as an error", { state: "error", lastError: WEEKLY }],
    ["as its last reply", { state: "completed", reply: WEEKLY }],
    ["as the error of a chat that ended its turn", { state: "incomplete", lastError: WEEKLY }],
  ] as const) {
    it.effect(`goes to the owner on the same model when the limit comes ${label}`, () =>
      scenario((world) =>
        Effect.gen(function* () {
          const { itemId, builderModelSelection } = yield* startItem(world);
          // An incomplete turn is resumed first, which is no nudge.
          for (let round = 0; round < 3; round += 1) {
            if ((yield* getItem(itemId)).status === "working")
              yield* stopAgain(world, itemId, turn);
          }
          const item = yield* assertNotNudged(world, itemId, "usage-limit");
          assert.include(item.attention?.message, WEEKLY);
          assert.deepStrictEqual(item.builderModelSelection, builderModelSelection);
          assert.isFalse(world.commands.some(({ type }) => type === "thread.meta.update"));
        }),
      ),
    );
  }
});

describe("a restart of Solla", () => {
  /** Runs `test` on a database on disk, so a second scheduler starts from what the first saved. */
  const onDisk = <A, E, R>(test: (world: World) => Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-nudge-"))),
      (dir) => {
        const world = newWorld();
        const layer = makeLayer(world, { databasePath: NodePath.join(dir, "board.sqlite") });
        return setUp.pipe(Effect.andThen(test(world)), Effect.provide(layer));
      },
      (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
    );
  const restart = Effect.map(makeScheduler, (scheduler) =>
    Effect.provideService(VibeScheduler, scheduler),
  );

  it.effect("sends no second nudge and keeps the limit", () =>
    onDisk((world) =>
      Effect.gen(function* () {
        const { itemId } = yield* startItem(world);
        yield* stopAgain(world, itemId);
        yield* assertNudged(world, itemId, 1, "it stopped without handing in");

        const second = yield* restart;
        yield* afterGrace(VIBE_NO_SUBMIT_GRACE_MS).pipe(second);
        yield* assertNudged(world, itemId, 1, "it stopped without handing in");
        yield* stopAgain(world, itemId).pipe(second);
        yield* assertNudged(world, itemId, 2, "it stopped without handing in");

        const third = yield* restart;
        yield* stopAgain(world, itemId).pipe(third);
        assert.strictEqual((yield* getItem(itemId)).status, "needs-you");
        assert.lengthOf(nudgesSent(world), 2);
      }),
    ),
  );

  it.effect("sends a nudge once that was counted but not sent yet", () =>
    onDisk((world) =>
      Effect.gen(function* () {
        const store = yield* VibeStore;
        const { itemId } = yield* startItem(world);
        yield* stopAgain(world, itemId);
        const { message } = lastTurnStart(world);
        const nudged = yield* getItem(itemId);
        // As the database reads between counting the nudge and handing it to the chat.
        world.commands.splice(world.commands.indexOf(lastTurnStart(world)), 1);
        yield* store.saveItem({
          ...nudged,
          promptSeq: nudged.promptSeq - 1,
          promptMessageId: null,
          promptDispatchedAt: null,
        });

        yield* drainSettled.pipe(yield* restart);
        yield* assertNudged(world, itemId, 1, "it stopped without handing in");
        assert.strictEqual(lastTurnStart(world).message.messageId, message.messageId);
      }),
    ),
  );

  it.effect("sends the same nudge again when it never reached the chat", () =>
    onDisk((world) =>
      Effect.gen(function* () {
        const { itemId } = yield* startItem(world);
        const lost: Array<string> = [];
        world.failTurnStart = ({ message }) => {
          lost.push(message.messageId);
          return "Solla is shutting down.";
        };
        yield* stopAgain(world, itemId);
        assert.lengthOf(lost, 1);
        delete world.failTurnStart;

        yield* afterGrace(VIBE_PROMPT_START_STALL_MS).pipe(yield* restart);
        const item = yield* getItem(itemId);
        assert.strictEqual(item.builderNudges, 1);
        assert.lengthOf(yield* nudgeNotes(itemId), 1);
        assert.strictEqual(lastTurnStart(world).message.messageId, lost[0]);
        assert.isTrue(nudgesSent(world).every(({ message }) => message.messageId === lost[0]));
      }),
    ),
  );
});

describe("a Builder that must not be nudged", () => {
  it.effect("on a board that starts nothing by itself", () =>
    scenario((world) =>
      Effect.gen(function* () {
        const { itemId } = yield* startItem(world);
        yield* (yield* VibeBoards).updateBoard({ projectId, autoDequeue: false });
        yield* stopAgain(world, itemId);
        const item = yield* assertNotNudged(world, itemId, "no-submit");
        assert.strictEqual(item.attention?.message, NO_HAND_IN);
      }),
    ),
  );

  it.effect("on a paused board", () =>
    scenario((world) =>
      Effect.gen(function* () {
        const { itemId } = yield* startItem(world);
        yield* endTurn(world, itemId);
        yield* (yield* VibeBoards).updateBoard({ projectId, status: "paused" });
        yield* afterGrace();
        assert.lengthOf(turnStarts(world), 1);
        assert.lengthOf(yield* nudgeNotes(itemId), 0);
        assert.isUndefined((yield* getItem(itemId)).builderNudges);
      }),
    ),
  );

  it.effect("while the owner has its question open", () =>
    scenario((world) =>
      Effect.gen(function* () {
        const { itemId } = yield* startItem(world);
        const { threadId } = yield* endTurn(world, itemId);
        const shell = world.shells.get(threadId);
        assert.ok(shell);
        world.shells.set(threadId, { ...shell, hasPendingUserInput: true });
        yield* afterGrace();
        assert.strictEqual((yield* getItem(itemId)).status, "working");
        assert.lengthOf(turnStarts(world), 1);
      }),
    ),
  );

  it.effect("when it is stuck on a blocked check it was already asked about", () =>
    scenario((world) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const { itemId, workerThreadId } = yield* startItem(world);
        assert.ok(workerThreadId);
        const status = yield* boards.reportProgress({
          threadId: workerThreadId,
          text: "Read inspection",
          inspection: { action: "status" },
        });
        assert.ok(status);
        yield* boards.reportProgress({
          threadId: workerThreadId,
          text: "Translation service blocked",
          inspection: {
            action: "record",
            revision: decodeInspectionRevision(status).revision,
            checks: [
              {
                criterion: "C1",
                kind: "behavior",
                status: "blocked",
                expected: "The selected locale persists",
                risk: "The menu resets to English",
                steps: "Reload the translated menu",
                observed: "The locale service requires owner access",
                artifact: "preferences.log:5",
                ask: "Give this computer access to the translation service.",
              },
            ],
          },
        });
        yield* stopAgain(world, itemId);
        yield* drainSettled;
        assert.include(lastTurnStart(world).message.text, "You stopped with a blocked check: C1.");
        yield* stopAgain(world, itemId);
        yield* assertNotNudged(world, itemId, "no-submit");
        assert.lengthOf(turnStarts(world), 2);
      }),
    ),
  );

  it.effect("when messages that came while it waited send it back anyway", () =>
    scenario((world) =>
      Effect.gen(function* () {
        const { itemId } = yield* startItem(world);
        yield* (yield* VibeStore).holdMessage({
          messageId: MessageId.make("held-1"),
          itemId,
          senderThreadId: ThreadId.make("chat-results"),
          senderTitle: "Test results",
          text: "All ten passed.",
          waitedFor: "Test results",
          createdAt: IsoDateTime.make(DateTime.formatIso(yield* DateTime.now)),
        });
        yield* endTurn(world, itemId);
        yield* drainSettled;
        yield* drainSettled;
        assert.lengthOf(turnStarts(world), 2);
        assert.include(lastTurnStart(world).message.text, "All ten passed.");
        assert.lengthOf(nudgesSent(world), 0);
        assert.lengthOf(yield* nudgeNotes(itemId), 0);
      }),
    ),
  );

  it.effect("when it set a wait", () =>
    scenario((world) =>
      Effect.gen(function* () {
        const { itemId, workerThreadId } = yield* startItem(world);
        assert.ok(workerThreadId);
        yield* (yield* VibeBoards).requestWait({
          threadId: workerThreadId,
          request: {
            target: { kind: "time", at: "2026-06-01T18:00:00.000Z" },
            sentence: "The translations are delivered this evening.",
          },
        });
        yield* stopAgain(world, itemId);
        assert.strictEqual((yield* getItem(itemId)).status, "waiting-merge");
        assert.lengthOf(turnStarts(world), 1);
        assert.lengthOf(yield* nudgeNotes(itemId), 0);
      }),
    ),
  );
});
