// @effect-diagnostics nodeBuiltinImport:off - Adds a file to the throwaway repository the fixture builds.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import {
  IsoDateTime,
  NonNegativeInt,
  ProviderInstanceId,
  type ModelSelection,
  type ServerProvider,
  type VibeItemId,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { VibeStore } from "../persistence/Services/VibeStore.ts";
import { switchTargetRefusal } from "./usagePauses.ts";
import { VibeBoards } from "./VibeBoards.ts";
import { appendQueuedSteeringNote } from "./vibePrompts.ts";
import { VibeScheduler } from "./VibeScheduler.ts";
import {
  type World,
  deployRecoveryFixture,
  drainSettled,
  exhaustBuilder,
  getItem,
  gitOutput,
  gradeAndSettle,
  handInAndOpenReview,
  model,
  passingGrades,
  projectId,
  setUp,
  settleTurn,
  startItem,
  turnStarts,
  withReviewerEditRepo,
} from "./VibeScheduler.test-fixture.ts";

const LIMIT = "You've hit your usage limit. Resets at 5pm.";

const selection = (instanceId: string, slug: string): ModelSelection => ({
  instanceId: ProviderInstanceId.make(instanceId),
  model: slug,
});
const other = selection("provider-b", "other-model");

const drain = Effect.flatMap(VibeScheduler, (scheduler) => scheduler.drain);

const setBoard = (patch: Omit<Parameters<VibeBoards["Service"]["updateBoard"]>[0], "projectId">) =>
  Effect.flatMap(VibeBoards, (boards) => boards.updateBoard({ projectId, ...patch }));
const setSlots = (count: number) => setBoard({ maxConcurrentAgents: NonNegativeInt.make(count) });

const statusOf = (itemId: VibeItemId) => Effect.map(getItem(itemId), (item) => item.status);

const boardOf = Effect.gen(function* () {
  return (yield* (yield* VibeBoards).snapshot(projectId)).board;
});

/** The ticket as clients see it. */
const cardOf = (itemId: VibeItemId) =>
  Effect.gen(function* () {
    const { items } = yield* (yield* VibeBoards).snapshot(projectId);
    return items.find((item) => item.itemId === itemId)!;
  });

const outOfUsage = (world: World, threadId: string | null, messageId: string | null) =>
  Effect.gen(function* () {
    assert.ok(threadId && messageId);
    yield* settleTurn(world, {
      threadId: threadId as never,
      messageId,
      state: "error",
      lastError: LIMIT,
    });
    yield* drainSettled;
  });

/** A ticket whose Builder ran out of usage in its first turn. */
const pausedBuilder = (world: World, title: string) =>
  Effect.gen(function* () {
    const { itemId } = yield* startItem(world, title);
    const item = yield* getItem(itemId);
    yield* outOfUsage(world, item.workerThreadId, item.promptMessageId);
    const paused = yield* getItem(itemId);
    assert.strictEqual(paused.attention?.kind, "usage-limit");
    return paused;
  });

const switchTo = (itemId: VibeItemId, modelSelection: ModelSelection) =>
  Effect.gen(function* () {
    const { attention } = yield* getItem(itemId);
    return yield* (yield* VibeBoards).switchPausedModel({
      itemId,
      attentionAt: attention!.at,
      modelSelection,
    });
  });

const lastTurnOn = (world: World, threadId: string | null) =>
  turnStarts(world).findLast((turn) => turn.threadId === threadId)!;

describe("switching the model of a usage-paused ticket", () => {
  it.effect("resumes the ticket the owner switched while another stays paused", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        const first = yield* startItem(world, "First");
        const second = yield* startItem(world, "Second");
        for (const item of [first, second]) {
          yield* outOfUsage(world, item.workerThreadId, item.promptMessageId);
        }
        const { usagePause } = yield* cardOf(first.itemId);
        assert.deepStrictEqual(usagePause, { role: "builder", ...model });

        yield* switchTo(first.itemId, other);
        yield* drain;
        yield* drain;

        const resumed = yield* getItem(first.itemId);
        assert.strictEqual(resumed.status, "working");
        assert.deepStrictEqual(resumed.builderModelSelection, other);
        assert.deepStrictEqual(lastTurnOn(world, first.workerThreadId).modelSelection, other);
        assert.isUndefined((yield* cardOf(first.itemId)).usagePause);

        // Neither the other ticket nor the board changed.
        const untouched = yield* getItem(second.itemId);
        assert.strictEqual(untouched.status, "needs-you");
        assert.isNull(untouched.builderModelSelection ?? null);
        assert.isNull((yield* boardOf).modelSelection);
      }),
    ),
  );

  it.effect("holds back only the tickets that would run into the same limit", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        yield* setSlots(4);
        const paused = yield* pausedBuilder(world, "Out of usage");
        const boards = yield* VibeBoards;
        const queue = (title: string, builderModelSelection: ModelSelection | null) =>
          boards.createItem({
            projectId,
            title,
            description: "Edit the page.",
            builderModelSelection,
          });
        const same = yield* queue("Same account and model", null);
        const sibling = yield* queue(
          "Another model on it",
          selection("mock-provider", "small-model"),
        );
        const elsewhere = yield* queue("Another account", other);
        yield* drain;
        yield* drain;

        assert.strictEqual(yield* statusOf(same.itemId), "queued");
        assert.strictEqual((yield* cardOf(same.itemId)).usageHeldBy, paused.itemId);
        assert.strictEqual(yield* statusOf(sibling.itemId), "working");
        assert.strictEqual(yield* statusOf(elsewhere.itemId), "working");

        yield* switchTo(paused.itemId, other);
        yield* drain;
        yield* drain;
        assert.strictEqual(yield* statusOf(paused.itemId), "working");
        assert.strictEqual(yield* statusOf(same.itemId), "working");
        assert.isUndefined((yield* cardOf(same.itemId)).usageHeldBy);
      }),
    ),
  );

  it.effect("keeps a ticket whose Advisor would run into the limit back too", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        yield* setSlots(3);
        yield* pausedBuilder(world, "Out of usage");
        const boards = yield* VibeBoards;
        const { itemId } = yield* boards.createItem({
          projectId,
          title: "Asks the spent model first",
          description: "Edit the page.",
          builderModelSelection: other,
          advisorModelSelection: model,
        });
        yield* drain;
        assert.strictEqual(yield* statusOf(itemId), "queued");
        yield* boards.updateItem({ itemId, advisorModelSelection: other });
        yield* drain;
        assert.strictEqual(yield* statusOf(itemId), "working");
      }),
    ),
  );

  it.effect("replaces a ticket's own model and leaves the board's settings alone", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const pinned = selection("provider-pinned", "pinned-model");
        yield* setBoard({ modelSelection: model });
        const created = yield* boards.createItem({
          projectId,
          title: "Has its own model",
          description: "[inspection] Inspect the settings page source.",
          builderModelSelection: pinned,
        });
        yield* drain;
        yield* drain;
        const item = yield* getItem(created.itemId);
        yield* outOfUsage(world, item.workerThreadId, item.promptMessageId);

        // The board's setting never applied to it, so changing that does not resume it.
        yield* setBoard({ modelSelection: selection("mock-provider", "board-model") });
        assert.strictEqual(yield* statusOf(item.itemId), "needs-you");

        yield* switchTo(item.itemId, other);
        yield* drain;
        yield* drain;
        const resumed = yield* getItem(item.itemId);
        assert.strictEqual(resumed.status, "working");
        assert.deepStrictEqual(resumed.builderModelSelection, other);
        assert.deepStrictEqual(
          (yield* boardOf).modelSelection,
          selection("mock-provider", "board-model"),
        );
      }),
    ),
  );

  it.effect("asks the Advisor again on the new model before the Builder starts", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        yield* setBoard({ advisorModelSelection: selection("mock-provider", "advisor-model") });
        const { itemId } = yield* startItem(world, "Needs advice");
        const asked = yield* getItem(itemId);
        assert.ok(asked.advisorThreadId);
        yield* outOfUsage(world, asked.advisorThreadId, asked.advisorPromptMessageId);
        assert.strictEqual((yield* cardOf(itemId)).usagePause?.role, "advisor");

        yield* switchTo(itemId, other);
        yield* drain;
        yield* drain;

        const again = yield* getItem(itemId);
        assert.strictEqual(again.status, "working");
        assert.deepStrictEqual(again.advisorModelSelection, other);
        assert.strictEqual(again.advisorThreadId, asked.advisorThreadId);
        // A message the chat already has would be dropped, so this one is new.
        assert.notStrictEqual(again.advisorPromptMessageId, asked.advisorPromptMessageId);
        const turn = lastTurnOn(world, asked.advisorThreadId);
        assert.strictEqual(turn.message.messageId, again.advisorPromptMessageId);
        assert.deepStrictEqual(turn.modelSelection, other);
        assert.isUndefined(lastTurnOn(world, asked.workerThreadId), "the Builder still waits");

        yield* settleTurn(world, {
          threadId: asked.advisorThreadId,
          messageId: again.advisorPromptMessageId!,
          state: "completed",
          reply: "Start with the form.\nAGENT_STOP",
        });
        yield* drainSettled;
        assert.include(
          lastTurnOn(world, asked.workerThreadId).message.text,
          "Start with the form.",
        );
      }),
    ),
  );

  it.effect("restarts the review on the new model without the Builder", () =>
    withReviewerEditRepo((world) =>
      Effect.gen(function* () {
        yield* setUp;
        yield* setBoard({ reviewerModelSelection: selection("mock-provider", "review-model") });
        const { itemId, workerThreadId } = yield* startItem(world, "Needs a review");
        const review = yield* handInAndOpenReview(world, itemId);
        const builderTurns = () =>
          turnStarts(world).filter((turn) => turn.threadId === workerThreadId).length;
        const before = builderTurns();
        yield* outOfUsage(world, review.reviewerThreadId, review.promptMessageId);
        assert.deepStrictEqual((yield* cardOf(itemId)).usagePause, {
          role: "reviewer",
          ...selection("mock-provider", "review-model"),
        });

        yield* switchTo(itemId, other);
        yield* drainSettled; // review starts
        yield* drain; // reviewer chat
        yield* drain; // reviewer prompt

        const reviewing = yield* getItem(itemId);
        assert.strictEqual(reviewing.status, "reviewing");
        assert.deepStrictEqual(reviewing.reviewerModelSelection, other);
        const next = Option.getOrThrow(yield* (yield* VibeStore).latestReview(itemId));
        assert.notStrictEqual(next.reviewId, review.reviewId);
        assert.deepStrictEqual(lastTurnOn(world, next.reviewerThreadId).modelSelection, other);
        assert.strictEqual(builderTurns(), before);
      }),
    ),
  );

  it.effect("restarts the merge check on the ticket's own model and stays on it", () =>
    withReviewerEditRepo((world) =>
      Effect.gen(function* () {
        yield* setUp;
        const { itemId, worktreePath } = yield* startItem(world, "Ready to merge");
        assert.ok(worktreePath);
        NodeFS.writeFileSync(NodePath.join(worktreePath, "feature.txt"), "reviewed work\n");
        const review = yield* handInAndOpenReview(world, itemId);
        // The Merge Agent only checks a merge that has something to combine.
        NodeFS.writeFileSync(NodePath.join(world.workspaceRoot, "main.txt"), "landed\n");
        gitOutput(world.workspaceRoot, "add", "--all");
        gitOutput(world.workspaceRoot, "commit", "--message", "main moved");
        yield* gradeAndSettle(world, review, passingGrades);
        yield* drain;
        yield* drain;
        const auditing = yield* getItem(itemId);
        assert.strictEqual(auditing.status, "merging", auditing.attention?.message);
        yield* outOfUsage(world, auditing.releaseThreadId, auditing.releasePromptMessageId);
        assert.deepStrictEqual((yield* cardOf(itemId)).usagePause, { role: "release", ...model });

        yield* switchTo(itemId, other);
        for (let pass = 0; pass < 4; pass += 1) yield* drain;

        const again = yield* getItem(itemId);
        assert.strictEqual(again.status, "merging", again.attention?.message);
        assert.deepStrictEqual(again.releaseModelSelection, other);
        assert.ok(again.releaseThreadId);
        const merges = turnStarts(world).filter((turn) => turn.threadId === again.releaseThreadId);
        assert.deepStrictEqual(merges.at(-1)?.modelSelection, other);
        assert.deepStrictEqual(world.shells.get(again.releaseThreadId)?.modelSelection, other);
        assert.isNull(yield* Effect.map(boardOf, (board) => board.releaseModelSelection));
      }),
    ),
  );

  it.effect("switches several tickets that paused on different roles, each on its own", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        yield* setSlots(3);
        const builder = yield* startItem(world, "Builder paused");
        const running = yield* startItem(world, "Goes on meanwhile");
        yield* setBoard({ advisorModelSelection: selection("mock-provider", "advisor-model") });
        const advised = yield* getItem((yield* startItem(world, "Advisor paused")).itemId);
        yield* outOfUsage(world, builder.workerThreadId, builder.promptMessageId);
        yield* outOfUsage(world, running.workerThreadId, running.promptMessageId);
        yield* outOfUsage(world, advised.advisorThreadId, advised.advisorPromptMessageId);
        const seen = new Map<VibeItemId, string>();
        for (const { itemId } of [builder, running, advised]) {
          seen.set(itemId, (yield* getItem(itemId)).attention!.at);
        }
        // This one is switched elsewhere before the bulk action reaches it.
        yield* switchTo(running.itemId, selection("provider-c", "third-model"));

        const results = yield* Effect.forEach([advised, running, builder], ({ itemId }) =>
          boards
            .switchPausedModel({
              itemId,
              attentionAt: seen.get(itemId)!,
              modelSelection: other,
            })
            .pipe(Effect.result),
        );
        assert.deepStrictEqual(
          results.map((result) => result._tag === "Success" || result.failure.message),
          [true, "This ticket already went on, so nothing was switched.", true],
        );
        yield* drain;
        yield* drain;
        const [first, second, third] = [
          yield* getItem(builder.itemId),
          yield* getItem(running.itemId),
          yield* getItem(advised.itemId),
        ];
        assert.deepStrictEqual(first.builderModelSelection, other);
        assert.isNull(first.advisorModelSelection ?? null);
        assert.deepStrictEqual(
          second.builderModelSelection,
          selection("provider-c", "third-model"),
        );
        assert.deepStrictEqual(third.advisorModelSelection, other);
        assert.isNull(third.builderModelSelection ?? null);
        assert.deepStrictEqual(
          [first.status, second.status, third.status],
          ["working", "working", "working"],
        );
      }),
    ),
  );

  it.effect("resumes on the same model again when the owner picks that", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        const paused = yield* pausedBuilder(world, "The limit was lifted");
        yield* switchTo(paused.itemId, model);
        yield* drain;
        yield* drain;
        assert.strictEqual(yield* statusOf(paused.itemId), "working");
        assert.deepStrictEqual(lastTurnOn(world, paused.workerThreadId).modelSelection, model);
      }),
    ),
  );

  it.effect("resumes on a board that starts work by hand, and keeps the owner's steering", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        const paused = yield* pausedBuilder(world, "Started by hand");
        yield* setBoard({ autoDequeue: false });
        yield* (yield* VibeStore).saveItem({
          ...paused,
          resumeNote: appendQueuedSteeringNote(null, "Keep the old heading."),
        });
        yield* switchTo(paused.itemId, other);
        yield* drain;
        yield* drain;
        assert.strictEqual(yield* statusOf(paused.itemId), "working");
        assert.include(
          lastTurnOn(world, paused.workerThreadId).message.text,
          "Keep the old heading.",
        );
      }),
    ),
  );

  it.effect("goes on when the Builder was refused before its first turn", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        const { itemId, workerThreadId } = yield* startItem(world, "Refused at the start");
        yield* exhaustBuilder(itemId, `Gave up after 8 failed attempts: ${LIMIT}`);
        assert.strictEqual((yield* cardOf(itemId)).usagePause?.role, "builder");
        yield* setBoard({ autoDequeue: false });

        yield* switchTo(itemId, other);
        yield* drain;
        yield* drain;
        const resumed = yield* getItem(itemId);
        assert.strictEqual(resumed.status, "working", resumed.attention?.message);
        assert.deepStrictEqual(resumed.builderModelSelection, other);
        assert.deepStrictEqual(lastTurnOn(world, workerThreadId).modelSelection, other);
      }),
    ),
  );

  it.effect("refuses and saves nothing when the ticket or its board moved on", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const paused = yield* pausedBuilder(world, "Stays as it was");
        const refusal = (attentionAt = paused.attention!.at) =>
          boards
            .switchPausedModel({ itemId: paused.itemId, attentionAt, modelSelection: other })
            .pipe(
              Effect.flip,
              Effect.map((error) => error.message),
            );

        assert.include(
          yield* refusal(IsoDateTime.make("2026-01-01T00:00:00.000Z")),
          "stopped for another reason since",
        );
        yield* setBoard({ status: "paused" });
        assert.include(yield* refusal(), "This board is paused");
        assert.deepStrictEqual(yield* getItem(paused.itemId), paused);

        yield* setBoard({ status: "running" });
        yield* (yield* VibeStore).saveItem({
          ...paused,
          attention: { ...paused.attention!, kind: "stopped", message: "Stopped by hand." },
        });
        assert.include(yield* refusal(), "stopped for another reason since");
        assert.isNull((yield* getItem(paused.itemId)).builderModelSelection ?? null);
      }),
    ),
  );
});

describe("switchTargetRefusal", () => {
  const provider = {
    instanceId: other.instanceId,
    enabled: true,
    installed: true,
    auth: { status: "authenticated" },
    models: [{ slug: other.model }],
  } as unknown as ServerProvider;

  it("allows a ready account that has the model, also when it may be out of usage", () => {
    assert.isNull(switchTargetRefusal(provider, other));
  });

  it("says why an account or model cannot be used", () => {
    const refusals = [
      switchTargetRefusal(undefined, other),
      switchTargetRefusal({ ...provider, auth: { status: "unauthenticated" } }, other),
      switchTargetRefusal({ ...provider, enabled: false }, other),
      switchTargetRefusal(provider, selection("provider-b", "gone-model")),
    ];
    assert.deepStrictEqual(refusals, [
      "That account is no longer set up on this computer. Pick another one.",
      "That account is signed out on this computer. Sign in to it first, or pick another one.",
      "That account is turned off or not available on this computer. Pick another one.",
      "That account does not have this model. Pick another one.",
    ]);
  });
});
