// @effect-diagnostics nodeBuiltinImport:off - The worktree test builds a throwaway git repository in a temp directory.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import {
  IsoDateTime,
  isVibeDeployThreadId,
  NonNegativeInt,
  MessageId,
  VIBE_MAX_WORKTREE_RESERVE_BYTES,
  VibeHostResourceName,
  VibeReleaseId,
  ProviderInstanceId,
  ThreadId,
  VibeItemId,
  VibeResourceLeaseId,
  VibeReviewId,
  type OrchestrationCommand,
} from "@t3tools/contracts";
import { vi } from "vite-plus/test";
import { driveOf, listSpacePromises } from "./spacePromises.ts";
import { afterEach, assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Logger from "effect/Logger";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { VibeStore, type VibeStoreShape } from "../persistence/Services/VibeStore.ts";
import {
  makeInitialReleaseRecord,
  VIBE_PROMPT_START_STALL_MS,
  VIBE_SCHEDULER_STALL_MS,
  VibeBoards,
} from "./VibeBoards.ts";
import {
  VIBE_MAX_SHARED_RECOVERY_ATTEMPTS,
  VIBE_MAX_PROMPT_RETRIES,
  VIBE_NO_SUBMIT_GRACE_MS,
  VIBE_RESTART_RESUME_GRACE_MS,
  VIBE_SCHEDULER_STALL_CHECK_MS,
  VIBE_SCHEDULER_STALL_RELOG_MS,
  VIBE_SCHEDULER_STEP_TIMEOUT_MS,
  VIBE_SETTLE_STABLE_MS,
  VIBE_TURN_ERROR_GRACE_MS,
  VibeScheduler,
  make as makeScheduler,
} from "./VibeScheduler.ts";
import {
  markProcessShuttingDown,
  resetProcessShutdownForTesting,
  watchProcessShutdown,
} from "../provider/processShutdown.ts";
import { buildReviewResourceWaitClearedNote } from "./hostResources.ts";
import { restartCutMessage } from "./restartCut.ts";
import {
  type World,
  archiveThread,
  deleteThread,
  deployRecoveryFixture,
  drainSettled,
  encodeUnknownJson,
  exhaustBuilder,
  failingGrades,
  getItem,
  gitOutput,
  gradeAndSettle,
  handInAndOpenReview,
  lastTurnStart,
  launchTestDeploy,
  makeLayer,
  makeRepository,
  mockupUpload,
  newWorld,
  passingEvidence,
  passingGrades,
  projectId,
  resumeBuilderChat,
  runGit,
  setUp,
  settleTurn,
  spaceWaitOf,
  startItem,
  submitInspected,
  turnStarts,
  withReviewerEditRepo,
} from "./VibeScheduler.test-fixture.ts";

describe("interrupted reviewer", () => {
  const recordEvent = Effect.fn("test.recordReviewerEvent")(function* (
    threadId: ThreadId,
    version: number,
    messageId?: MessageId,
    stopType:
      | "thread.turn-interrupt-requested"
      | "thread.session-stop-requested" = "thread.turn-interrupt-requested",
  ) {
    const sql = yield* SqlClient.SqlClient;
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
      INSERT INTO orchestration_events
        (event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
         command_id, actor_kind, payload_json, metadata_json)
      VALUES (${"event-" + version}, 'thread', ${threadId}, ${version},
        ${messageId ? "thread.turn-start-requested" : stopType},
        ${now}, ${"command-" + version}, 'client', ${yield* encodeUnknownJson({ threadId, messageId })}, '{}')
    `;
  });

  const failStart = Effect.fn("test.failReviewerStart")(function* (
    threadId: ThreadId,
    messageId: MessageId,
    version: number,
    reason: string | null = "Gave up after 8 failed attempts: upstream unavailable",
  ) {
    yield* recordEvent(threadId, version, messageId);
    const sql = yield* SqlClient.SqlClient;
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
      INSERT INTO thread_work_obligations
        (obligation_id, thread_id, source_turn_id, kind, state, provider_instance_id,
         blocked_reason, created_at, updated_at)
      VALUES (${messageId}, ${threadId}, ${`turn-start:${messageId}`}, 'active-turn-recovery',
        'cancelled', 'codex', ${reason}, ${now}, ${now})
    `;
  });

  for (const outcome of ["retry", "stop", "cancel", "usage", "approval", "manual"] as const) {
    it.effect(
      `checks an undelivered builder after repeated process interruptions: ${outcome}`,
      () => {
        const world = newWorld();
        return Effect.gen(function* () {
          const boards = yield* setUp;
          const scheduler = yield* VibeScheduler;
          const store = yield* VibeStore;
          const item = yield* startItem(world);
          const threadId = item.workerThreadId!;
          const initialStarts = turnStarts(world).length;
          if (outcome === "manual") yield* boards.updateBoard({ projectId, autoDequeue: false });
          for (let round = 0; round < (outcome === "retry" ? 5 : 1); round++) {
            const current = yield* getItem(item.itemId);
            const messageId = current.promptMessageId!;
            yield* failStart(
              threadId,
              messageId,
              round + 1,
              outcome === "usage"
                ? "Gave up after 8 failed attempts: usage limit"
                : outcome === "cancel"
                  ? "thread.turn-interrupt-requested"
                  : "Gave up after 8 failed attempts: Codex App Server process exited with code 1",
            );
            if (outcome === "stop")
              yield* recordEvent(threadId, 2, undefined, "thread.session-stop-requested");
            const shell = world.shells.get(threadId)!;
            world.shells.set(threadId, {
              ...shell,
              hasPendingApprovals: outcome === "approval",
              session: null,
            });
            const now = DateTime.formatIso(yield* DateTime.now);
            yield* store.saveItem({
              ...current,
              status: "needs-you",
              workerActivityState: "stalled",
              consecutiveInterruptCount: 3 + round,
              attention: { kind: "turn-failed", message: "Builder interrupted", at: now },
            });
            yield* scheduler.drain;
            assert.equal((yield* getItem(item.itemId)).status, "needs-you");
            yield* TestClock.adjust(Duration.minutes(6));
            yield* scheduler.drain;
            yield* scheduler.drain;
            yield* scheduler.drain;
            const recovered = yield* getItem(item.itemId);
            if (outcome !== "retry") {
              assert.equal(recovered.status, "needs-you");
              assert.lengthOf(turnStarts(world), initialStarts);
              return;
            }
            assert.equal(recovered.status, "working");
            assert.equal(recovered.workerThreadId, threadId);
            assert.notEqual(recovered.promptMessageId, messageId);
            assert.equal(recovered.promptText, current.promptText);
            assert.lengthOf(turnStarts(world), initialStarts + round + 1);
          }
        }).pipe(Effect.provide(makeLayer(world)));
      },
    );
  }

  /** The provider gives up on a Builder's prompt; the retry is due a few minutes later. */
  const failThenWait = Effect.fn("test.failThenWait")(function* (
    world: World,
    itemId: VibeItemId,
    version: number,
  ) {
    const { workerThreadId, promptMessageId } = yield* getItem(itemId);
    assert.ok(workerThreadId && promptMessageId);
    yield* failStart(workerThreadId, promptMessageId, version);
    world.shells.set(workerThreadId, { ...world.shells.get(workerThreadId)!, session: null });
    yield* drainSettled;
    assert.strictEqual((yield* getItem(itemId)).status, "needs-you");
    yield* TestClock.adjust(Duration.minutes(6));
  });
  const failDeploy = Effect.fn("test.failDeploy")(function* (threadId: ThreadId) {
    const boards = yield* VibeBoards;
    yield* boards.submitDeployResult({
      threadId,
      status: "failed",
      failureCategory: "build",
      summary: "Build failed.",
    });
    const recovery = (yield* boards.snapshot(projectId)).items.find((item) => item.deployRecovery);
    assert.ok(recovery);
    return recovery.itemId;
  });
  const slotHolderIds = Effect.gen(function* () {
    return (yield* (yield* VibeBoards).slotHolders()).map(({ itemId }) => itemId);
  });

  it.effect(
    "resumes a paused Builder that kept its slot while a deploy recovery holds the board",
    () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const store = yield* VibeStore;
          const scheduler = yield* VibeScheduler;
          const deploy = yield* launchTestDeploy("v1.3.0");
          const paused = yield* startItem(world, "Paused by the provider");
          const other = yield* startItem(world, "Other running item");
          // The recovery takes the slot of the ticket with the lowest priority.
          yield* store.saveItem({ ...(yield* getItem(other.itemId)), priority: "low" });
          const recoveryId = yield* failDeploy(deploy.threadId);
          yield* scheduler.drain;
          yield* boards.reconcilePendingInterrupts;
          yield* scheduler.drain;
          assert.sameMembers(yield* slotHolderIds, [paused.itemId, recoveryId]);

          for (const version of [1, 2]) {
            yield* failThenWait(world, paused.itemId, version);
            yield* scheduler.drain;
            yield* scheduler.drain;
            assert.strictEqual((yield* getItem(paused.itemId)).status, "working");
            assert.strictEqual((yield* getItem(recoveryId)).status, "working");
            assert.strictEqual((yield* getItem(other.itemId)).status, "queued");
            assert.sameMembers(yield* slotHolderIds, [paused.itemId, recoveryId]);
          }
        }),
      ),
  );

  it.effect(
    "starts a deploy recovery in the slot of a paused Builder as soon as that resumes",
    () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const store = yield* VibeStore;
          const scheduler = yield* VibeScheduler;
          const deploy = yield* launchTestDeploy("v1.3.0");
          const paused = yield* startItem(world, "Paused by the provider");
          const other = yield* startItem(world, "Cannot be paused");
          yield* store.saveItem({
            ...(yield* getItem(other.itemId)),
            releaseThreadId: ThreadId.make("vibe-release:busy"),
          });
          // Both slots are taken, one by the paused item. Left paused, it would keep the recovery
          // out of a slot for good.
          yield* failThenWait(world, paused.itemId, 1);
          const recoveryId = yield* failDeploy(deploy.threadId);
          yield* scheduler.drain;
          yield* boards.reconcilePendingInterrupts;
          yield* scheduler.drain;
          yield* scheduler.drain;
          assert.strictEqual((yield* getItem(recoveryId)).status, "working");
          const returned = yield* getItem(paused.itemId);
          assert.strictEqual(returned.status, "queued");
          assert.ok(returned.preemptedAt);
          assert.sameMembers(yield* slotHolderIds, [recoveryId, other.itemId]);
        }),
      ),
  );

  const interruptReview = Effect.fn("test.interruptReview")(function* (
    world: World,
    threadId: ThreadId,
    messageId: MessageId,
    reason: string | null = "turn was interrupted",
  ) {
    yield* settleTurn(world, { threadId, messageId, state: "interrupted" });
    const sql = yield* SqlClient.SqlClient;
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
      INSERT INTO thread_work_obligations
        (obligation_id, thread_id, source_turn_id, kind, state, provider_instance_id,
         blocked_reason, created_at, updated_at)
      VALUES (${messageId}, ${threadId}, ${`turn-start:${messageId}`}, 'active-turn-recovery',
        'cancelled', 'codex', ${reason}, ${now}, ${now})
    `;
  });

  const start = Effect.fn("test.startReview")(function* (world: World) {
    const boards = yield* setUp;
    const scheduler = yield* VibeScheduler;
    const store = yield* VibeStore;
    const { itemId } = yield* startItem(world);
    const review = yield* handInAndOpenReview(world, itemId);
    const threadId = review.reviewerThreadId;
    // An earlier stop in a reused reviewer chat does not apply to this round.
    yield* recordEvent(threadId, 1);
    return { boards, scheduler, store, itemId, review, threadId, starts: turnStarts(world).length };
  });

  const assertReviewRequeued = (
    store: VibeStoreShape,
    itemId: VibeItemId,
    review: { readonly reviewId: VibeReviewId },
  ) =>
    Effect.gen(function* () {
      const item = yield* getItem(itemId);
      assert.strictEqual(item.status, "queued");
      assert.isNull(item.attention);
      assert.isNull(item.activeReviewId);
      assert.include(item.resumeNote ?? "", "review was stopped");
      assert.strictEqual(
        Option.getOrThrow(yield* store.getReview(review.reviewId)).status,
        "invalid",
      );
    });

  const afterGrace = Effect.gen(function* () {
    const scheduler = yield* VibeScheduler;
    yield* TestClock.adjust(Duration.millis(VIBE_RESTART_RESUME_GRACE_MS));
    yield* scheduler.drain;
    yield* scheduler.drain;
  });

  for (const outcome of [
    "retry bounded",
    "stop",
    "newer prompt",
    "other error",
    "grades",
  ] as const) {
    it.effect(`guards a dropped shared reviewer reply on ${outcome}`, () => {
      const world = newWorld();
      return Effect.gen(function* () {
        const { boards, store, review, threadId, itemId, starts, scheduler } = yield* start(world);
        const lastError =
          outcome === "other error"
            ? "Provider offline"
            : "The provider did not return an addressed JSON reply. No other chat’s response was used.";
        const fail = Effect.fn("test.dropReviewerReply")(function* (
          messageId: MessageId,
          version: number,
        ) {
          yield* failStart(threadId, messageId, version, lastError);
          yield* settleTurn(world, { threadId, messageId, state: "error", lastError });
          yield* scheduler.drain;
          yield* TestClock.adjust(Duration.millis(VIBE_TURN_ERROR_GRACE_MS + 1));
        });
        yield* fail(review.promptMessageId, 2);
        assert.strictEqual(turnStarts(world).length, starts);
        if (outcome === "grades") {
          yield* boards.submitReview({
            evidence: yield* passingEvidence(threadId),
            threadId,
            grades: failingGrades,
            summary: "Needs changes.",
          });
          yield* scheduler.drain;
          assert.strictEqual((yield* getItem(itemId)).status, "working");
          assert.strictEqual(turnStarts(world).filter((c) => c.threadId === threadId).length, 1);
          return;
        }
        if (outcome === "stop") {
          // A manual board keeps the requeued item in place.
          yield* boards.updateBoard({ projectId, autoDequeue: false });
          yield* recordEvent(threadId, 3);
          yield* scheduler.drain;
          assert.strictEqual(turnStarts(world).length, starts);
          yield* assertReviewRequeued(store, itemId, review);
          return;
        }
        if (outcome === "newer prompt") yield* recordEvent(threadId, 3, MessageId.make("newer"));
        yield* scheduler.drain;
        if (outcome === "retry bounded") {
          let version = 3;
          let expectedStarts = starts;
          let previousMessageId = review.promptMessageId;
          for (let attempt = 1; attempt <= VIBE_MAX_SHARED_RECOVERY_ATTEMPTS; attempt += 1) {
            expectedStarts += 1;
            assert.strictEqual((yield* getItem(itemId)).activeReviewId, review.reviewId);
            assert.strictEqual(turnStarts(world).length, expectedStarts);
            const recovery = lastTurnStart(world);
            assert.strictEqual(recovery.threadId, threadId);
            assert.notStrictEqual(recovery.message.messageId, previousMessageId);
            previousMessageId = recovery.message.messageId;
            yield* fail(recovery.message.messageId, version);
            version += 1;
            yield* scheduler.drain;
          }
          assert.strictEqual(turnStarts(world).length, starts + VIBE_MAX_SHARED_RECOVERY_ATTEMPTS);
          assert.strictEqual((yield* getItem(itemId)).status, "needs-you");
          return;
        }
        assert.strictEqual(turnStarts(world).length, starts);
        assert.strictEqual((yield* getItem(itemId)).status, "needs-you");
      }).pipe(Effect.provide(makeLayer(world)));
    });
  }

  it.effect("recovers two failed Round 2 starts across restart and lands the graded revision", () =>
    withReviewerEditRepo((world) =>
      Effect.gen(function* () {
        const boards = yield* setUp;
        yield* boards.updateBoard({ projectId, autoReleaseReview: false });
        const item = yield* startItem(world);
        assert.ok(item.worktreePath);
        const file = NodePath.join(item.worktreePath, "app.txt");
        NodeFS.writeFileSync(file, "first draft");
        const first = yield* handInAndOpenReview(world, item.itemId);
        yield* gradeAndSettle(world, first, failingGrades);
        const scheduler = yield* VibeScheduler;
        yield* scheduler.drain;
        NodeFS.writeFileSync(file, "reviewed revision");
        const second = yield* handInAndOpenReview(world, item.itemId);
        assert.strictEqual(second.round, 2);
        assert.strictEqual(second.reviewerThreadId, first.reviewerThreadId);
        const store = yield* VibeStore;
        const starts = turnStarts(world).length;
        let current = second;
        for (const attempt of [1, 2]) {
          yield* failStart(current.reviewerThreadId, current.promptMessageId, attempt);
          yield* scheduler.drain;
          assert.strictEqual(turnStarts(world).length, starts + attempt - 1);
          const restarted = yield* makeScheduler;
          yield* TestClock.adjust(Duration.millis(VIBE_SETTLE_STABLE_MS + 1));
          yield* restarted.drain;
          yield* restarted.drain;
          assert.strictEqual(turnStarts(world).length, starts + attempt);
          const retry = lastTurnStart(world);
          assert.strictEqual(retry.threadId, second.reviewerThreadId);
          assert.strictEqual(retry.runtimeMode, "full-access");
          assert.include(retry.message.text, "Keep the locked discipline list");
          assert.notStrictEqual(retry.message.messageId, current.promptMessageId);
          current = Option.getOrThrow(yield* store.getReview(second.reviewId));
          assert.strictEqual(current.promptMessageId, retry.message.messageId);
          assert.strictEqual(current.promptAttempts, attempt);
          assert.strictEqual(current.workspaceFingerprint, second.workspaceFingerprint);
          assert.strictEqual(current.reviewedCommit, second.reviewedCommit);
          const active = yield* getItem(item.itemId);
          assert.strictEqual(active.status, "reviewing");
          assert.isNull(active.attention);
        }
        yield* gradeAndSettle(
          world,
          current,
          failingGrades.map((g) => ({ ...g, grade: "A+" as const, findings: "" })),
        );
        assert.strictEqual(
          Option.getOrThrow(yield* store.getReview(second.reviewId)).status,
          "passed",
        );
        yield* scheduler.drain;
        const done = yield* getItem(item.itemId);
        assert.strictEqual(done.reviewRound, 2);
        assert.strictEqual(done.status, "done");
        assert.strictEqual(
          NodeFS.readFileSync(NodePath.join(world.workspaceRoot, "app.txt"), "utf8"),
          "reviewed revision",
        );
      }),
    ),
  );

  it.effect("bounds first-round startup retries and resumes the same review on Retry now", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      const { review, threadId, itemId, starts, store, boards, scheduler } = yield* start(world);
      for (let attempt = 0; attempt <= VIBE_MAX_PROMPT_RETRIES; attempt++) {
        yield* failStart(
          threadId,
          lastTurnStart(world).message.messageId,
          attempt + 2,
          "Provider startup timed out and its worker was stopped: private diagnostic",
        );
        yield* drainSettled;
      }
      yield* afterGrace;
      const paused = yield* getItem(itemId);
      assert.strictEqual(paused.status, "needs-you");
      assert.include(paused.attention?.message ?? "", "exhausted");
      assert.notInclude(paused.attention?.message ?? "", "private diagnostic");
      assert.strictEqual(turnStarts(world).length, starts + VIBE_MAX_PROMPT_RETRIES);
      const resumed = yield* boards.retryItem(itemId, "front");
      assert.isNull(resumed.attention);
      assert.strictEqual((yield* getItem(itemId)).activeReviewId, review.reviewId);
      yield* scheduler.drain;
      const current = Option.getOrThrow(yield* store.getReview(review.reviewId));
      assert.strictEqual(current.promptAttempts, 0);
      assert.strictEqual(current.promptMessageId, lastTurnStart(world).message.messageId);
      yield* gradeAndSettle(world, current, failingGrades);
      assert.strictEqual((yield* getItem(itemId)).status, "working");
    }).pipe(Effect.provide(makeLayer(world)));
  });

  /** The Reviewer's own folder, which its chat works in. */
  const reviewFolderOf = (world: World, threadId: ThreadId) => {
    const folder = world.shells.get(threadId)?.worktreePath;
    assert.ok(folder);
    assert.isTrue(NodePath.basename(folder).startsWith("vibe-review-"));
    return folder;
  };

  const folderMissing = "The review folder is missing, so the provider could not start.";
  const rebuiltNote = "Files you had made there are gone, including builds and notes.";

  const pauseFailedStart = Effect.fn("test.pauseFailedStart")(function* (
    world: World,
    reason: string,
  ) {
    const started = yield* start(world);
    const folder = reviewFolderOf(world, started.threadId);
    assert.isTrue(NodeFS.existsSync(folder));
    yield* failStart(started.threadId, started.review.promptMessageId, 2, reason);
    yield* drainSettled;
    const paused = yield* getItem(started.itemId);
    assert.strictEqual(paused.status, "needs-you");
    assert.strictEqual(paused.attention?.kind, "dispatch-failed");
    return { ...started, folder, paused };
  });

  // 2026-12-28: Retry now deleted the review folder it was about to use.
  it.effect("keeps the review folder when Retry now resumes the same review", () =>
    withReviewerEditRepo((world) =>
      Effect.gen(function* () {
        const { boards, scheduler, itemId, review, threadId, folder, starts } =
          yield* pauseFailedStart(world, 'Unknown model ID "example"');
        const marker = NodePath.join(folder, "reviewer-notes.txt");
        NodeFS.writeFileSync(marker, "kept");
        yield* boards.retryItem(itemId, "front");
        assert.strictEqual((yield* getItem(itemId)).status, "reviewing");
        assert.strictEqual(NodeFS.readFileSync(marker, "utf8"), "kept");
        yield* scheduler.drain;
        assert.strictEqual(NodeFS.readFileSync(marker, "utf8"), "kept");
        assert.strictEqual(turnStarts(world).length, starts + 1);
        assert.strictEqual(lastTurnStart(world).threadId, threadId);
        assert.notInclude(lastTurnStart(world).message.text, rebuiltNote);
        assert.strictEqual((yield* getItem(itemId)).activeReviewId, review.reviewId);
      }),
    ),
  );

  it.effect("rebuilds a missing review folder on Retry now and continues the same round", () =>
    withReviewerEditRepo((world) =>
      Effect.gen(function* () {
        const { boards, store, scheduler, itemId, review, threadId, folder, paused, starts } =
          yield* pauseFailedStart(world, folderMissing);
        const message = paused.attention?.message ?? "";
        assert.strictEqual(
          message,
          "The review folder is missing. Choose Retry now to rebuild it.",
        );
        assert.notMatch(message, /model|access|permission|refused|installed/iu);
        assert.notInclude(message, folder);

        NodeFS.rmSync(folder, { recursive: true, force: true });
        yield* boards.retryItem(itemId, "front");
        for (let poll = 0; poll < 3; poll += 1) yield* scheduler.drain;

        assert.strictEqual(gitOutput(folder, "rev-parse", "HEAD").trim(), review.reviewedCommit);
        assert.isTrue(NodeFS.existsSync(NodePath.join(folder, "app.txt")));
        assert.strictEqual(reviewFolderOf(world, threadId), folder);
        const item = yield* getItem(itemId);
        assert.strictEqual(item.status, "reviewing");
        assert.strictEqual(item.activeReviewId, review.reviewId);
        assert.strictEqual(item.reviewRound, review.round);
        // One new prompt, to the Reviewer. The Builder gets none.
        assert.deepEqual(
          turnStarts(world)
            .slice(starts)
            .map((turn) => turn.threadId),
          [threadId],
        );
        assert.include(lastTurnStart(world).message.text, folder);
        // It never started, so it had made no files there.
        assert.notInclude(lastTurnStart(world).message.text, rebuiltNote);
        const resumed = Option.getOrThrow(yield* store.getReview(review.reviewId));
        assert.strictEqual(resumed.promptMessageId, lastTurnStart(world).message.messageId);
        yield* gradeAndSettle(world, resumed, passingGrades);
        assert.strictEqual(
          Option.getOrThrow(yield* store.getReview(review.reviewId)).status,
          "passed",
        );
      }),
    ),
  );

  const followUps = [
    ["an interrupted turn", "Your review was interrupted."],
    ["a turn cut by a restart", "Solla restarted while your review was in progress."],
    ["a missing verdict", "vibe_submit_review"],
    ["a dropped shared reply", "Continue the same review."],
    ["a cleared device wait", "The test bench is free."],
    ["a granted device", "submit your grades with `vibe_submit_review` when ready"],
    ["a model change", "Settings updated: gpt-reviewer-next"],
  ] as const;
  type FollowUp = (typeof followUps)[number][0];

  /** Leaves the review where its next prompt is `followUp`, with the Reviewer's folder gone. */
  const awaitFollowUp = Effect.fn("test.awaitFollowUp")(function* (
    world: World,
    followUp: FollowUp,
  ) {
    const started = yield* start(world);
    const { boards, store, scheduler, itemId, threadId, review } = started;
    const messageId = review.promptMessageId;
    const folder = reviewFolderOf(world, threadId);
    const settle = (state: "completed" | "incomplete") =>
      settleTurn(world, { threadId, messageId, state });
    yield* recordEvent(threadId, 2, messageId);
    switch (followUp) {
      case "an interrupted turn":
        yield* interruptReview(world, threadId, messageId);
        break;
      case "a turn cut by a restart":
        yield* settle("incomplete");
        break;
      case "a missing verdict":
        yield* settle("completed");
        break;
      case "a dropped shared reply": {
        const lastError =
          "The provider did not return an addressed JSON reply. No other chat’s response was used.";
        yield* failStart(threadId, messageId, 3, lastError);
        yield* settleTurn(world, { threadId, messageId, state: "error", lastError });
        break;
      }
      case "a cleared device wait":
        yield* settle("completed");
        yield* store.saveItem({
          ...(yield* getItem(itemId)),
          resumeNote: buildReviewResourceWaitClearedNote(
            "The test bench is free.",
            "Owner's note.",
          ),
        });
        break;
      case "a granted device": {
        yield* settle("completed");
        const item = yield* getItem(itemId);
        yield* store.saveItem({ ...item, status: "waiting-resource", resumeNote: "Owner's note." });
        yield* store.insertResourceLease({
          leaseId: VibeResourceLeaseId.make("granted-lease"),
          resourceKey: "test bench",
          resourceName: VibeHostResourceName.make("Test bench"),
          projectId,
          itemId,
          threadId,
          state: "granted",
          origin: "on-demand",
          amount: 1,
          unit: "count",
          processToken: null,
          holderEpoch: null,
          processObserved: false,
          requestedAt: item.updatedAt,
          grantedAt: item.updatedAt,
        });
        break;
      }
      case "a model change":
        yield* settle("completed");
        yield* boards.updateBoard({
          projectId,
          reviewerModelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-reviewer-next",
          },
        });
        break;
    }
    NodeFS.rmSync(folder, { recursive: true, force: true });
    // Whether the folder was there each time a prompt went out.
    const folderAtSend: Array<boolean> = [];
    world.failTurnStart = () => {
      folderAtSend.push(NodeFS.existsSync(NodePath.join(folder, "app.txt")));
      return null;
    };
    return { ...started, scheduler, folder, folderAtSend };
  });

  /** Root and Windows ignore the folder permissions `withoutNewFolders` sets. */
  const ignoresFolderPermissions = (process.getuid?.() ?? 0) === 0;
  /** Runs `use` while no new folder can be made next to `folder`. */
  const withoutNewFolders = <A, E, R>(folder: string, use: Effect.Effect<A, E, R>) => {
    const parent = NodePath.dirname(folder);
    return Effect.acquireUseRelease(
      Effect.sync(() => NodeFS.chmodSync(parent, 0o555)),
      () => use,
      () => Effect.sync(() => NodeFS.chmodSync(parent, 0o755)),
    );
  };

  const lastFolderMove = (world: World, threadId: ThreadId) =>
    world.commands.findLast(
      (command) =>
        command.type === "thread.meta.update" &&
        command.threadId === threadId &&
        command.worktreePath !== undefined,
    ) as Extract<OrchestrationCommand, { type: "thread.meta.update" }> | undefined;

  for (const [followUp, expected] of followUps) {
    it.effect(`rebuilds a missing review folder before the prompt after ${followUp}`, () =>
      withReviewerEditRepo((world) =>
        Effect.gen(function* () {
          const { itemId, review, threadId, folder, folderAtSend, starts } = yield* awaitFollowUp(
            world,
            followUp,
          );
          yield* drainSettled;
          yield* afterGrace;
          assert.deepEqual(folderAtSend, [true]);
          assert.deepEqual(
            turnStarts(world)
              .slice(starts)
              .map((turn) => turn.threadId),
            [threadId],
          );
          const { text } = lastTurnStart(world).message;
          assert.include(text, expected);
          assert.include(text, `rebuilt it at the reviewed commit: ${folder}. ${rebuiltNote}`);
          assert.strictEqual(gitOutput(folder, "rev-parse", "HEAD"), review.reviewedCommit);
          assert.strictEqual(reviewFolderOf(world, threadId), folder);
          const item = yield* getItem(itemId);
          assert.strictEqual(item.status, "reviewing");
          assert.isNull(item.attention);
          assert.strictEqual(item.activeReviewId, review.reviewId);
          assert.strictEqual(item.reviewRound, review.round);
          if (followUp === "a cleared device wait" || followUp === "a granted device")
            assert.strictEqual(item.resumeNote, "Owner's note.");
        }),
      ),
    );
  }

  it.effect("keeps a review open while its missing folder waits for disk space", () =>
    withReviewerEditRepo((world) =>
      Effect.gen(function* () {
        const { boards, scheduler, itemId, review, threadId, folder, folderAtSend } =
          yield* awaitFollowUp(world, "an interrupted turn");
        // More room than any test machine has.
        yield* boards.updateBoard({
          projectId,
          worktreeReserveBytes: VIBE_MAX_WORKTREE_RESERVE_BYTES,
        });
        yield* drainSettled;
        yield* afterGrace;
        assert.deepEqual(folderAtSend, []);
        assert.isFalse(NodeFS.existsSync(folder));
        assert.isAbove((yield* spaceWaitOf(itemId))?.neededBytes ?? 0, 0);
        const waiting = yield* getItem(itemId);
        assert.strictEqual(waiting.status, "reviewing");
        assert.strictEqual(waiting.activeReviewId, review.reviewId);

        yield* boards.updateBoard({ projectId, worktreeReserveBytes: null });
        yield* scheduler.drain;
        yield* scheduler.drain;
        assert.deepEqual(folderAtSend, [true]);
        assert.isUndefined(yield* spaceWaitOf(itemId));

        // The Reviewer hears about the rebuilt folder once.
        const { message } = lastTurnStart(world);
        assert.include(message.text, rebuiltNote);
        yield* recordEvent(threadId, 3, message.messageId);
        yield* interruptReview(world, threadId, message.messageId);
        yield* drainSettled;
        yield* afterGrace;
        assert.deepEqual(folderAtSend, [true, true]);
        assert.notInclude(lastTurnStart(world).message.text, rebuiltNote);
      }),
    ),
  );

  it.effect.skipIf(ignoresFolderPermissions)(
    "moves the Reviewer to the item's folder when its own cannot be rebuilt",
    () =>
      withReviewerEditRepo((world) =>
        Effect.gen(function* () {
          const { itemId, threadId, folder, starts } = yield* awaitFollowUp(
            world,
            "a missing verdict",
          );
          yield* withoutNewFolders(folder, drainSettled.pipe(Effect.andThen(afterGrace)));
          const item = yield* getItem(itemId);
          assert.isFalse(NodeFS.existsSync(folder));
          assert.strictEqual(world.shells.get(threadId)?.worktreePath, item.worktreePath);
          assert.strictEqual(lastFolderMove(world, threadId)?.branch, item.branch);
          // Its first prompt called the folder disposable. This one is the Builder's.
          assert.include(
            lastTurnStart(world).message.text,
            `You now work in ${item.worktreePath}, which is not disposable. Read only`,
          );
          assert.strictEqual(turnStarts(world).length, starts + 1);
          assert.strictEqual(item.status, "reviewing");
        }),
      ),
  );

  it.effect.skipIf(ignoresFolderPermissions)(
    "does not start a later round in the folder an earlier round deleted",
    () =>
      withReviewerEditRepo((world) =>
        Effect.gen(function* () {
          const { itemId, review, threadId, scheduler } = yield* start(world);
          const folder = reviewFolderOf(world, threadId);
          yield* gradeAndSettle(world, review, failingGrades);
          yield* scheduler.drain;
          assert.isFalse(NodeFS.existsSync(folder));
          const { worktreePath, branch } = yield* getItem(itemId);
          assert.ok(worktreePath);
          NodeFS.writeFileSync(NodePath.join(worktreePath, "app.txt"), "second draft");
          const second = yield* withoutNewFolders(folder, handInAndOpenReview(world, itemId));
          assert.strictEqual(second.round, 2);
          assert.strictEqual(lastTurnStart(world).threadId, threadId);
          assert.strictEqual(world.shells.get(threadId)?.worktreePath, worktreePath);
          assert.strictEqual(lastFolderMove(world, threadId)?.branch, branch);
        }),
      ),
  );

  for (const signal of [
    "stop",
    "session stop",
    "live provider",
    "isolation",
    "quota",
    "late",
    "newer prompt",
    "unknown",
  ] as const) {
    it.effect(`guards reviewer startup recovery on ${signal}`, () => {
      const world = newWorld();
      return Effect.gen(function* () {
        const { boards, store, review, threadId, itemId, starts, scheduler } = yield* start(world);
        // A manual board keeps a requeued item in place.
        yield* boards.updateBoard({ projectId, autoDequeue: false });
        const messageId = review.promptMessageId;
        yield* failStart(
          threadId,
          messageId,
          2,
          signal === "isolation"
            ? "Gave up after 8 failed attempts: ProviderAdapterProcessError: ReviewerIsolationError: Codex could not verify private diagnostic"
            : signal === "quota"
              ? "Gave up after 8 failed attempts: usage limit private diagnostic"
              : signal === "unknown"
                ? null
                : undefined,
        );
        if (signal === "stop") yield* recordEvent(threadId, 3);
        if (signal === "session stop")
          yield* recordEvent(threadId, 3, undefined, "thread.session-stop-requested");
        if (signal === "newer prompt") yield* recordEvent(threadId, 3, MessageId.make("other"));
        if (signal === "live provider") world.liveBuilder = threadId;
        if (signal === "late") {
          yield* scheduler.drain;
          const sql = yield* SqlClient.SqlClient;
          const now = DateTime.formatIso(yield* DateTime.now);
          yield* sql`
            INSERT INTO projection_turns
              (thread_id, turn_id, pending_message_id, state, requested_at, checkpoint_files_json)
            VALUES (${threadId}, 'late-turn', ${messageId}, 'running', ${now}, '[]')
          `;
        }
        yield* drainSettled;
        const item = yield* getItem(itemId);
        assert.strictEqual(turnStarts(world).length, starts);
        if (signal === "live provider" || signal === "late") {
          assert.strictEqual(item.status, "reviewing");
          assert.isNull(item.attention);
        } else if (signal === "stop" || signal === "session stop") {
          yield* assertReviewRequeued(store, itemId, review);
        } else {
          assert.strictEqual(item.status, "needs-you");
          assert.strictEqual(item.attention?.kind, "dispatch-failed");
          assert.notInclude(item.attention?.message ?? "", "private diagnostic");
          if (signal === "isolation") {
            assert.include(item.attention?.message ?? "", "refused the review");
            assert.notInclude(item.attention?.message ?? "", "restricted tools");
            const restarted = yield* makeScheduler;
            for (let interval = 0; interval < 2; interval++) {
              yield* TestClock.adjust(
                Duration.millis(VIBE_RESTART_RESUME_GRACE_MS + VIBE_SETTLE_STABLE_MS + 1),
              );
              yield* restarted.drain;
              assert.strictEqual(turnStarts(world).length, starts);
            }
          }
          if (signal === "quota") {
            assert.include(item.attention?.message ?? "", "usage");
            yield* settleTurn(world, { threadId, messageId, state: "completed" });
            yield* scheduler.drain;
            const resumed = yield* getItem(itemId);
            assert.strictEqual(resumed.status, "reviewing");
            assert.isNull(resumed.attention);
            assert.strictEqual(turnStarts(world).length, starts);
          }
        }
      }).pipe(Effect.provide(makeLayer(world)));
    });
  }

  it.effect("waits for reviewer authentication and reattaches without another request", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      const { review, threadId, itemId, starts, scheduler } = yield* start(world);
      const sql = yield* SqlClient.SqlClient;
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* recordEvent(threadId, 2, review.promptMessageId);
      yield* sql`
        INSERT INTO thread_work_obligations
          (obligation_id, thread_id, source_turn_id, kind, state, provider_instance_id, created_at, updated_at)
        VALUES ('auth', ${threadId}, ${`turn-start:${review.promptMessageId}`}, 'active-turn-recovery',
          'blocked-authentication', 'codex', ${now}, ${now})
      `;
      yield* scheduler.drain;
      assert.include((yield* getItem(itemId)).attention?.message ?? "", "Sign in");
      yield* sql`UPDATE thread_work_obligations SET state='pending' WHERE obligation_id='auth'`;
      yield* scheduler.drain;
      yield* TestClock.adjust(Duration.millis(VIBE_PROMPT_START_STALL_MS + 1));
      yield* scheduler.drain;
      const active = yield* getItem(itemId);
      assert.isNull(active.attention);
      assert.strictEqual(active.status, "reviewing");
      assert.strictEqual(turnStarts(world).length, starts);
    }).pipe(Effect.provide(makeLayer(world)));
  });

  it.effect("reuses a missing dispatch ID and honors a stop during its retry window", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      const { boards, store, review, threadId, itemId, starts, scheduler } = yield* start(world);
      yield* boards.updateBoard({ projectId, autoDequeue: false });
      yield* TestClock.adjust(Duration.millis(VIBE_PROMPT_START_STALL_MS + 1));
      yield* scheduler.drain;
      assert.strictEqual(turnStarts(world).length, starts + 1);
      assert.strictEqual(lastTurnStart(world).message.messageId, review.promptMessageId);
      yield* failStart(threadId, review.promptMessageId, 2);
      yield* scheduler.drain;
      yield* recordEvent(threadId, 3);
      yield* drainSettled;
      yield* assertReviewRequeued(store, itemId, review);
      assert.strictEqual(turnStarts(world).length, starts + 1);
    }).pipe(Effect.provide(makeLayer(world)));
  });

  it.effect("adopts a late turn that arrives between Retry now and dispatch", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      const { review, threadId, itemId, starts, scheduler, boards } = yield* start(world);
      yield* failStart(
        threadId,
        review.promptMessageId,
        2,
        "Codex could not verify the connected Solla review tools.",
      );
      yield* drainSettled;
      assert.include((yield* getItem(itemId)).attention?.message ?? "", "refused the review");
      assert.notInclude((yield* getItem(itemId)).attention?.message ?? "", "restricted tools");
      yield* boards.retryItem(itemId, "front");
      yield* settleTurn(world, { threadId, messageId: review.promptMessageId, state: "completed" });
      yield* scheduler.drain;
      assert.strictEqual(turnStarts(world).length, starts);
      assert.strictEqual((yield* getItem(itemId)).activeReviewId, review.reviewId);
    }).pipe(Effect.provide(makeLayer(world)));
  });

  it.effect("never nudges a stopped reviewer even if the provider reports completion", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      const { boards, store, review, threadId, itemId, starts } = yield* start(world);
      yield* boards.updateBoard({ projectId, autoDequeue: false });
      yield* recordEvent(threadId, 2, review.promptMessageId);
      yield* recordEvent(threadId, 3);
      yield* settleTurn(world, { threadId, messageId: review.promptMessageId, state: "completed" });
      yield* drainSettled;
      yield* afterGrace;
      assert.strictEqual(turnStarts(world).length, starts);
      yield* assertReviewRequeued(store, itemId, review);
    }).pipe(Effect.provide(makeLayer(world)));
  });

  it.effect("resumes a verified incomplete review with full access", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      const { review, threadId, starts } = yield* start(world);
      yield* recordEvent(threadId, 2, review.promptMessageId);
      yield* settleTurn(world, {
        threadId,
        messageId: review.promptMessageId,
        state: "incomplete",
      });
      yield* drainSettled;
      yield* afterGrace;
      assert.strictEqual(turnStarts(world).length, starts + 1);
      assert.strictEqual(lastTurnStart(world).runtimeMode, "full-access");
      assert.include(lastTurnStart(world).message.text, "Never control the desktop");
    }).pipe(Effect.provide(makeLayer(world)));
  });

  it.effect("honors a stop even when restart marks the reviewer incomplete", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      const { boards, store, review, threadId, itemId, starts } = yield* start(world);
      yield* boards.updateBoard({ projectId, autoDequeue: false });
      yield* recordEvent(threadId, 2, review.promptMessageId);
      yield* settleTurn(world, {
        threadId,
        messageId: review.promptMessageId,
        state: "incomplete",
      });
      yield* drainSettled;
      yield* recordEvent(threadId, 3);
      yield* afterGrace;
      assert.strictEqual(turnStarts(world).length, starts);
      yield* assertReviewRequeued(store, itemId, review);
    }).pipe(Effect.provide(makeLayer(world)));
  });

  it.effect(
    "explains a watchdog interruption on a startup resume without replaying the original review",
    () => {
      const world = newWorld();
      return Effect.gen(function* () {
        const { review, threadId, itemId, starts } = yield* start(world);
        yield* recordEvent(threadId, 2, review.promptMessageId);
        yield* settleTurn(world, {
          threadId,
          messageId: review.promptMessageId,
          state: "incomplete",
        });
        const resume = MessageId.make(
          `startup-auto-resume-message:${threadId}:turn-${review.promptMessageId}`,
        );
        yield* recordEvent(threadId, 3, resume);
        yield* settleTurn(world, { threadId, messageId: resume, state: "interrupted" });
        const sql = yield* SqlClient.SqlClient;
        const at = DateTime.formatIso(yield* DateTime.now);
        yield* sql`INSERT INTO projection_thread_activities
        (activity_id,thread_id,turn_id,kind,tone,summary,payload_json,created_at)
        VALUES ('restart',${threadId},${"turn-" + resume},'provider.silence.restart','info',
        'private diagnostic','{"silentForMs":900045}',${at})`;
        yield* drainSettled;
        const item = yield* getItem(itemId);
        assert.strictEqual(turnStarts(world).length, starts);
        assert.strictEqual(item.status, "needs-you");
        assert.include(item.attention?.message ?? "", "15 minutes");
        assert.include(item.attention?.message ?? "", "reviewer did not resume");
        assert.notInclude(item.attention?.message ?? "", "private diagnostic");
      }).pipe(Effect.provide(makeLayer(world)));
    },
  );

  it.effect("resumes the same round once per interruption and stops at the retry limit", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      const { boards, store, itemId, review, threadId, starts } = yield* start(world);
      let messageId = review.promptMessageId;
      for (let attempt = 0; attempt <= VIBE_MAX_PROMPT_RETRIES; attempt++) {
        yield* recordEvent(threadId, 2 + attempt, messageId);
        yield* interruptReview(world, threadId, messageId);
        yield* drainSettled;
        assert.strictEqual(turnStarts(world).length, starts + attempt);
        yield* afterGrace;
        const item = yield* getItem(itemId);
        const latest = Option.getOrThrow(yield* store.getReview(review.reviewId));
        if (attempt === VIBE_MAX_PROMPT_RETRIES) {
          assert.strictEqual(turnStarts(world).length, starts + attempt);
          assert.strictEqual(item.status, "needs-you");
          assert.strictEqual(item.activeReviewId, null);
          assert.strictEqual(latest.status, "invalid");
          assert.strictEqual(item.attention?.kind, "review-not-submitted");
          assert.include(item.attention?.message ?? "", "exhausted");
          assert.include(item.attention?.message ?? "", "Retry now");
          assert.strictEqual((yield* boards.retryItem(itemId, "front")).status, "queued");
          return;
        }
        assert.strictEqual(item.status, "reviewing");
        assert.strictEqual(item.activeReviewId, review.reviewId);
        assert.strictEqual(item.reviewRound, 1);
        assert.strictEqual(latest.promptAttempts, attempt + 1);
        assert.notEqual(latest.promptMessageId, messageId);
        messageId = latest.promptMessageId;
        assert.strictEqual(turnStarts(world).length, starts + attempt + 1);
        assert.strictEqual(lastTurnStart(world).threadId, threadId);
        assert.strictEqual(lastTurnStart(world).message.messageId, messageId);
        assert.strictEqual(lastTurnStart(world).runtimeMode, "full-access");
        assert.include(lastTurnStart(world).message.text, "Never control the desktop");
        assert.include(lastTurnStart(world).message.text, "vibe_submit_review");
        assert.include(lastTurnStart(world).message.text, "resubmit in the same turn");
        assert.include(lastTurnStart(world).message.text, "passed|failed|skipped|unavailable");
      }
    }).pipe(Effect.provide(makeLayer(world)));
  });

  it.effect("waits for a live provider and applies the recovered review's findings", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      const { scheduler, store, itemId, review, threadId, starts } = yield* start(world);
      yield* recordEvent(threadId, 2, review.promptMessageId);
      yield* interruptReview(world, threadId, review.promptMessageId);
      world.liveBuilder = threadId;
      yield* drainSettled;
      yield* afterGrace;
      assert.strictEqual(turnStarts(world).length, starts);
      delete world.liveBuilder;
      yield* scheduler.drain;
      assert.strictEqual(turnStarts(world).length, starts + 1);
      const resumed = Option.getOrThrow(yield* store.getReview(review.reviewId));
      yield* gradeAndSettle(world, resumed, failingGrades);
      assert.strictEqual((yield* getItem(itemId)).status, "working");
    }).pipe(Effect.provide(makeLayer(world)));
  });

  it.effect("applies grades that arrive during the grace period without another review", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      const { boards, store, itemId, review, threadId } = yield* start(world);
      yield* recordEvent(threadId, 2, review.promptMessageId);
      yield* settleTurn(world, {
        threadId,
        messageId: review.promptMessageId,
        state: "interrupted",
      });
      yield* drainSettled;
      yield* boards.submitReview({
        threadId,
        evidence: yield* passingEvidence(threadId),
        grades: failingGrades,
        summary: "Needs changes.",
      });
      yield* afterGrace;
      assert.strictEqual(
        Option.getOrThrow(yield* store.getReview(review.reviewId)).status,
        "failed",
      );
      assert.strictEqual((yield* getItem(itemId)).status, "working");
      assert.strictEqual(turnStarts(world).filter((c) => c.threadId === threadId).length, 1);
    }).pipe(Effect.provide(makeLayer(world)));
  });

  for (const [signal, reason] of [
    ["missing start"],
    ["stop request"],
    ["cancelled delivery", "thread.turn-interrupt-requested"],
    ["null cancellation reason", null],
    ["different cancellation reason", "turn was interrupted by another operation"],
    ["newer prompt"],
  ] as const) {
    it.effect(`pauses with a retry for a ${signal}`, () => {
      const world = newWorld();
      return Effect.gen(function* () {
        const { boards, store, itemId, review, threadId, starts } = yield* start(world);
        yield* boards.updateBoard({ projectId, autoDequeue: false });
        const messageId = review.promptMessageId;
        if (signal !== "missing start") yield* recordEvent(threadId, 2, messageId);
        yield* interruptReview(world, threadId, messageId, reason);
        if (signal === "stop request") yield* recordEvent(threadId, 3);
        if (signal === "newer prompt") yield* recordEvent(threadId, 3, MessageId.make("other"));
        yield* drainSettled;
        yield* afterGrace;
        const item = yield* getItem(itemId);
        assert.strictEqual(turnStarts(world).length, starts);
        if (signal === "stop request" || signal === "cancelled delivery") {
          yield* assertReviewRequeued(store, itemId, review);
          return;
        }
        assert.strictEqual(item.status, "needs-you");
        assert.strictEqual(item.activeReviewId, null);
        assert.strictEqual(
          Option.getOrThrow(yield* store.getReview(review.reviewId)).status,
          "invalid",
        );
        assert.strictEqual(item.attention?.kind, "review-not-submitted");
        assert.include(item.attention?.message ?? "", "could not confirm");
        assert.include(item.attention?.message ?? "", "Retry now");
        assert.strictEqual((yield* boards.retryItem(itemId, "front")).status, "queued");
      }).pipe(Effect.provide(makeLayer(world)));
    });
  }

  /** Stops the board and lets the interrupted chats confirm it, as a real pause does. */
  const pauseAndResume = Effect.fn("test.pauseAndResume")(function* () {
    const boards = yield* VibeBoards;
    const store = yield* VibeStore;
    yield* boards.updateBoard({ projectId, status: "paused" });
    for (const stop of yield* store.listPendingInterrupts(projectId)) {
      yield* store.recordInterruptOutcome({
        threadId: stop.threadId,
        commandId: stop.commandId,
        stopped: true,
      });
    }
  });

  /** An item whose inspected work is committed and under review by a real Git checkout. */
  const startCancellable = Effect.fn("test.startCancellable")(function* (world: World) {
    const boards = yield* setUp;
    yield* boards.updateBoard({ projectId, maxConcurrentAgents: 1, autoDequeue: false });
    const { itemId } = yield* boards.createItem({
      projectId,
      title: "Add a settings page",
      description: "[inspection] Inspect the settings page source.",
    });
    yield* boards.startItem(itemId);
    const scheduler = yield* VibeScheduler;
    yield* scheduler.drain;
    yield* scheduler.drain;
    const { worktreePath, workerThreadId } = yield* getItem(itemId);
    assert.ok(worktreePath && workerThreadId);
    NodeFS.writeFileSync(NodePath.join(worktreePath, "app.txt"), "settings page\n");
    const review = yield* handInAndOpenReview(world, itemId);
    // The checks run in standard mode, so a resumed round must pass the inspection gate.
    assert.isNotTrue(review.fastMode);
    assert.ok((yield* getItem(itemId)).inspection);
    return { boards, scheduler, itemId, review, worktreePath, workerThreadId };
  });

  const builderTurns = (world: World, threadId: ThreadId) =>
    turnStarts(world).filter((command) => command.threadId === threadId).length;

  const openReview = Effect.gen(function* () {
    const scheduler = yield* VibeScheduler;
    for (let step = 0; step < 4; step++) yield* scheduler.drain;
  });

  const startAgain = (itemId: VibeItemId) =>
    Effect.gen(function* () {
      yield* (yield* VibeBoards).startItem(itemId);
    });

  type ActiveReview = {
    readonly reviewerThreadId: ThreadId;
    readonly promptMessageId: MessageId;
  };

  const activeReview = (itemId: VibeItemId) =>
    Effect.gen(function* () {
      const { activeReviewId } = yield* getItem(itemId);
      assert.ok(activeReviewId);
      return Option.getOrThrow(
        yield* (yield* VibeStore).getReview(VibeReviewId.make(activeReviewId)),
      );
    });

  const finishWithoutGrades = (world: World, review: ActiveReview) =>
    settleTurn(world, {
      threadId: review.reviewerThreadId,
      messageId: review.promptMessageId,
      state: "completed",
      lastError: null,
    });

  /** Every way an item leaves review, each returning how the owner starts it again. */
  const waysOutOfReview = {
    "a board pause": (_world: World, itemId: VibeItemId) =>
      Effect.gen(function* () {
        yield* pauseAndResume();
        return Effect.gen(function* () {
          yield* (yield* VibeBoards).updateBoard({ projectId, status: "running" });
          yield* startAgain(itemId);
        });
      }),
    "a stop in the Reviewer chat": (
      world: World,
      itemId: VibeItemId,
      review: { readonly reviewerThreadId: ThreadId; readonly promptMessageId: MessageId },
    ) =>
      Effect.gen(function* () {
        yield* recordEvent(review.reviewerThreadId, 2, review.promptMessageId);
        yield* recordEvent(review.reviewerThreadId, 3);
        yield* settleTurn(world, {
          threadId: review.reviewerThreadId,
          messageId: review.promptMessageId,
          state: "interrupted",
        });
        yield* drainSettled;
        return startAgain(itemId);
      }),
    "Stop on the card": (_world: World, itemId: VibeItemId) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        yield* boards.moveItem({ itemId, beforeItemId: null, pauseAutoDequeue: true });
        return startAgain(itemId);
      }),
    "a return to Queue": (_world: World, itemId: VibeItemId) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        yield* boards.moveItem({ itemId, beforeItemId: null });
        return startAgain(itemId);
      }),
    "a swap by Start on another item": (_world: World, itemId: VibeItemId) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const other = yield* boards.createItem({
          projectId,
          title: "Urgent item",
          description: "",
        });
        yield* boards.startItem(other.itemId, { replaceItemId: itemId });
        return Effect.gen(function* () {
          yield* (yield* VibeBoards).startItem(itemId, { replaceItemId: other.itemId });
        });
      }),
    "a priority-scheduled ticket taking its slot": (_world: World, _itemId: VibeItemId) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const urgent = yield* boards.createItem({
          projectId,
          title: "Urgent item",
          description: "",
          schedule: {
            kind: "once",
            runAt: IsoDateTime.make(DateTime.formatIso(yield* DateTime.now)),
            priority: true,
          },
        });
        yield* boards.updateBoard({ projectId, autoDequeue: true });
        yield* (yield* VibeScheduler).drain;
        assert.strictEqual((yield* getItem(urgent.itemId)).status, "working");
        return Effect.gen(function* () {
          // The run would take the slot back, so it has to finish first.
          yield* (yield* VibeStore).saveItem({
            ...(yield* getItem(urgent.itemId)),
            status: "done",
            completedAt: DateTime.formatIso(yield* DateTime.now),
          });
          yield* (yield* VibeScheduler).drain;
        });
      }),
    "an interruption that needs Retry": (
      world: World,
      itemId: VibeItemId,
      review: { readonly reviewerThreadId: ThreadId; readonly promptMessageId: MessageId },
    ) =>
      Effect.gen(function* () {
        yield* interruptReview(world, review.reviewerThreadId, review.promptMessageId);
        yield* drainSettled;
        yield* afterGrace;
        assert.strictEqual((yield* getItem(itemId)).attention?.kind, "review-not-submitted");
        yield* (yield* VibeBoards).retryItem(itemId, "front");
        return startAgain(itemId);
      }),
    "a Reviewer that stops without grades": (
      world: World,
      itemId: VibeItemId,
      review: ActiveReview,
    ) =>
      Effect.gen(function* () {
        yield* finishWithoutGrades(world, review);
        yield* drainSettled;
        const reminded = yield* activeReview(itemId);
        assert.isNotNull(reminded.nudgedAt);
        yield* finishWithoutGrades(world, reminded);
        yield* drainSettled;
        const stopped = yield* getItem(itemId);
        assert.strictEqual(stopped.status, "needs-you");
        assert.include(stopped.attention?.message ?? "", "even after a reminder");
        assert.isNull(stopped.activeReviewId);
        yield* (yield* VibeBoards).retryItem(itemId, "front");
        return startAgain(itemId);
      }),
  };

  for (const [name, leave] of Object.entries(waysOutOfReview)) {
    it.effect(`goes straight back to review after ${name}`, () =>
      withReviewerEditRepo((world) =>
        Effect.gen(function* () {
          const { boards, itemId, review, workerThreadId } = yield* startCancellable(world);
          const store = yield* VibeStore;
          const before = yield* getItem(itemId);
          const builderPrompts = builderTurns(world, workerThreadId);

          const restart = yield* leave(world, itemId, review);
          const waiting = yield* getItem(itemId);
          assert.strictEqual(waiting.status, "queued");
          assert.strictEqual(waiting.resumeReviewId, review.reviewId);
          assert.strictEqual(waiting.submittedAt, before.submittedAt);
          assert.strictEqual(waiting.reviewRoundLimit, before.reviewRoundLimit + 1);
          const card = (yield* boards.snapshot(projectId)).items.find(
            (entry) => entry.itemId === itemId,
          );
          assert.isTrue(card?.reviewNext);

          // The cancelled round is over, so grades that arrive now change nothing.
          yield* Effect.flip(
            boards.submitReview({
              threadId: review.reviewerThreadId,
              grades: passingGrades,
              evidence: yield* passingEvidence(review.reviewerThreadId),
              summary: "Late verdict.",
            }),
          );
          assert.deepStrictEqual(yield* getItem(itemId), waiting);

          yield* restart;
          yield* openReview;
          const resumed = yield* getItem(itemId);
          assert.strictEqual(resumed.status, "reviewing");
          assert.strictEqual(resumed.reviewRound, 2);
          assert.isUndefined(resumed.resumeReviewId);
          assert.isNull(resumed.resumeNote);
          const next = Option.getOrThrow(
            yield* store.getReview(VibeReviewId.make(resumed.activeReviewId!)),
          );
          assert.strictEqual(next.status, "running");
          assert.strictEqual(next.reviewerThreadId, review.reviewerThreadId);
          assert.strictEqual(next.workspaceFingerprint, review.workspaceFingerprint);
          assert.strictEqual(lastTurnStart(world).message.messageId, next.promptMessageId);
          assert.strictEqual(builderTurns(world, workerThreadId), builderPrompts);
          assert.strictEqual(
            Option.getOrThrow(yield* store.getReview(review.reviewId)).status,
            "invalid",
          );
        }),
      ),
    );
  }

  it.effect("waits for a Reviewer whose restarted session is still running", () =>
    withReviewerEditRepo((world) =>
      Effect.gen(function* () {
        const { scheduler, itemId, review } = yield* startCancellable(world);
        const starts = turnStarts(world).length;
        const setSession = (status: "running" | "ready") => {
          const shell = world.shells.get(review.reviewerThreadId)!;
          assert.ok(shell.session);
          world.shells.set(review.reviewerThreadId, {
            ...shell,
            session: { ...shell.session, status, activeTurnId: null },
          });
        };

        // An account switch: the first turn closes at once, and the session works on
        // with no turn of its own until its next output.
        yield* finishWithoutGrades(world, review);
        setSession("running");
        yield* drainSettled;
        yield* TestClock.adjust(Duration.minutes(2));
        yield* scheduler.drain;
        assert.isNull((yield* activeReview(itemId)).nudgedAt);
        assert.strictEqual(turnStarts(world).length, starts);

        // The settle period starts over once the session is really idle.
        setSession("ready");
        yield* scheduler.drain;
        assert.strictEqual(turnStarts(world).length, starts);
        yield* drainSettled;
        assert.isNotNull((yield* activeReview(itemId)).nudgedAt);
        assert.strictEqual(turnStarts(world).length, starts + 1);
        assert.strictEqual((yield* getItem(itemId)).status, "reviewing");
      }),
    ),
  );

  it.effect("reviews the same work in a new chat when the Reviewer's chat was deleted", () =>
    withReviewerEditRepo((world) =>
      Effect.gen(function* () {
        const { boards, scheduler, itemId, review, workerThreadId } =
          yield* startCancellable(world);
        const builderPrompts = builderTurns(world, workerThreadId);
        yield* deleteThread(world, review.reviewerThreadId);
        yield* scheduler.drain;
        const stopped = yield* getItem(itemId);
        assert.include(stopped.attention?.message ?? "", "chat was deleted");
        assert.strictEqual(stopped.resumeReviewId, review.reviewId);
        yield* boards.retryItem(itemId, "front");
        yield* boards.startItem(itemId);
        yield* openReview;
        const next = yield* activeReview(itemId);
        assert.strictEqual(next.round, 2);
        assert.notStrictEqual(next.reviewerThreadId, review.reviewerThreadId);
        assert.strictEqual(builderTurns(world, workerThreadId), builderPrompts);
      }),
    ),
  );

  const changes = {
    "a file changed": ({ worktreePath }) =>
      Effect.sync(() =>
        NodeFS.writeFileSync(NodePath.join(worktreePath, "app.txt"), "edited while queued\n"),
      ),
    "it was steered": ({ itemId }) =>
      Effect.gen(function* () {
        yield* (yield* VibeBoards).steerItem({ itemId, message: "Use the blue header." });
      }),
    "its description was edited": ({ itemId }) =>
      Effect.gen(function* () {
        yield* (yield* VibeBoards).updateItem({
          itemId,
          description: "[inspection] Inspect the new settings page source.",
        });
      }),
    "an image was added to its brief": ({ itemId }) =>
      Effect.gen(function* () {
        yield* (yield* VibeBoards).updateItem({ itemId, addAttachments: [mockupUpload] });
      }),
    "its Builder chat got a message": ({ workerThreadId }) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* TestClock.adjust(Duration.seconds(1));
        const now = DateTime.formatIso(yield* DateTime.now);
        yield* sql`
          INSERT INTO projection_thread_messages
            (message_id, thread_id, role, text, is_streaming, created_at, updated_at)
          VALUES ('owner-note', ${workerThreadId}, 'user', 'Use the blue header.', 0, ${now}, ${now})
        `;
      }),
  } satisfies Record<
    string,
    (context: {
      readonly itemId: VibeItemId;
      readonly worktreePath: string;
      readonly workerThreadId: ThreadId;
    }) => Effect.Effect<void, unknown, VibeBoards | SqlClient.SqlClient>
  >;

  for (const [name, change] of Object.entries(changes)) {
    it.effect(`gives the Builder the item first when ${name} while it waited`, () =>
      withReviewerEditRepo((world) =>
        Effect.gen(function* () {
          const context = yield* startCancellable(world);
          const { boards, itemId, review, workerThreadId } = context;
          const store = yield* VibeStore;
          const builderPrompts = builderTurns(world, workerThreadId);
          yield* boards.moveItem({ itemId, beforeItemId: null, pauseAutoDequeue: true });
          yield* change(context);
          yield* boards.startItem(itemId);
          yield* openReview;
          const item = yield* getItem(itemId);
          assert.strictEqual(item.status, "working");
          assert.strictEqual(item.reviewRound, 1);
          assert.isNull(item.submittedAt);
          assert.isUndefined(item.resumeReviewId);
          assert.strictEqual(builderTurns(world, workerThreadId), builderPrompts + 1);
          assert.strictEqual(
            Option.getOrThrow(yield* store.latestReview(itemId)).reviewId,
            review.reviewId,
          );
          if (name === "it was steered")
            assert.include(lastTurnStart(world).message.text, "Use the blue header.");
        }),
      ),
    );
  }

  for (const [name, leave] of Object.entries(waysOutOfReview)) {
    it.effect(`gives the Builder an image added during review first after ${name}`, () =>
      withReviewerEditRepo((world) =>
        Effect.gen(function* () {
          const { boards, itemId, review, workerThreadId } = yield* startCancellable(world);
          const builderPrompts = builderTurns(world, workerThreadId);
          yield* boards.updateItem({ itemId, addAttachments: [mockupUpload] });
          const limit = (yield* getItem(itemId)).reviewRoundLimit;

          const restart = yield* leave(world, itemId, review);
          const waiting = yield* getItem(itemId);
          assert.strictEqual(waiting.status, "queued");
          assert.isUndefined(waiting.resumeReviewId);
          assert.strictEqual(waiting.reviewRoundLimit, limit + 1);

          yield* restart;
          yield* openReview;
          const item = yield* getItem(itemId);
          assert.strictEqual(item.status, "working");
          assert.strictEqual(item.reviewRound, 1);
          assert.strictEqual(builderTurns(world, workerThreadId), builderPrompts + 1);
          assert.deepStrictEqual(
            lastTurnStart(world).message.attachments.map((entry) => entry.name),
            ["mockup.png"],
          );

          // The next hand-in covers the image, so cancelling its review resumes it as usual.
          const next = yield* handInAndOpenReview(world, itemId);
          yield* boards.moveItem({ itemId, beforeItemId: null, pauseAutoDequeue: true });
          assert.strictEqual((yield* getItem(itemId)).resumeReviewId, next.reviewId);
        }),
      ),
    );
  }

  it.effect("gives the Builder the item first when an image was removed during review", () =>
    withReviewerEditRepo((world) =>
      Effect.gen(function* () {
        const { boards, itemId, workerThreadId } = yield* startCancellable(world);
        yield* boards.updateItem({ itemId, addAttachments: [mockupUpload] });
        yield* boards.moveItem({ itemId, beforeItemId: null, pauseAutoDequeue: true });
        yield* boards.startItem(itemId);
        yield* openReview;
        yield* handInAndOpenReview(world, itemId);
        const { attachments } = yield* getItem(itemId);
        const builderPrompts = builderTurns(world, workerThreadId);
        yield* boards.updateItem({ itemId, removeAttachmentIds: [attachments![0]!.id] });
        yield* boards.moveItem({ itemId, beforeItemId: null, pauseAutoDequeue: true });
        assert.isUndefined((yield* getItem(itemId)).resumeReviewId);
        yield* boards.startItem(itemId);
        yield* openReview;
        assert.strictEqual((yield* getItem(itemId)).status, "working");
        assert.strictEqual(builderTurns(world, workerThreadId), builderPrompts + 1);
      }),
    ),
  );

  for (const change of ["steer", "edit"] as const) {
    it.effect(`gives the Builder an interrupted item first after a ${change} under Needs you`, () =>
      withReviewerEditRepo((world) =>
        Effect.gen(function* () {
          const { boards, itemId, review, workerThreadId } = yield* startCancellable(world);
          yield* interruptReview(world, review.reviewerThreadId, review.promptMessageId);
          yield* drainSettled;
          yield* afterGrace;
          assert.strictEqual((yield* getItem(itemId)).resumeReviewId, review.reviewId);
          if (change === "steer")
            yield* boards.steerItem({ itemId, message: "Use the blue header." });
          else yield* boards.updateItem({ itemId, title: "Add a blue settings page" });
          assert.isUndefined((yield* getItem(itemId)).resumeReviewId);
          const builderPrompts = builderTurns(world, workerThreadId);
          yield* boards.retryItem(itemId, "front");
          yield* boards.startItem(itemId);
          yield* openReview;
          const item = yield* getItem(itemId);
          assert.strictEqual(item.status, "working");
          assert.strictEqual(item.reviewRound, 1);
          assert.strictEqual(builderTurns(world, workerThreadId), builderPrompts + 1);
        }),
      ),
    );
  }

  it.effect("opens the next round only once the cancelled Reviewer has stopped", () =>
    withReviewerEditRepo((world) =>
      Effect.gen(function* () {
        const { boards, scheduler, itemId, review } = yield* startCancellable(world);
        const before = yield* getItem(itemId);
        const idle = world.shells.get(review.reviewerThreadId)!;
        const stopLater = Effect.gen(function* () {
          yield* boards.moveItem({ itemId, beforeItemId: null, pauseAutoDequeue: true });
          resumeBuilderChat(world, review.reviewerThreadId);
          yield* boards.startItem(itemId);
          yield* scheduler.drain;
          const waiting = yield* getItem(itemId);
          assert.strictEqual(waiting.status, "working");
          assert.strictEqual(waiting.reviewRound, 1);
          assert.strictEqual(waiting.resumeReviewId, review.reviewId);
          return waiting;
        });
        yield* stopLater;
        // Stopping it again before its review opened keeps the review next, and the one
        // cancelled round is only given back once.
        const waiting = yield* stopLater;
        assert.strictEqual(waiting.reviewRoundLimit, before.reviewRoundLimit + 1);
        yield* Effect.flip(
          boards.submitReview({
            threadId: review.reviewerThreadId,
            grades: passingGrades,
            evidence: yield* passingEvidence(review.reviewerThreadId),
            summary: "Late verdict.",
          }),
        );

        world.shells.set(review.reviewerThreadId, idle);
        yield* openReview;
        const resumed = yield* getItem(itemId);
        assert.strictEqual(resumed.status, "reviewing");
        assert.strictEqual(resumed.reviewRound, 2);
      }),
    ),
  );

  it.effect("asks the owner when a cancelled Reviewer never stops, then resumes on Retry", () =>
    withReviewerEditRepo((world) =>
      Effect.gen(function* () {
        const { boards, scheduler, itemId, review, workerThreadId } =
          yield* startCancellable(world);
        const builderPrompts = builderTurns(world, workerThreadId);
        const idle = world.shells.get(review.reviewerThreadId)!;
        yield* boards.moveItem({ itemId, beforeItemId: null, pauseAutoDequeue: true });
        resumeBuilderChat(world, review.reviewerThreadId);
        yield* boards.startItem(itemId);
        yield* scheduler.drain;
        yield* TestClock.adjust(Duration.minutes(5));
        yield* scheduler.drain;
        const item = yield* getItem(itemId);
        assert.strictEqual(item.status, "needs-you");
        assert.include(item.attention?.message ?? "", "Reviewer chat did not stop");

        // Retrying too early waits for that chat again instead of starting anything.
        yield* boards.retryItem(itemId, "front");
        yield* boards.startItem(itemId);
        yield* scheduler.drain;
        assert.strictEqual((yield* getItem(itemId)).reviewRound, 1);

        world.shells.set(review.reviewerThreadId, idle);
        yield* openReview;
        const resumed = yield* getItem(itemId);
        assert.strictEqual(resumed.status, "reviewing");
        assert.strictEqual(resumed.reviewRound, 2);
        assert.strictEqual(builderTurns(world, workerThreadId), builderPrompts);
      }),
    ),
  );

  for (const state of ["queued", "working"] as const) {
    it.effect(`keeps the review next when the board restarts while the item is ${state}`, () => {
      const scratch = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-review-restart-")),
      );
      const world = newWorld();
      world.workspaceRoot = NodePath.join(scratch, "repo");
      makeRepository(world.workspaceRoot);
      const layer = () =>
        makeLayer(world, { realGit: true, databasePath: NodePath.join(scratch, "board.sqlite") });
      return Effect.gen(function* () {
        const before = yield* Effect.gen(function* () {
          const context = yield* startCancellable(world);
          const { boards, scheduler, itemId, review } = context;
          const idle = world.shells.get(review.reviewerThreadId)!;
          yield* boards.moveItem({ itemId, beforeItemId: null, pauseAutoDequeue: true });
          if (state === "working") {
            // Picked up while the cancelled Reviewer is still stopping.
            resumeBuilderChat(world, review.reviewerThreadId);
            yield* boards.startItem(itemId);
            yield* scheduler.drain;
          }
          assert.strictEqual((yield* getItem(itemId)).status, state);
          return { ...context, idle, prompts: builderTurns(world, context.workerThreadId) };
        }).pipe(Effect.provide(layer()));

        // The database is closed and opened again with new services.
        yield* Effect.gen(function* () {
          const { itemId, review, workerThreadId } = before;
          const boards = yield* VibeBoards;
          const scheduler = yield* VibeScheduler;
          yield* scheduler.drain;
          const waiting = yield* getItem(itemId);
          assert.strictEqual(waiting.status, state);
          assert.strictEqual(waiting.resumeReviewId, review.reviewId);
          const card = (yield* boards.snapshot(projectId)).items.find(
            (entry) => entry.itemId === itemId,
          );
          assert.isTrue(card?.reviewNext);

          world.shells.set(review.reviewerThreadId, before.idle);
          if (state === "queued") yield* boards.startItem(itemId);
          yield* openReview;
          const resumed = yield* getItem(itemId);
          assert.strictEqual(resumed.status, "reviewing");
          assert.strictEqual(resumed.reviewRound, 2);
          assert.strictEqual(builderTurns(world, workerThreadId), before.prompts);
        }).pipe(Effect.provide(layer()));
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true })),
        ),
      );
    });
  }

  it.effect("sends a failed resumed review to the Builder with only its findings", () =>
    withReviewerEditRepo((world) =>
      Effect.gen(function* () {
        const { boards, scheduler, itemId, workerThreadId } = yield* startCancellable(world);
        const store = yield* VibeStore;
        const builderPrompts = builderTurns(world, workerThreadId);
        yield* boards.moveItem({ itemId, beforeItemId: null, pauseAutoDequeue: true });
        yield* boards.startItem(itemId);
        yield* openReview;
        const resumed = Option.getOrThrow(yield* store.latestReview(itemId));
        assert.strictEqual(resumed.round, 2);
        yield* gradeAndSettle(world, resumed, failingGrades);
        yield* scheduler.drain;
        const item = yield* getItem(itemId);
        assert.strictEqual(item.status, "working");
        assert.strictEqual(item.reviewRound, 2);
        assert.strictEqual(builderTurns(world, workerThreadId), builderPrompts + 1);
        const prompt = lastTurnStart(world);
        assert.strictEqual(prompt.threadId, workerThreadId);
        assert.include(prompt.message.text, "The save button has no label");
        assert.notInclude(prompt.message.text, "Returned from review");
      }),
    ),
  );

  it.effect("keeps a resumed review with the Reviewer when its round is started over", () =>
    withReviewerEditRepo((world) =>
      Effect.gen(function* () {
        const { boards, itemId, workerThreadId } = yield* startCancellable(world);
        const store = yield* VibeStore;
        const builderPrompts = builderTurns(world, workerThreadId);
        yield* boards.moveItem({ itemId, beforeItemId: null, pauseAutoDequeue: true });
        yield* boards.startItem(itemId);
        yield* openReview;
        const resumed = Option.getOrThrow(yield* store.latestReview(itemId));
        // A round that closes without a verdict hands the same work in again.
        yield* store.saveReview({ ...resumed, status: "invalid" });
        yield* openReview;
        yield* drainSettled;
        const item = yield* getItem(itemId);
        assert.strictEqual(item.status, "reviewing");
        assert.strictEqual(item.reviewRound, 3);
        assert.strictEqual(builderTurns(world, workerThreadId), builderPrompts);
      }),
    ),
  );

  it.effect("leaves unlimited rounds unlimited when a review is cancelled", () =>
    withReviewerEditRepo((world) =>
      Effect.gen(function* () {
        const { boards, itemId } = yield* startCancellable(world);
        const store = yield* VibeStore;
        const unlimited = Effect.gen(function* () {
          yield* store.saveItem({
            ...(yield* getItem(itemId)),
            reviewRoundLimit: NonNegativeInt.make(0),
          });
        });
        yield* unlimited;
        yield* boards.moveItem({ itemId, beforeItemId: null, pauseAutoDequeue: true });
        assert.strictEqual((yield* getItem(itemId)).reviewRoundLimit, 0);
        yield* boards.startItem(itemId);
        yield* openReview;
        assert.strictEqual((yield* getItem(itemId)).status, "reviewing");
        const other = yield* boards.createItem({ projectId, title: "Urgent", description: "" });
        yield* boards.startItem(other.itemId, { replaceItemId: itemId });
        assert.strictEqual((yield* getItem(itemId)).reviewRoundLimit, 0);
      }),
    ),
  );

  it.effect(
    "reserves device resources for the Reviewer without running the Builder when a review comes next",
    () =>
      withReviewerEditRepo((world) =>
        Effect.gen(function* () {
          const { boards, itemId, workerThreadId } = yield* startCancellable(world);
          const store = yield* VibeStore;
          const builderPrompts = builderTurns(world, workerThreadId);
          yield* boards.updateBoard({
            projectId,
            hostResources: [
              { name: "GPU", mode: "percentage", capacity: 90, kind: "preset", presetId: "gpu" },
            ],
          });
          yield* boards.moveItem({ itemId, beforeItemId: null, pauseAutoDequeue: true });
          yield* boards.updateItem({
            itemId,
            requiredResources: [{ resource: "GPU", amount: 40, unit: "percent" }],
          });
          assert.lengthOf((yield* getItem(itemId)).requiredResources ?? [], 1);
          // Auto picks it up; startQueued skips Builder leases and startReview reserves for the Reviewer.
          yield* boards.updateBoard({ projectId, autoDequeue: true });
          yield* openReview;
          assert.strictEqual((yield* getItem(itemId)).status, "reviewing");
          const activeReview = Option.getOrThrow(yield* store.latestReview(itemId));
          const leases = yield* store.listItemResourceLeases(itemId);
          assert.lengthOf(leases, 1);
          assert.strictEqual(leases[0]?.resourceName, "GPU");
          assert.strictEqual(leases[0]?.amount, 40);
          assert.strictEqual(leases[0]?.unit, "percent");
          assert.strictEqual(leases[0]?.state, "held");
          assert.strictEqual(leases[0]?.origin, "reserved");
          assert.strictEqual(leases[0]?.threadId, activeReview.reviewerThreadId);
          assert.notStrictEqual(leases[0]?.threadId, workerThreadId);
          assert.strictEqual(builderTurns(world, workerThreadId), builderPrompts);
        }),
      ),
  );
});

describe("Vibe after a restart", () => {
  /** Settles the prompt's turn the way a quit (`interrupted`) or crash (`incomplete`) leaves it. */
  const cutShort = (
    world: World,
    threadId: ThreadId,
    messageId: MessageId,
    state: "interrupted" | "incomplete",
  ) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* settleTurn(world, { threadId, messageId, state });
      yield* sql`UPDATE projection_turns SET completed_at = ${DateTime.formatIso(yield* DateTime.now)}
        WHERE thread_id = ${threadId} AND turn_id = ${`turn-${messageId}`}`;
    });
  let sequence = 0;
  const recordEvent = (
    threadId: ThreadId,
    kind:
      | "thread.turn-start-requested"
      | "thread.turn-interrupt-requested"
      | "thread.session-stop-requested",
    options: { readonly messageId?: string; readonly actor?: "client" | "server" } = {},
  ) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const id = `restart-event-${++sequence}`;
      yield* sql`INSERT INTO orchestration_events
        (event_id,aggregate_kind,stream_id,stream_version,event_type,occurred_at,command_id,actor_kind,payload_json,metadata_json)
        VALUES (${id},'thread',${threadId},${sequence},${kind},${DateTime.formatIso(yield* DateTime.now)},
          ${id},${options.actor ?? "client"},
          ${yield* encodeUnknownJson({ threadId, messageId: options.messageId })},'{}')`;
    });
  /** Starts a new scheduler over the same database, as Solla does when it opens again. */
  const restart = Effect.gen(function* () {
    resetProcessShutdownForTesting();
    yield* TestClock.adjust(Duration.seconds(20));
    return yield* makeScheduler;
  });
  type Restarted = Effect.Success<typeof restart>;
  const pastGrace = (scheduler: Restarted, graceMs = VIBE_RESTART_RESUME_GRACE_MS) =>
    Effect.gen(function* () {
      yield* scheduler.drain;
      yield* TestClock.adjust(Duration.millis(graceMs + 1));
      yield* scheduler.drain;
      yield* scheduler.drain;
    });
  afterEach(() => resetProcessShutdownForTesting());

  for (const state of ["interrupted", "incomplete"] as const) {
    it.effect(
      `keeps a builder at work after a ${state === "interrupted" ? "clean quit" : "crash"}`,
      () => {
        const world = newWorld();
        return Effect.gen(function* () {
          const boards = yield* setUp;
          yield* boards.updateBoard({ projectId, maxConcurrentAgents: 1 });
          const item = yield* startItem(world);
          const waiting = yield* boards.createItem({
            projectId,
            title: "Never started",
            description: "",
            priority: "blocker",
          });
          assert.ok(item.workerThreadId && item.promptMessageId);
          if (state === "interrupted") markProcessShuttingDown();
          yield* cutShort(world, item.workerThreadId, item.promptMessageId, state);
          if (state === "interrupted") {
            // The old server still runs while its chats close, and must not read that as a stop.
            yield* drainSettled;
            yield* drainSettled;
            assert.deepStrictEqual(yield* getItem(item.itemId), item);
          }

          const restarted = yield* restart;
          yield* pastGrace(restarted);
          yield* pastGrace(restarted);
          const resumed = yield* getItem(item.itemId);
          assert.strictEqual(resumed.status, "working");
          assert.isNull(resumed.attention);
          assert.strictEqual(resumed.workerThreadId, item.workerThreadId);
          assert.strictEqual((yield* getItem(waiting.itemId)).status, "queued");
          const sent = turnStarts(world);
          assert.lengthOf(sent, 2);
          assert.strictEqual(sent[1]?.threadId, item.workerThreadId);
          assert.include(sent[1]?.message.text ?? "", "Solla restarted while this Vibe item");
        }).pipe(Effect.provide(makeLayer(world)));
      },
    );
  }

  it.effect(
    "keeps the board going after a terminal hang-up, which leaves the server running",
    () => {
      const world = newWorld();
      return Effect.gen(function* () {
        const boards = yield* setUp;
        yield* Effect.acquireRelease(
          Effect.sync(() => watchProcessShutdown("linux")),
          (unwatch) => Effect.sync(unwatch),
        );
        process.emit("SIGHUP");
        const { itemId } = yield* boards.createItem({ projectId, title: "Next", description: "" });
        yield* drainSettled;
        yield* drainSettled;
        assert.strictEqual((yield* getItem(itemId)).status, "working");
      }).pipe(Effect.scoped, Effect.provide(makeLayer(world)));
    },
  );

  it.effect("sends nothing while the chat's own startup resume is on its way", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      yield* setUp;
      const item = yield* startItem(world);
      const threadId = item.workerThreadId!;
      yield* cutShort(world, threadId, item.promptMessageId!, "incomplete");
      const restarted = yield* restart;
      world.shells.set(threadId, {
        ...world.shells.get(threadId)!,
        pendingWork: { kind: "startup-resume" } as never,
      });
      yield* pastGrace(restarted);
      yield* pastGrace(restarted);
      assert.lengthOf(turnStarts(world), 1);
      assert.strictEqual((yield* getItem(item.itemId)).status, "working");
    }).pipe(Effect.provide(makeLayer(world)));
  });

  for (const stop of ["thread.turn-interrupt-requested", "thread.session-stop-requested"] as const)
    for (const state of ["interrupted", "incomplete"] as const)
      it.effect(`honours a person's ${stop} before a restart (${state})`, () => {
        const world = newWorld();
        return Effect.gen(function* () {
          const boards = yield* setUp;
          const item = yield* startItem(world);
          const threadId = item.workerThreadId!;
          const messageId = item.promptMessageId!;
          yield* boards.updateBoard({ projectId, autoDequeue: false });
          yield* recordEvent(threadId, "thread.turn-start-requested", { messageId });
          // A follow-up the running turn took in must not hide the Stop after it.
          yield* recordEvent(threadId, "thread.turn-start-requested", { messageId: "follow-up" });
          const sql = yield* SqlClient.SqlClient;
          yield* sql`INSERT INTO projection_thread_activities
            (activity_id,thread_id,turn_id,kind,tone,summary,payload_json,created_at)
            VALUES ('delivered',${threadId},${`turn-${messageId}`},'message.delivered','info','',
              '{"messageId":"follow-up"}',${DateTime.formatIso(yield* DateTime.now)})`;
          yield* recordEvent(threadId, stop);
          yield* cutShort(world, threadId, messageId, state);
          yield* pastGrace(yield* restart);
          const stopped = yield* getItem(item.itemId);
          assert.strictEqual(stopped.status, "queued");
          assert.isNull(stopped.attention);
          assert.isUndefined(stopped.restartCutAt);
          assert.lengthOf(turnStarts(world), 1);
        }).pipe(Effect.provide(makeLayer(world)));
      });

  it.effect("resumes a builder whose stale session the server itself ended", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      yield* setUp;
      const item = yield* startItem(world);
      const threadId = item.workerThreadId!;
      const messageId = item.promptMessageId!;
      yield* recordEvent(threadId, "thread.turn-start-requested", { messageId });
      yield* recordEvent(threadId, "thread.session-stop-requested", { actor: "server" });
      yield* cutShort(world, threadId, messageId, "incomplete");
      yield* pastGrace(yield* restart);
      assert.strictEqual((yield* getItem(item.itemId)).status, "working");
      assert.lengthOf(turnStarts(world), 2);
    }).pipe(Effect.provide(makeLayer(world)));
  });

  it.effect("resumes an advisor where it left off", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      const boards = yield* setUp;
      const scheduler = yield* VibeScheduler;
      yield* boards.updateBoard({
        projectId,
        advisorModelSelection: {
          instanceId: ProviderInstanceId.make("advisor-provider"),
          model: "advisor-deep",
        },
      });
      const { itemId } = yield* boards.createItem({ projectId, title: "Advised", description: "" });
      yield* scheduler.drain;
      yield* scheduler.drain;
      yield* scheduler.drain;
      const advising = yield* getItem(itemId);
      const threadId = advising.advisorThreadId!;
      yield* cutShort(world, threadId, advising.advisorPromptMessageId!, "interrupted");
      const before = turnStarts(world).length;
      yield* pastGrace(yield* restart);
      const resumed = yield* getItem(itemId);
      assert.strictEqual(resumed.status, "working");
      assert.strictEqual(resumed.advisorThreadId, threadId);
      assert.lengthOf(turnStarts(world), before + 1);
      assert.strictEqual(lastTurnStart(world).threadId, threadId);
    }).pipe(Effect.provide(makeLayer(world)));
  });

  it.effect("keeps every working item ahead of queued ones, within the agent limit", () =>
    withReviewerEditRepo((world) =>
      Effect.gen(function* () {
        const boards = yield* setUp;
        yield* boards.updateBoard({ projectId, maxConcurrentAgents: 2 });
        const working = [yield* startItem(world, "First"), yield* startItem(world, "Second")];
        const queued = [];
        for (const title of ["Third", "Fourth"])
          queued.push(
            yield* boards.createItem({ projectId, title, description: "", priority: "blocker" }),
          );
        markProcessShuttingDown();
        for (const item of working)
          yield* cutShort(world, item.workerThreadId!, item.promptMessageId!, "interrupted");
        yield* drainSettled;
        const restarted = yield* restart;
        yield* pastGrace(restarted);
        yield* pastGrace(restarted);
        for (const item of working) {
          assert.strictEqual((yield* getItem(item.itemId)).status, "working");
          assert.lengthOf(
            turnStarts(world).filter((command) => command.threadId === item.workerThreadId),
            2,
          );
        }
        for (const item of queued)
          assert.strictEqual((yield* getItem(item.itemId)).status, "queued");
      }),
    ),
  );

  it.effect("names the restart when it cannot resume, and Retry goes first", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      const boards = yield* setUp;
      const store = yield* VibeStore;
      yield* boards.updateBoard({ projectId, maxConcurrentAgents: 1 });
      const item = yield* startItem(world);
      yield* store.saveItem({ ...item, promptAttempts: VIBE_MAX_PROMPT_RETRIES });
      yield* cutShort(world, item.workerThreadId!, item.promptMessageId!, "interrupted");
      const restarted = yield* restart;
      yield* pastGrace(restarted, VIBE_NO_SUBMIT_GRACE_MS);
      const cut = yield* getItem(item.itemId);
      assert.strictEqual(cut.status, "needs-you");
      assert.strictEqual(cut.attention?.message, restartCutMessage("builder"));
      assert.lengthOf(turnStarts(world), 1);

      yield* boards.updateBoard({ projectId, autoDequeue: false });
      const urgent = yield* boards.createItem({
        projectId,
        title: "Urgent but never started",
        description: "",
        priority: "blocker",
      });
      yield* boards.retryItem(item.itemId, "front");
      const now = DateTime.formatIso(yield* DateTime.now);
      const next = store.nextQueuedItemId(projectId, now);
      assert.strictEqual(yield* next, item.itemId);

      // Only a ticket with priority resource allocation comes before it.
      const hold = yield* getItem(urgent.itemId);
      yield* store.saveItem({
        ...hold,
        schedule: { kind: "interval", everyMinutes: 60, priority: true },
      });
      assert.strictEqual(yield* next, urgent.itemId);

      // A merge hold still comes before it.
      yield* store.saveItem({ ...hold, mergePriority: true });
      assert.strictEqual(yield* next, urgent.itemId);
      yield* store.saveItem(hold);

      // Moving it by hand gives up the place, and so does running again.
      yield* boards.moveItem({ itemId: item.itemId, beforeItemId: null });
      assert.strictEqual(yield* next, urgent.itemId);
      yield* store.saveItem({ ...cut, status: "queued", attention: null });
      assert.strictEqual(yield* next, item.itemId);
      yield* store.saveItem({ ...cut, status: "working", attention: null });
      yield* store.saveItem({ ...(yield* getItem(item.itemId)), status: "queued" });
      assert.strictEqual(yield* next, urgent.itemId);
    }).pipe(Effect.provide(makeLayer(world)));
  });

  it.effect("names the restart when the resume itself was never delivered", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      yield* setUp;
      const item = yield* startItem(world);
      yield* cutShort(world, item.workerThreadId!, item.promptMessageId!, "incomplete");
      const restarted = yield* restart;
      yield* pastGrace(restarted);
      assert.lengthOf(turnStarts(world), 2);
      for (let attempt = 0; attempt <= VIBE_MAX_PROMPT_RETRIES; attempt++) {
        yield* TestClock.adjust(Duration.minutes(30));
        yield* restarted.drain;
      }
      const cut = yield* getItem(item.itemId);
      assert.strictEqual(cut.status, "needs-you");
      assert.include(cut.attention?.message ?? "", restartCutMessage("builder"));
      assert.ok(cut.restartCutAt);
    }).pipe(Effect.provide(makeLayer(world)));
  });

  it.effect("names the restart when a review cannot resume", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      yield* setUp;
      const store = yield* VibeStore;
      const item = yield* startItem(world);
      const review = yield* handInAndOpenReview(world, item.itemId);
      yield* cutShort(world, review.reviewerThreadId, review.promptMessageId, "interrupted");
      yield* store.saveReview({ ...review, promptAttempts: VIBE_MAX_PROMPT_RETRIES });
      yield* pastGrace(yield* restart);
      const cut = yield* getItem(item.itemId);
      assert.strictEqual(cut.status, "needs-you");
      assert.strictEqual(cut.attention?.message, restartCutMessage("reviewer"));
      assert.ok(cut.restartCutAt);
    }).pipe(Effect.provide(makeLayer(world)));
  });
});

describe("scheduler stall", () => {
  /** Lets a board stream take a published change, pass its coalescing window and emit. */
  const flushPushes = Effect.gen(function* () {
    for (let i = 0; i < 20; i++) yield* Effect.yieldNow;
    yield* Effect.promise(() => NodeTimersPromises.setImmediate());
    yield* TestClock.adjust(Duration.millis(250));
    for (let i = 0; i < 20; i++) yield* Effect.yieldNow;
    yield* Effect.promise(() => NodeTimersPromises.setImmediate());
  });

  /** Stalls the item's next builder-chat read until `release` completes. */
  const stallNextStep = Effect.fn("test.stallNextStep")(function* (
    world: World,
    threadId: ThreadId,
    uninterruptible = true,
  ) {
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    world.stallShellOnce = { threadId, entered, release, uninterruptible };
    return { entered, release };
  });

  it.effect("reports a step on the board only once it outlives the bound, and clears it", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      const boards = yield* setUp;
      const scheduler = yield* VibeScheduler;
      const item = yield* startItem(world);
      assert.ok(item.workerThreadId);
      const { entered, release } = yield* stallNextStep(world, item.workerThreadId);
      yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined));
      const startedAt = DateTime.formatIso(yield* DateTime.now);

      const pass = yield* Effect.forkChild(scheduler.drain);
      yield* Deferred.await(entered);
      yield* TestClock.adjust(Duration.millis(VIBE_SCHEDULER_STALL_MS));
      assert.isUndefined((yield* boards.snapshot(projectId)).schedulerStall);
      assert.isUndefined((yield* boards.overview).schedulerStall);

      yield* TestClock.adjust(Duration.seconds(1));
      const stall = {
        since: startedAt,
        phase: "item" as const,
        itemId: item.itemId,
        itemStatus: "working" as const,
      };
      assert.deepStrictEqual((yield* boards.snapshot(projectId)).schedulerStall, stall);
      assert.deepStrictEqual((yield* boards.overview).schedulerStall, stall);

      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(pass);
      for (let i = 0; i < 4; i++) yield* Effect.yieldNow;
      assert.isUndefined((yield* boards.snapshot(projectId)).schedulerStall);
    }).pipe(Effect.scoped, Effect.provide(makeLayer(world)));
  });

  it.effect("pushes open boards once when a stall starts and once when it clears", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      const boards = yield* setUp;
      const scheduler = yield* VibeScheduler;
      const item = yield* startItem(world);
      assert.ok(item.workerThreadId);
      const pushes: Array<boolean> = [];
      const subscribed = yield* Deferred.make<void>();
      yield* boards.boardStream(projectId).pipe(
        Stream.runForEach(({ snapshot }) =>
          Effect.sync(() => pushes.push(snapshot.schedulerStall !== undefined)).pipe(
            Effect.andThen(Deferred.succeed(subscribed, undefined)),
          ),
        ),
        Effect.forkScoped,
      );
      // Its first snapshot must not take the stalled read meant for the pass.
      yield* Deferred.await(subscribed);
      const { entered, release } = yield* stallNextStep(world, item.workerThreadId);
      yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined));
      const pass = yield* Effect.forkChild(scheduler.drain);
      yield* Deferred.await(entered);
      yield* TestClock.adjust(Duration.millis(VIBE_SCHEDULER_STALL_MS - 60_000));
      yield* scheduler.checkStall;
      yield* flushPushes;
      assert.notInclude(pushes, true);
      const beforeBound = pushes.length;

      yield* TestClock.adjust(Duration.millis(60_000 + VIBE_SCHEDULER_STALL_CHECK_MS));
      yield* scheduler.checkStall;
      for (let attempt = 0; attempt < 100 && pushes.length === beforeBound; attempt++) {
        if (attempt > 0) yield* Effect.promise(() => NodeTimersPromises.setTimeout(10));
        yield* flushPushes;
      }
      yield* scheduler.checkStall;
      yield* flushPushes;
      assert.deepStrictEqual(pushes.slice(beforeBound), [true]);

      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(pass);
      yield* flushPushes;
      const afterPass = pushes.length;
      yield* scheduler.checkStall;
      for (let attempt = 0; attempt < 100 && pushes.length === afterPass; attempt++) {
        if (attempt > 0) yield* Effect.promise(() => NodeTimersPromises.setTimeout(10));
        yield* flushPushes;
      }
      assert.deepStrictEqual(pushes.slice(afterPass), [false]);
    }).pipe(Effect.scoped, Effect.provide(makeLayer(world)));
  });

  it.effect("repeats the stall warning every 10 minutes while stuck", () => {
    const world = newWorld();
    const warnings: Array<string> = [];
    const logger = Logger.make(({ message }) => {
      if (JSON.stringify(message).includes("vibe.scheduler.stalled")) {
        warnings.push(JSON.stringify(message));
      }
    });
    return Effect.gen(function* () {
      yield* setUp;
      const scheduler = yield* VibeScheduler;
      const item = yield* startItem(world);
      assert.ok(item.workerThreadId);
      const { entered, release } = yield* stallNextStep(world, item.workerThreadId);
      yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined));
      yield* Effect.forkChild(scheduler.drain);
      yield* Deferred.await(entered);

      yield* TestClock.adjust(Duration.millis(VIBE_SCHEDULER_STALL_MS + 1_000));
      yield* scheduler.checkStall;
      assert.lengthOf(warnings, 1);
      assert.include(warnings[0], item.itemId);
      yield* TestClock.adjust(Duration.millis(VIBE_SCHEDULER_STALL_RELOG_MS - 60_000));
      yield* scheduler.checkStall;
      assert.lengthOf(warnings, 1);
      yield* TestClock.adjust(Duration.millis(60_000));
      yield* scheduler.checkStall;
      assert.lengthOf(warnings, 2);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        makeLayer(world).pipe(
          Layer.provideMerge(Logger.layer([logger], { mergeWithExisting: false })),
        ),
      ),
    );
  });

  it.effect("clears the step when the pass is interrupted", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      const boards = yield* setUp;
      const scheduler = yield* VibeScheduler;
      const item = yield* startItem(world);
      assert.ok(item.workerThreadId);
      const { entered } = yield* stallNextStep(world, item.workerThreadId, false);
      const pass = yield* Effect.forkChild(scheduler.drain);
      yield* Deferred.await(entered);
      yield* Fiber.interrupt(pass);
      yield* TestClock.adjust(Duration.millis(VIBE_SCHEDULER_STALL_MS + 1_000));
      assert.isNull(yield* boards.schedulerStall);
    }).pipe(Effect.provide(makeLayer(world)));
  });

  it.effect("interrupts and clears an interruptible stuck step at the step timeout", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      const boards = yield* setUp;
      const scheduler = yield* VibeScheduler;
      const store = yield* VibeStore;
      const item = yield* startItem(world);
      assert.ok(item.workerThreadId);
      const { entered } = yield* stallNextStep(world, item.workerThreadId, false);
      const pass = yield* Effect.forkChild(scheduler.drain);
      yield* Deferred.await(entered);

      yield* TestClock.adjust(Duration.millis(VIBE_SCHEDULER_STEP_TIMEOUT_MS));
      yield* Fiber.join(pass);
      for (let i = 0; i < 4; i++) yield* Effect.yieldNow;

      // The interruptible fiber terminated cleanly, so the stall banner never fires.
      yield* TestClock.adjust(Duration.millis(VIBE_SCHEDULER_STALL_MS + 1_000));
      assert.isNull(yield* boards.schedulerStall);
      const notes = yield* store.listItemNotes(item.itemId, 10);
      assert.isTrue(
        notes.some((entry) => entry.text.includes("Scheduler step timed out")),
        "expected a timeout note on the item",
      );
    }).pipe(Effect.provide(makeLayer(world)));
  });

  it.effect(
    "isolates an uninterruptible stuck step so another item starts review and the stuck item is never stepped concurrently",
    () =>
      withReviewerEditRepo((world) =>
        Effect.gen(function* () {
          const boards = yield* setUp;
          const scheduler = yield* VibeScheduler;
          const store = yield* VibeStore;
          yield* boards.updateBoard({ projectId, maxConcurrentAgents: 2 });

          const stuckItem = yield* startItem(world);
          yield* TestClock.adjust(Duration.seconds(1));
          const second = yield* boards.createItem({
            projectId,
            title: "Second item ready for review",
            description: "Ship the change.",
          });
          yield* scheduler.drain;
          yield* scheduler.drain;
          const handedInItem = yield* getItem(second.itemId);
          assert.strictEqual(handedInItem.status, "working");
          assert.ok(stuckItem.workerThreadId && handedInItem.workerThreadId);
          assert.ok(handedInItem.promptMessageId);

          // Hand in the second item and settle its builder turn so it is ready to start review.
          yield* submitInspected({
            threadId: handedInItem.workerThreadId,
            summary: "Ready for independent review.",
          });
          yield* settleTurn(world, {
            threadId: handedInItem.workerThreadId,
            messageId: handedInItem.promptMessageId,
            state: "completed",
          });
          // First drain registers settleSeen for the second item; advance past the settle window.
          yield* scheduler.drain;
          yield* TestClock.adjust(Duration.millis(VIBE_SETTLE_STABLE_MS));

          // Now make the first item's next step hang forever and ignore interruption.
          let stuckStepReads = 0;
          world.onShellRead = (threadId) => {
            if (threadId === stuckItem.workerThreadId) stuckStepReads += 1;
          };
          const { entered, release } = yield* stallNextStep(world, stuckItem.workerThreadId, true);
          yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined));

          const pass = yield* Effect.forkChild(scheduler.drain);
          yield* Deferred.await(entered);
          assert.strictEqual(stuckStepReads, 1);

          // Advance to the step timeout: stuckItem detaches without awaiting interruption,
          // and the same pass continues to handedInItem and starts its review.
          yield* TestClock.adjust(Duration.millis(VIBE_SCHEDULER_STEP_TIMEOUT_MS));
          yield* Fiber.join(pass);

          const afterFirstPass = yield* getItem(handedInItem.itemId);
          assert.strictEqual(afterFirstPass.status, "reviewing");
          assert.lengthOf(yield* store.listItemReviews(handedInItem.itemId), 1);

          // Run another drain while stuckItem's old fiber is STILL alive:
          // stuckItem must be skipped (never stepped concurrently), and the reviewer prompt dispatches.
          const readsBeforeSecondDrain = stuckStepReads;
          yield* scheduler.drain;
          assert.strictEqual(
            stuckStepReads,
            readsBeforeSecondDrain,
            "stuck item must not be stepped concurrently while its old fiber is still running",
          );
          const notes = yield* store.listItemNotes(stuckItem.itemId, 10);
          assert.isTrue(
            notes.some((entry) => entry.text.includes("Scheduler step timed out")),
            "stuck item should record a system note when its step times out",
          );
          // Recovery must never stop the provider session or prune chat history.
          assert.isFalse(
            world.commands.some(
              (cmd) =>
                cmd.type === "thread.turn.interrupt" && cmd.threadId === stuckItem.workerThreadId,
            ),
          );

          // Past the 15-minute stall threshold, the stuck detached fiber still surfaces on the banner.
          yield* TestClock.adjust(
            Duration.millis(VIBE_SCHEDULER_STALL_MS - VIBE_SCHEDULER_STEP_TIMEOUT_MS + 1_000),
          );
          assert.deepStrictEqual((yield* boards.schedulerStall)?.itemId, stuckItem.itemId);

          // Once the old fiber finally exits, the stall clears and the item can be stepped again.
          yield* Deferred.succeed(release, undefined);
          for (let i = 0; i < 6; i++) yield* Effect.yieldNow;
          assert.isNull(yield* boards.schedulerStall);
          yield* scheduler.drain;
          assert.isAbove(stuckStepReads, readsBeforeSecondDrain);
        }).pipe(Effect.scoped),
      ),
  );

  it.effect(
    "keeps merges serialized when a merging item hangs uninterruptibly while another item starts review",
    () =>
      withReviewerEditRepo((world) =>
        Effect.gen(function* () {
          const boards = yield* setUp;
          const scheduler = yield* VibeScheduler;
          const store = yield* VibeStore;
          yield* boards.updateBoard({
            projectId,
            maxConcurrentAgents: 3,
            autoReleaseReview: false,
          });

          // Create three items in their own worktrees (distinct startedAt ensures deterministic order: itemA -> itemB -> itemC).
          const itemA = yield* startItem(world);
          yield* TestClock.adjust(Duration.seconds(1));
          const createdB = yield* boards.createItem({
            projectId,
            title: "Second merging item",
            description: "Add feature B.",
          });
          const createdC = yield* boards.createItem({
            projectId,
            title: "Third working item",
            description: "Ready for review.",
          });
          yield* scheduler.drain;
          yield* scheduler.drain;
          yield* scheduler.drain;
          const itemB = yield* getItem(createdB.itemId);
          const itemC = yield* getItem(createdC.itemId);
          assert.ok(itemA.worktreePath && itemB.worktreePath && itemC.worktreePath);
          assert.ok(itemC.workerThreadId && itemC.promptMessageId);

          // Commit distinct changes on itemA and itemB, then accept both into `merging`.
          NodeFS.writeFileSync(NodePath.join(itemA.worktreePath, "feature-a.txt"), "feature A\n");
          assert.strictEqual(runGit(itemA.worktreePath, ["add", "feature-a.txt"]).exitCode, 0);
          assert.strictEqual(
            runGit(itemA.worktreePath, ["commit", "-m", "Add feature A"]).exitCode,
            0,
          );
          NodeFS.writeFileSync(NodePath.join(itemB.worktreePath, "feature-b.txt"), "feature B\n");
          assert.strictEqual(runGit(itemB.worktreePath, ["add", "feature-b.txt"]).exitCode, 0);
          assert.strictEqual(
            runGit(itemB.worktreePath, ["commit", "-m", "Add feature B"]).exitCode,
            0,
          );
          yield* boards.acceptItem({ itemId: itemA.itemId });
          yield* boards.acceptItem({ itemId: itemB.itemId });
          assert.strictEqual((yield* getItem(itemA.itemId)).status, "merging");
          assert.strictEqual((yield* getItem(itemB.itemId)).status, "merging");

          // Hand in itemC and let it pass the settle window so it is ready to start review.
          yield* submitInspected({
            threadId: itemC.workerThreadId,
            summary: "Feature C ready for review.",
          });
          yield* settleTurn(world, {
            threadId: itemC.workerThreadId,
            messageId: itemC.promptMessageId,
            state: "completed",
          });
          // Prime settleSeen for itemC without stepping itemA/itemB by temporarily checking after stall setup:
          // Actually stall itemA on its very first git merge call while itemC primes, then advance and drain!
          const entered = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined));

          let stalledOnce = false;
          const activeMergeWorktrees = new Map<string, number>();
          let maxConcurrentMergeWorktrees = 0;
          let itemBMergeAttemptsWhileStuck = 0;
          const worktreeA = itemA.worktreePath;
          const worktreeB = itemB.worktreePath;

          world.onGitExecute = ({ cwd, args }) => {
            const isMergeWorktree = cwd === worktreeA || cwd === worktreeB;
            if (!isMergeWorktree) return Effect.void;
            return Effect.acquireUseRelease(
              Effect.gen(function* () {
                if (cwd === worktreeB && stalledOnce && !(yield* Deferred.isDone(release))) {
                  itemBMergeAttemptsWhileStuck += 1;
                }
                activeMergeWorktrees.set(cwd, (activeMergeWorktrees.get(cwd) ?? 0) + 1);
                maxConcurrentMergeWorktrees = Math.max(
                  maxConcurrentMergeWorktrees,
                  activeMergeWorktrees.size,
                );
              }),
              () =>
                Effect.gen(function* () {
                  if (!stalledOnce && cwd === worktreeA && args[0] === "rev-parse") {
                    stalledOnce = true;
                    yield* Deferred.succeed(entered, undefined);
                    yield* Effect.uninterruptible(Deferred.await(release));
                  }
                }),
              () =>
                Effect.sync(() => {
                  const next = (activeMergeWorktrees.get(cwd) ?? 1) - 1;
                  if (next <= 0) activeMergeWorktrees.delete(cwd);
                  else activeMergeWorktrees.set(cwd, next);
                }),
            );
          };

          // Pass 1: itemA enters stepMerging (holding the merge lock) and stalls uninterruptibly.
          // After VIBE_SCHEDULER_STEP_TIMEOUT_MS, itemA detaches, itemB is skipped by the merge lock,
          // and itemC observes its settled turn.
          const pass1 = yield* Effect.forkChild(scheduler.drain);
          yield* Deferred.await(entered);
          yield* TestClock.adjust(Duration.millis(VIBE_SCHEDULER_STEP_TIMEOUT_MS));
          yield* Fiber.join(pass1);

          // Advance past itemC's settle window and run pass 2 while itemA is STILL stuck in stepMerging.
          yield* TestClock.adjust(Duration.millis(VIBE_SETTLE_STABLE_MS));
          yield* scheduler.drain;

          // itemC started review, itemB did NOT enter git merge while itemA holds the merge lock,
          // and merges never ran concurrently!
          assert.strictEqual((yield* getItem(itemC.itemId)).status, "reviewing");
          assert.lengthOf(yield* store.listItemReviews(itemC.itemId), 1);
          assert.strictEqual((yield* getItem(itemB.itemId)).status, "merging");
          assert.strictEqual(
            itemBMergeAttemptsWhileStuck,
            0,
            "second merging item must wait while the stuck merge holds the merge lock",
          );
          assert.strictEqual(maxConcurrentMergeWorktrees, 1);
          // The hung merge does not sit on Merging…: the owner gets it in Needs you.
          const hung = yield* getItem(itemA.itemId);
          assert.strictEqual(hung.status, "needs-you");
          assert.strictEqual(hung.attention?.kind, "merge-blocked");
          assert.include(hung.attention?.message ?? "", "did not finish within");

          // Release itemA's stuck fiber: its merge lock and in-flight guard release cleanly.
          yield* Deferred.succeed(release, undefined);
          for (let i = 0; i < 6; i++) yield* Effect.yieldNow;
          assert.isNull(yield* boards.schedulerStall);

          // The released step sees itemA was stopped and leaves main alone; itemB lands.
          yield* scheduler.drain;
          assert.strictEqual((yield* getItem(itemA.itemId)).status, "needs-you");
          assert.strictEqual((yield* getItem(itemB.itemId)).status, "done");
          assert.isFalse(NodeFS.existsSync(NodePath.join(world.workspaceRoot, "feature-a.txt")));
          // Retry merge then lands itemA.
          yield* boards.retryItem(itemA.itemId, "front");
          yield* scheduler.drain;
          assert.strictEqual((yield* getItem(itemA.itemId)).status, "done");
          assert.strictEqual(maxConcurrentMergeWorktrees, 1);
          assert.isTrue(NodeFS.existsSync(NodePath.join(world.workspaceRoot, "feature-a.txt")));
          assert.isTrue(NodeFS.existsSync(NodePath.join(world.workspaceRoot, "feature-b.txt")));
          const itemANotes = yield* store.listItemNotes(itemA.itemId, 20);
          assert.isTrue(
            itemANotes.some((entry) => entry.text.includes("Scheduler step timed out")),
          );
          assert.isTrue(itemANotes.some((entry) => entry.text.includes("did not finish within")));
        }).pipe(Effect.scoped),
      ),
  );

  it.effect(
    "serializes queued deploys on the same project in the same pass when the first deploy detaches on timeout",
    () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const scheduler = yield* VibeScheduler;
          const store = yield* VibeStore;
          yield* boards.updateBoard({ projectId, deployQueuePolicy: "newest" });

          // Create a second branch so two queued deploys on the same project have distinct
          // scopes and both return "ready" from queuedDeployOrder.
          assert.strictEqual(
            runGit(world.workspaceRoot, ["branch", "release-b", "main"]).exitCode,
            0,
          );

          const release1Id = VibeReleaseId.make("stall-deploy-1");
          const release2Id = VibeReleaseId.make("stall-deploy-2");
          const t1 = DateTime.formatIso(yield* DateTime.now);
          yield* store.insertRelease(
            makeInitialReleaseRecord({
              releaseId: release1Id,
              projectId,
              baseBranch: "main",
              releaseVersion: "v1.0.0" as NonNullable<
                ReturnType<typeof makeInitialReleaseRecord>["releaseVersion"]
              >,
              status: "shipped",
              autoApproved: false,
              itemIds: [],
              itemTitles: [],
              landedCommits: [],
              createdAt: t1,
              shippedAt: t1,
            }),
          );
          yield* TestClock.adjust(Duration.seconds(1));
          const t2 = DateTime.formatIso(yield* DateTime.now);
          yield* store.insertRelease(
            makeInitialReleaseRecord({
              releaseId: release2Id,
              projectId,
              baseBranch: "release-b",
              releaseVersion: "v1.0.1" as NonNullable<
                ReturnType<typeof makeInitialReleaseRecord>["releaseVersion"]
              >,
              status: "shipped",
              autoApproved: false,
              itemIds: [],
              itemTitles: [],
              landedCommits: [],
              createdAt: t2,
              shippedAt: t2,
            }),
          );
          yield* boards.deployRelease({ releaseId: release1Id });
          yield* boards.deployRelease({ releaseId: release2Id });

          // Stall release1 uninterruptibly inside pinDeploy (before thread.create and before
          // runningDeployProjects.add) so the deploy detaches mid-pass.
          const entered = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined));
          let stalledOnce = false;
          world.onGitExecute = ({ args }) =>
            Effect.gen(function* () {
              if (
                !stalledOnce &&
                args[0] === "rev-parse" &&
                args.includes("refs/heads/main^{commit}")
              ) {
                stalledOnce = true;
                yield* Deferred.succeed(entered, undefined);
                yield* Effect.uninterruptible(Deferred.await(release));
              }
            });

          // Pass 1: release1 detaches at VIBE_SCHEDULER_STEP_TIMEOUT_MS; release2 MUST NOT
          // launch concurrently in the same pass while release1's detached fiber is still running.
          const pass1 = yield* Effect.forkChild(scheduler.drain);
          yield* Deferred.await(entered);
          yield* TestClock.adjust(Duration.millis(VIBE_SCHEDULER_STEP_TIMEOUT_MS));
          yield* Fiber.join(pass1);

          const deployCreates = () =>
            world.commands.filter(
              (cmd): cmd is Extract<OrchestrationCommand, { type: "thread.create" }> =>
                cmd.type === "thread.create" && isVibeDeployThreadId(cmd.threadId),
            );
          assert.lengthOf(
            deployCreates(),
            0,
            "second queued deploy on the same project must not start in the same pass",
          );
          assert.strictEqual(
            Option.getOrThrow(yield* store.getRelease(release2Id)).deployStatus,
            "queued",
          );

          // A second drain while release1 is still stuck must also keep release2 queued.
          yield* scheduler.drain;
          assert.strictEqual(
            Option.getOrThrow(yield* store.getRelease(release2Id)).deployStatus,
            "queued",
          );

          // Release release1's stuck fiber; once it unwinds, the next drain runs at most one deploy at a time.
          yield* Deferred.succeed(release, undefined);
          for (let i = 0; i < 6; i++) yield* Effect.yieldNow;
          assert.isNull(yield* boards.schedulerStall);

          yield* scheduler.drain;
          const activeAfter = yield* store.listActiveDeploys();
          const runningAfter = activeAfter.filter((entry) => entry.deployStatus === "running");
          assert.strictEqual(runningAfter.length, 1);
        }).pipe(Effect.scoped),
      ),
  );
});

for (const locked of [false, true]) {
  it.effect(`recovers a missing builder checkout without switching chats (locked=${locked})`, () =>
    withReviewerEditRepo((world) =>
      Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        const first = yield* startItem(world);
        const { workerThreadId: threadId, itemId, worktreePath, promptMessageId } = first;
        assert.ok(threadId && worktreePath && promptMessageId);
        const file = NodePath.join(worktreePath, "app.txt");
        NodeFS.writeFileSync(file, "committed");
        gitOutput(worktreePath, "commit", "-am", "save progress");
        NodeFS.writeFileSync(file, "uncommitted");
        yield* settleTurn(world, {
          threadId,
          messageId: promptMessageId,
          state: "interrupted",
          reply: "recreate the lost edits",
        });
        yield* drainSettled;
        if (!locked) {
          // Two exhausted pickups normally trigger fresh-chat replacement.
          for (let i = 0; i < 2; i++) {
            yield* boards.retryItem(itemId, "front");
            yield* scheduler.drain;
            yield* exhaustBuilder(
              itemId,
              "Gave up after 8 failed attempts: Failed to spawn Codex App Server process for command: codex app-server",
            );
          }
        }
        if (locked) gitOutput(world.workspaceRoot, "worktree", "lock", worktreePath);
        NodeFS.renameSync(worktreePath, worktreePath + "-offline");
        const drive = yield* Effect.promise(() => driveOf(worktreePath));
        const promised = () => listSpacePromises(drive)();
        const during: number[] = [];
        const run = boards.git.run;
        vi.spyOn(boards.git, "run").mockImplementation((cwd, args, options) => {
          if (args[0] === "worktree" && args[1] === "add") during.push(promised());
          return run(cwd, args, options);
        });
        yield* boards.retryItem(itemId, "front");
        yield* scheduler.drain;
        yield* scheduler.drain;
        // The restored checkout holds its room only while Git writes it.
        assert.strictEqual(promised(), 0);
        const current = yield* getItem(itemId);
        assert.strictEqual(current.workerThreadId, threadId);
        if (locked) {
          assert.strictEqual(current.status, "needs-you");
          assert.lengthOf(turnStarts(world), 1);
          assert.isFalse(NodeFS.existsSync(worktreePath));
          return;
        }
        assert.lengthOf(during, 1);
        assert.isAbove(during[0]!, 256 * 1024 ** 2);
        assert.strictEqual(NodeFS.readFileSync(file, "utf8"), "committed");
        assert.strictEqual(gitOutput(worktreePath, "branch", "--show-current"), first.branch);
        assert.lengthOf(turnStarts(world), 4);
        const pickup = lastTurnStart(world);
        assert.strictEqual(pickup.threadId, threadId);
        assert.include(pickup.message.text, "missing worktree");
        assert.include(pickup.message.text, "thread history");
        assert.include(pickup.message.text, "reconstruct");
      }),
    ),
  );
}

for (const erased of [false, true]) {
  it.effect(`reconciles a cancelled builder pickup with prior deletion = ${erased}`, () =>
    withReviewerEditRepo((world) =>
      Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        const sql = yield* SqlClient.SqlClient;
        const first = yield* startItem(world);
        const { workerThreadId: threadId, itemId, worktreePath, promptMessageId } = first;
        assert.ok(threadId && worktreePath && promptMessageId);
        const file = NodePath.join(worktreePath, "app.txt");
        NodeFS.writeFileSync(file, "unfinished work");
        yield* settleTurn(world, {
          threadId,
          messageId: promptMessageId,
          state: "interrupted",
          reply: "keep this context",
        });
        yield* boards.moveItem({ itemId, beforeItemId: null, pauseAutoDequeue: true });
        if (erased) {
          yield* sql`DELETE FROM projection_thread_messages WHERE message_id = ${promptMessageId}`;
        }
        yield* boards.startItem(itemId);
        yield* scheduler.drain;
        const pickup = lastTurnStart(world);
        assert.lengthOf(turnStarts(world), 2);
        assert.include(pickup.message.text, "back up from where it stopped");
        const now = pickup.createdAt;
        const shell = world.shells.get(threadId)!;
        world.shells.set(threadId, {
          ...shell,
          session: {
            threadId,
            status: "starting",
            providerName: "codex",
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
        });
        yield* sql`INSERT INTO thread_work_obligations
          (obligation_id,thread_id,source_turn_id,kind,state,provider_instance_id,blocked_reason,created_at,updated_at)
          VALUES ('pickup',${threadId},${`turn-start:${pickup.message.messageId}`},'active-turn-recovery','cancelled','codex','thread.turn-interrupt-requested',${now},${now})`;
        world.liveBuilder = threadId;
        yield* TestClock.adjust(Duration.millis(VIBE_PROMPT_START_STALL_MS + 1));
        yield* scheduler.drain;
        assert.strictEqual(world.shells.get(threadId)?.session?.status, "starting");
        assert.strictEqual((yield* getItem(itemId)).status, "working");
        delete world.liveBuilder;
        yield* drainSettled;
        assert.strictEqual((yield* getItem(itemId)).attention?.kind, "dispatch-failed");
        assert.strictEqual(world.shells.get(threadId)?.session?.status, "stopped");
        assert.lengthOf(
          world.commands.filter(
            (c) =>
              c.type === "thread.activity.append" &&
              c.activity.kind === "provider.turn.start.failed",
          ),
          1,
        );
        assert.lengthOf(turnStarts(world), 2);
        yield* boards.retryItem(itemId, "front");
        if ((yield* getItem(itemId)).status === "queued") yield* boards.startItem(itemId);
        yield* scheduler.drain;
        yield* scheduler.drain;
        const retry = lastTurnStart(world);
        assert.strictEqual(retry.threadId, threadId);
        assert.notStrictEqual(retry.message.messageId, pickup.message.messageId);
        yield* settleTurn(world, {
          threadId,
          messageId: retry.message.messageId,
          state: "completed",
        });
        yield* submitInspected({ threadId, summary: "Ready." });
        yield* drainSettled;
        assert.strictEqual((yield* getItem(itemId)).status, "reviewing");
        assert.lengthOf(
          turnStarts(world).filter((c) => c.threadId === threadId),
          3,
        );
        assert.strictEqual((yield* getItem(itemId)).worktreePath, worktreePath);
        assert.strictEqual(NodeFS.readFileSync(file, "utf8"), "unfinished work");
        const messages =
          yield* sql`SELECT message_id, text FROM projection_thread_messages WHERE thread_id = ${threadId}`;
        assert.strictEqual(
          messages.some((m) => m.message_id === promptMessageId),
          !erased,
        );
        assert.isTrue(messages.some((m) => m.text === "keep this context"));
      }),
    ),
  );
}

for (const archived of [false, true]) {
  it.effect(
    `recovers an exhausted revision with images when the queued builder is ${archived ? "archived" : "idle"}`,
    () =>
      withReviewerEditRepo((world) =>
        Effect.gen(function* () {
          const boards = yield* setUp;
          const scheduler = yield* VibeScheduler;
          const { itemId } = yield* boards.createItem({
            projectId,
            title: "Settings",
            description: "Build from the mockup.",
            attachments: [mockupUpload],
          });
          yield* scheduler.drain;
          yield* scheduler.drain;
          const original = yield* getItem(itemId);
          assert.ok(original.workerThreadId && original.worktreePath);
          const review = yield* handInAndOpenReview(world, itemId);
          yield* gradeAndSettle(world, review, failingGrades);
          yield* scheduler.drain;
          const file = NodePath.join(original.worktreePath, "app.txt");
          NodeFS.writeFileSync(file, "unfinished work");
          assert.deepStrictEqual(lastTurnStart(world).message.attachments, []);
          yield* exhaustBuilder(itemId);
          yield* boards.retryItem(itemId, "front");
          yield* scheduler.drain;
          assert.strictEqual(lastTurnStart(world).threadId, original.workerThreadId);
          assert.strictEqual((yield* getItem(itemId)).promptSeq, 3);
          yield* exhaustBuilder(itemId);
          const clicks = yield* Effect.all(
            [
              Effect.result(boards.retryItem(itemId, "end")),
              Effect.result(boards.retryItem(itemId, "end")),
            ],
            { concurrency: "unbounded" },
          );
          assert.lengthOf(
            clicks.filter((result) => result._tag === "Success"),
            1,
          );
          if (archived) yield* archiveThread(world, original.workerThreadId);
          const burst = Effect.all([scheduler.drain, scheduler.drain, scheduler.drain], {
            concurrency: "unbounded",
          });
          yield* burst;
          yield* scheduler.drain;
          const next = yield* getItem(itemId);
          assert.ok(next.workerThreadId && next.promptMessageId);
          assert.notStrictEqual(next.workerThreadId, original.workerThreadId);
          assert.isTrue(
            Option.isNone(yield* boards.store.getItemByWorkerThread(original.workerThreadId)),
          );
          assert.strictEqual(
            world.shells.get(original.workerThreadId)?.archivedAt !== null,
            archived,
          );
          yield* Effect.flip(
            boards.submitWork({ threadId: original.workerThreadId, summary: "Stale hand-in" }),
          );
          assert.strictEqual(
            world.shells.get(next.workerThreadId)?.worktreePath,
            original.worktreePath,
          );
          assert.strictEqual(next.branch, original.branch);
          assert.strictEqual(NodeFS.readFileSync(file, "utf8"), "unfinished work");
          const start = lastTurnStart(world);
          assert.strictEqual(start.threadId, next.workerThreadId);
          assert.strictEqual(start.message.messageId, `vibe:${itemId}:4`);
          assert.include(start.message.text, "Build from the mockup.");
          assert.include(start.message.text, "The save button has no label");
          assert.notInclude(start.message.text, "private diagnostic");
          assert.deepStrictEqual(start.message.attachments, original.attachments);
          yield* exhaustBuilder(itemId);
          yield* burst;
          const paused = yield* getItem(itemId);
          assert.include(paused.attention?.message ?? "", "fresh builder");
          assert.lengthOf(
            turnStarts(world).filter((t) => t.threadId === next.workerThreadId),
            1,
          );
          // A manual turn is not proof that the builder received its brief.
          if (archived) {
            yield* settleTurn(world, {
              threadId: next.workerThreadId,
              messageId: "manual",
              state: "completed",
            });
          }
          yield* boards.retryItem(itemId, "front");
          yield* burst;
          const retry = lastTurnStart(world);
          assert.strictEqual(retry.threadId, next.workerThreadId);
          assert.strictEqual(retry.message.messageId, `vibe:${itemId}:5`);
          assert.deepStrictEqual(retry.message.attachments, original.attachments);
          assert.lengthOf(
            turnStarts(world).filter((t) => t.threadId === next.workerThreadId),
            2,
          );
          const sql = yield* SqlClient.SqlClient;
          const at = DateTime.formatIso(yield* DateTime.now);
          if (archived) {
            yield* sql`
              INSERT INTO projection_thread_activities
                (activity_id, thread_id, kind, tone, summary, payload_json, created_at)
              VALUES ('accepted', ${next.workerThreadId}, 'message.delivered', 'info', 'Accepted',
                json_object('messageId', ${retry.message.messageId}), ${at})
            `;
          } else {
            yield* sql`
              INSERT INTO thread_work_obligations
                (obligation_id, thread_id, source_turn_id, kind, state, provider_instance_id,
                 created_at, updated_at)
              VALUES ('accepted', ${next.workerThreadId}, ${`turn-start:${retry.message.messageId}`},
                'active-turn-recovery', 'completed', 'codex', ${at}, ${at})
            `;
          }
          assert.isTrue(yield* boards.store.hasDeliveredBuilderPrompt(next.workerThreadId, itemId));
        }),
      ),
  );
}
