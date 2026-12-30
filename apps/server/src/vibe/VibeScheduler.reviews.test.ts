// @effect-diagnostics nodeBuiltinImport:off - The worktree test builds a throwaway git repository in a temp directory.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  NonNegativeInt,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  VIBE_DEFAULT_MAX_REVIEW_ROUNDS,
  MessageId,
  VibeReleaseId,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  VIBE_MAX_ITEM_ATTACHMENTS,
  VIBE_REVIEW_THREAD_ID_PREFIX,
  VibeItemId,
  VibeReviewId,
  type ModelSelection,
  type OrchestrationThreadShell,
  type UploadChatImageAttachment,
  type VibeDisciplineGrade,
} from "@t3tools/contracts";
import { VIBE_COMPUTER_BUSY_PREFIX } from "@t3tools/shared/vibe";
import { VERIFICATION_ONLY_TAG } from "./reviewEvidence.ts";
import { type RunnerGate } from "./verification/VibeVerification.ts";
import type { HandInTypecheck } from "./verification/handInTypecheck.ts";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { ServerSettingsService } from "../serverSettings.ts";
import { ServerConfig } from "../config.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { VibeStore } from "../persistence/Services/VibeStore.ts";
import { VIBE_FAST_BUILDER_NOTE } from "./vibePrompts.ts";
import { HOST_MEMORY_CACHE_MS } from "./hostMemory.ts";
import { VibeBoards } from "./VibeBoards.ts";
import {
  VIBE_RUNNER_ATTEMPTS_AT_ONCE,
  VIBE_RUNNER_RETRY_MAX_MS,
  VIBE_RUNNER_RETRY_MS,
} from "./computerWaits.ts";
import {
  make as makeScheduler,
  VIBE_POLL_INTERVAL_MS,
  VIBE_SETTLE_STABLE_MS,
  VibeScheduler,
} from "./VibeScheduler.ts";
import {
  type World,
  archiveThread,
  drainSettled,
  failingGrades,
  fakeTypecheck,
  getItem,
  gitOutput,
  gradeAndSettle,
  handInAndOpenReview,
  inspectBuilder,
  lastTurnStart,
  makeBusyRunner,
  makeLayer,
  makeRepository,
  mockupUpload,
  model,
  needsYou,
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

describe("review loop stops", () => {
  const runtimeBrief = "## Acceptance\n- [execution] Targeted typecheck and lint pass";
  const runnerReady: RunnerGate = { provenReceipts: new Map(), blockers: [], available: true };
  // What a reviewer submits when the only gap is runtime proof it cannot obtain.
  const verificationGrades: ReadonlyArray<VibeDisciplineGrade> = [
    { discipline: "Programming", grade: "A", findings: "" },
    {
      discipline: "Verification",
      grade: "A-",
      findings: `${VERIFICATION_ONLY_TAG} C1: no runner receipt or attested CI for this commit.`,
    },
  ];

  const useRuntimeBrief = (itemId: VibeItemId) =>
    Effect.gen(function* () {
      const store = yield* VibeStore;
      yield* store.saveItem({ ...(yield* getItem(itemId)), description: runtimeBrief });
    });

  const gradeVerificationOnly = (
    world: World,
    review: { readonly reviewerThreadId: ThreadId; readonly promptMessageId: string },
  ) =>
    Effect.gen(function* () {
      const boards = yield* VibeBoards;
      const evidence = yield* passingEvidence(review.reviewerThreadId);
      yield* boards.submitReview({
        threadId: review.reviewerThreadId,
        grades: verificationGrades,
        summary: "Only runtime proof is missing.",
        evidence: {
          ...evidence,
          checks: evidence.checks.map((check) => ({
            ...check,
            kind: "execution" as const,
            status: "unavailable" as const,
            steps: "Listed runner commands with vibe_verification",
            result: "No runner or attested CI path can run them here",
            artifact: "vibe_verification listing",
          })),
        },
      });
      yield* settleTurn(world, {
        threadId: review.reviewerThreadId,
        messageId: review.promptMessageId,
        state: "completed",
      });
      yield* drainSettled;
    });

  const reviewsOf = (itemId: VibeItemId) =>
    Effect.gen(function* () {
      const store = yield* VibeStore;
      return yield* store.listItemReviews(itemId);
    });

  it.effect(
    "stops at Needs you when no runner or attested CI can prove a runtime criterion",
    () => {
      const world = newWorld();
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const item = yield* startItem(world);
        yield* useRuntimeBrief(item.itemId);
        const review = yield* handInAndOpenReview(world, item.itemId);
        const starts = turnStarts(world).length;
        yield* gradeVerificationOnly(world, review);
        yield* (yield* VibeScheduler).drain;

        const stopped = yield* getItem(item.itemId);
        assert.strictEqual(stopped.status, "needs-you");
        assert.strictEqual(stopped.attention?.kind, "review-cap");
        const message = stopped.attention?.message ?? "";
        assert.include(message, "neither the verification runner nor attested CI is available");
        assert.match(message, /C1 \([^)]+\) require execution proof/u);
        assert.include(message, "Accept the work manually, supply owner-side evidence");
        // No Builder round and no second review.
        assert.strictEqual(turnStarts(world).length, starts);
        const reviews = yield* reviewsOf(item.itemId);
        assert.deepStrictEqual(
          reviews.map((entry) => [entry.round, entry.status]),
          [[1, "failed"]],
        );
        // The gate still refused it, and the named way out works.
        assert.strictEqual((yield* boards.acceptItem({ itemId: item.itemId })).status, "done");
      }).pipe(Effect.provide(makeLayer(world)));
    },
  );

  // An ad-hoc runner reports available with no configured commands and no blockers.
  it.effect("keeps the loop when an ad-hoc runner with no configured commands can prove it", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      yield* setUp;
      const item = yield* startItem(world);
      yield* useRuntimeBrief(item.itemId);
      const review = yield* handInAndOpenReview(world, item.itemId);
      yield* gradeVerificationOnly(world, review);
      const back = yield* getItem(item.itemId);
      assert.strictEqual(back.status, "working");
      assert.isNull(back.attention);
    }).pipe(Effect.provide(makeLayer(world, { runnerGate: runnerReady })));
  });

  it.effect("keeps the loop for a code finding even without a runner path", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      yield* setUp;
      const item = yield* startItem(world);
      yield* useRuntimeBrief(item.itemId);
      const review = yield* handInAndOpenReview(world, item.itemId);
      const boards = yield* VibeBoards;
      const evidence = yield* passingEvidence(review.reviewerThreadId);
      // The fixture's untagged accessibility finding is a defect, not a verification gap.
      yield* boards.submitReview({
        threadId: review.reviewerThreadId,
        grades: failingGrades,
        summary: "Needs a label.",
        evidence,
      });
      yield* settleTurn(world, {
        threadId: review.reviewerThreadId,
        messageId: review.promptMessageId,
        state: "completed",
      });
      yield* drainSettled;
      assert.strictEqual((yield* getItem(item.itemId)).status, "working");
    }).pipe(Effect.provide(makeLayer(world)));
  });

  it.effect(
    "stops when two graded rounds on the same commit leave only verification findings",
    () =>
      withReviewerEditRepo(
        (world) =>
          Effect.gen(function* () {
            yield* setUp;
            const scheduler = yield* VibeScheduler;
            const item = yield* startItem(world);
            assert.ok(item.worktreePath);
            NodeFS.writeFileSync(NodePath.join(item.worktreePath, "app.txt"), "built");
            yield* useRuntimeBrief(item.itemId);
            const first = yield* handInAndOpenReview(world, item.itemId);
            yield* gradeVerificationOnly(world, first);
            // A runner path exists, so round 1 goes back to the Builder as before.
            assert.strictEqual((yield* getItem(item.itemId)).status, "working");
            yield* scheduler.drain;
            // The Builder holds and hands the same commit in again.
            const second = yield* handInAndOpenReview(world, item.itemId);
            assert.strictEqual(second.round, 2);
            assert.strictEqual(second.reviewedCommit, first.reviewedCommit);
            const starts = turnStarts(world).length;
            yield* gradeVerificationOnly(world, second);
            yield* scheduler.drain;

            const stopped = yield* getItem(item.itemId);
            assert.strictEqual(stopped.status, "needs-you");
            assert.strictEqual(stopped.attention?.kind, "review-cap");
            assert.include(
              stopped.attention?.message ?? "",
              "commit is unchanged since the previous round",
            );
            assert.include(stopped.attention?.message ?? "", "C1");
            assert.strictEqual(turnStarts(world).length, starts);
            assert.lengthOf(yield* reviewsOf(item.itemId), 2);
            // Accepting by hand, one of the named options, lands the worktree.
            const accepted = yield* (yield* VibeBoards).acceptItem({ itemId: item.itemId });
            assert.include(["merging", "ready-to-release"], accepted.status);
          }),
        { runnerGate: runnerReady },
      ),
  );

  it.effect("keeps the loop when the Builder pushes a new commit between rounds", () =>
    withReviewerEditRepo(
      (world) =>
        Effect.gen(function* () {
          yield* setUp;
          const scheduler = yield* VibeScheduler;
          const item = yield* startItem(world);
          assert.ok(item.worktreePath);
          const file = NodePath.join(item.worktreePath, "app.txt");
          NodeFS.writeFileSync(file, "built");
          yield* useRuntimeBrief(item.itemId);
          const first = yield* handInAndOpenReview(world, item.itemId);
          yield* gradeVerificationOnly(world, first);
          yield* scheduler.drain;
          NodeFS.writeFileSync(file, "revised");
          const second = yield* handInAndOpenReview(world, item.itemId);
          assert.notStrictEqual(second.reviewedCommit, first.reviewedCommit);
          yield* gradeVerificationOnly(world, second);
          const back = yield* getItem(item.itemId);
          assert.strictEqual(back.status, "working");
          assert.isNull(back.attention);
        }),
      { runnerGate: runnerReady },
    ),
  );

  const capReached = (itemId: VibeItemId) =>
    Effect.gen(function* () {
      const capped = yield* getItem(itemId);
      assert.strictEqual(capped.status, "needs-you");
      assert.strictEqual(capped.attention?.kind, "review-cap");
      assert.include(capped.attention?.message ?? "", "Review round limit (1) reached");
      return capped;
    });

  /** Puts a working item at the end of a one-round budget, as if round 1 already ran. */
  const exhaustRounds = (itemId: VibeItemId) =>
    Effect.gen(function* () {
      const store = yield* VibeStore;
      const item = yield* getItem(itemId);
      yield* store.saveItem({
        ...item,
        reviewRound: NonNegativeInt.make(1),
        reviewRoundLimit: NonNegativeInt.make(1),
      });
    });

  it.effect("stops at the round limit when the last allowed round fails", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      yield* setUp;
      const store = yield* VibeStore;
      const item = yield* startItem(world);
      yield* store.saveItem({ ...item, reviewRoundLimit: NonNegativeInt.make(1) });
      const review = yield* handInAndOpenReview(world, item.itemId);
      const starts = turnStarts(world).length;
      yield* gradeAndSettle(world, review, failingGrades);
      yield* (yield* VibeScheduler).drain;
      yield* capReached(item.itemId);
      // No revision prompt for a round that would be refused.
      assert.strictEqual(turnStarts(world).length, starts);
      assert.lengthOf(yield* reviewsOf(item.itemId), 1);
    }).pipe(Effect.provide(makeLayer(world)));
  });

  it.effect("starts no review past the limit from a normal hand-in", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      yield* setUp;
      const item = yield* startItem(world);
      assert.ok(item.workerThreadId && item.promptMessageId);
      yield* exhaustRounds(item.itemId);
      yield* submitInspected({ threadId: item.workerThreadId, summary: "Done." });
      yield* settleTurn(world, {
        threadId: item.workerThreadId,
        messageId: item.promptMessageId,
        state: "completed",
      });
      yield* drainSettled;
      yield* capReached(item.itemId);
      assert.isEmpty(yield* reviewsOf(item.itemId));
    }).pipe(Effect.provide(makeLayer(world)));
  });

  it.effect("starts no review past the limit from an AGENT_STOP hand-in", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      yield* setUp;
      const item = yield* startItem(world);
      assert.ok(item.workerThreadId && item.promptMessageId);
      yield* exhaustRounds(item.itemId);
      yield* settleTurn(world, {
        threadId: item.workerThreadId,
        messageId: item.promptMessageId,
        state: "completed",
        reply: "Holding as told.\n\nAGENT_STOP",
      });
      yield* drainSettled;
      yield* capReached(item.itemId);
      assert.isEmpty(yield* reviewsOf(item.itemId));
    }).pipe(Effect.provide(makeLayer(world)));
  });

  it.effect("starts no review past the limit after a restart", () => {
    const world = newWorld();
    return Effect.acquireUseRelease(
      Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-round-cap-"))),
      (scratch) => {
        const databasePath = NodePath.join(scratch, "board.sqlite");
        return Effect.gen(function* () {
          // Before the restart: the work was handed in.
          const itemId = yield* Effect.gen(function* () {
            yield* setUp;
            const item = yield* startItem(world);
            assert.ok(item.workerThreadId && item.promptMessageId);
            yield* exhaustRounds(item.itemId);
            yield* submitInspected({ threadId: item.workerThreadId, summary: "Done." });
            yield* settleTurn(world, {
              threadId: item.workerThreadId,
              messageId: item.promptMessageId,
              state: "completed",
            });
            return item.itemId;
          }).pipe(Effect.provide(makeLayer(world, { databasePath })));
          // A fresh scheduler over the same database recovers the hand-in.
          yield* Effect.gen(function* () {
            yield* drainSettled;
            yield* capReached(itemId);
            assert.isEmpty(yield* reviewsOf(itemId));
          }).pipe(Effect.provide(makeLayer(world, { databasePath })));
        });
      },
      (scratch) => Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true })),
    );
  });

  it.effect("starts no review past the limit after a Retry for another reason", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      const boards = yield* setUp;
      const scheduler = yield* VibeScheduler;
      const store = yield* VibeStore;
      const item = yield* startItem(world);
      yield* exhaustRounds(item.itemId);
      yield* store.saveItem({
        ...(yield* getItem(item.itemId)),
        status: "needs-you",
        attention: { kind: "no-submit", message: "Stopped early.", at: "2026-06-01T12:00:00.000Z" },
      });
      assert.strictEqual((yield* boards.retryItem(item.itemId, "front")).status, "queued");
      yield* scheduler.drain; // claim
      yield* scheduler.drain; // resume prompt
      const resumed = yield* getItem(item.itemId);
      assert.strictEqual(resumed.status, "working");
      assert.strictEqual(resumed.reviewRoundLimit, 1, "only a review-cap Retry adds rounds");
      assert.ok(resumed.workerThreadId && resumed.promptMessageId);
      yield* submitInspected({ threadId: resumed.workerThreadId, summary: "Done." });
      yield* settleTurn(world, {
        threadId: resumed.workerThreadId,
        messageId: resumed.promptMessageId,
        state: "completed",
      });
      yield* drainSettled;
      yield* capReached(item.itemId);
      assert.isEmpty(yield* reviewsOf(item.itemId));
    }).pipe(Effect.provide(makeLayer(world)));
  });

  it.effect("pauses at the limit instead of re-reviewing a verdict that needs a retest", () =>
    withReviewerEditRepo((world) =>
      Effect.gen(function* () {
        const boards = yield* setUp;
        const store = yield* VibeStore;
        const item = yield* startItem(world);
        assert.ok(item.worktreePath);
        NodeFS.writeFileSync(NodePath.join(item.worktreePath, "app.txt"), "built");
        yield* store.saveItem({
          ...(yield* getItem(item.itemId)),
          reviewRoundLimit: NonNegativeInt.make(1),
        });
        const review = yield* handInAndOpenReview(world, item.itemId);
        yield* boards.submitReview({
          threadId: review.reviewerThreadId,
          grades: passingGrades,
          summary: "Looks good.",
          evidence: yield* passingEvidence(review.reviewerThreadId),
        });
        // Its evidence goes stale before the verdict lands, which normally means a retest round.
        const graded = Option.getOrThrow(yield* store.getReview(review.reviewId));
        yield* store.saveReview({ ...graded, evidence: null });
        yield* settleTurn(world, {
          threadId: review.reviewerThreadId,
          messageId: review.promptMessageId,
          state: "completed",
        });
        yield* drainSettled;
        yield* (yield* VibeScheduler).drain;
        yield* capReached(item.itemId);
        assert.lengthOf(yield* reviewsOf(item.itemId), 1);
      }),
    ),
  );

  it.effect("Retry from the limit grants another set of rounds", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      const boards = yield* setUp;
      const item = yield* startItem(world);
      assert.ok(item.workerThreadId && item.promptMessageId);
      yield* exhaustRounds(item.itemId);
      yield* submitInspected({ threadId: item.workerThreadId, summary: "Done." });
      yield* settleTurn(world, {
        threadId: item.workerThreadId,
        messageId: item.promptMessageId,
        state: "completed",
      });
      yield* drainSettled;
      yield* capReached(item.itemId);
      const retried = yield* boards.retryItem(item.itemId, "front");
      assert.strictEqual(retried.status, "queued");
      const budget = yield* getItem(item.itemId);
      assert.strictEqual(budget.reviewRoundLimit, 1 + VIBE_DEFAULT_MAX_REVIEW_ROUNDS);
    }).pipe(Effect.provide(makeLayer(world)));
  });

  it.effect(
    "refuses untracked x.tar at hand-in, review start, and accept while still committing a modified tracked .tgz",
    () =>
      withReviewerEditRepo((world) =>
        Effect.gen(function* () {
          // Track an archive on main before creating the item worktree.
          NodeFS.mkdirSync(NodePath.join(world.workspaceRoot, "apps", "example", "deps"), {
            recursive: true,
          });
          NodeFS.writeFileSync(
            NodePath.join(world.workspaceRoot, "apps/example/deps/pkg.tgz"),
            "tracked tgz v1\n",
          );
          gitOutput(world.workspaceRoot, "add", "--all");
          gitOutput(world.workspaceRoot, "commit", "--message", "track mobile tgz");

          const boards = yield* setUp;
          const scheduler = yield* VibeScheduler;
          const store = yield* VibeStore;
          const item = yield* startItem(world);
          assert.ok(item.workerThreadId && item.worktreePath && item.promptMessageId);
          const { worktreePath } = item;

          // Modify the tracked archive and also drop a new untracked x.tar.
          NodeFS.writeFileSync(
            NodePath.join(worktreePath, "apps/example/deps/pkg.tgz"),
            "tracked tgz v2\n",
          );
          NodeFS.writeFileSync(NodePath.join(worktreePath, "x.tar"), "tar header bytes\n");

          // 1. Hand-in is refused while untracked x.tar exists.
          const refusedSubmit = yield* Effect.result(
            boards.submitWork({ threadId: item.workerThreadId, summary: "Done." }),
          );
          assert.strictEqual(refusedSubmit._tag, "Failure");
          if (refusedSubmit._tag === "Failure") {
            assert.include(refusedSubmit.failure.message, "x.tar");
          }

          // 2. Remove x.tar to hand in, then re-introduce x.tar before startReview commits leftovers.
          NodeFS.unlinkSync(NodePath.join(worktreePath, "x.tar"));
          yield* submitInspected({ threadId: item.workerThreadId, summary: "Done." });
          NodeFS.writeFileSync(NodePath.join(worktreePath, "x.tar"), "tar header bytes\n");
          yield* settleTurn(world, {
            threadId: item.workerThreadId,
            messageId: item.promptMessageId,
            state: "completed",
          });
          yield* drainSettled;

          const blocked = yield* getItem(item.itemId);
          assert.strictEqual(blocked.status, "needs-you");
          assert.strictEqual(blocked.attention?.kind, "review-not-submitted");
          assert.include(blocked.attention?.message ?? "", "x.tar");
          assert.notInclude(
            gitOutput(worktreePath, "ls-tree", "-r", "--name-only", "HEAD"),
            "x.tar",
          );
          // The builder's real tracked edit is preserved on disk rather than dropped.
          assert.strictEqual(
            NodeFS.readFileSync(NodePath.join(worktreePath, "apps/example/deps/pkg.tgz"), "utf8"),
            "tracked tgz v2\n",
          );

          // 3. Accepting while x.tar is still untracked also refuses and reports x.tar.
          const refusedAccept = yield* Effect.result(boards.acceptItem({ itemId: item.itemId }));
          assert.strictEqual(refusedAccept._tag, "Failure");
          if (refusedAccept._tag === "Failure") {
            assert.include(refusedAccept.failure.message, "x.tar");
          }

          // 4. Delete x.tar and retry: the modified tracked .tgz commits cleanly and review opens.
          NodeFS.unlinkSync(NodePath.join(worktreePath, "x.tar"));
          assert.strictEqual((yield* boards.retryItem(item.itemId, "front")).status, "queued");
          yield* scheduler.drain; // claim
          yield* scheduler.drain; // resume prompt
          const resumed = yield* getItem(item.itemId);
          assert.strictEqual(resumed.status, "working");
          assert.ok(resumed.workerThreadId && resumed.promptMessageId);
          yield* submitInspected({
            threadId: resumed.workerThreadId,
            summary: "Cleaned archive.",
          });
          yield* settleTurn(world, {
            threadId: resumed.workerThreadId,
            messageId: resumed.promptMessageId,
            state: "completed",
          });
          yield* drainSettled;

          const reviewing = yield* getItem(item.itemId);
          assert.strictEqual(reviewing.status, "reviewing");
          assert.strictEqual(
            gitOutput(worktreePath, "show", "HEAD:apps/example/deps/pkg.tgz"),
            "tracked tgz v2",
          );
          assert.notInclude(
            gitOutput(worktreePath, "ls-tree", "-r", "--name-only", "HEAD"),
            "x.tar",
          );
          const review = Option.getOrThrow(yield* store.latestReview(item.itemId));
          assert.strictEqual(review.status, "running");
        }),
      ),
  );

  it.effect(
    "blocks review approval and landing cleanly without a changed loop when an untracked archive appears",
    () =>
      withReviewerEditRepo((world) =>
        Effect.gen(function* () {
          const boards = yield* setUp;
          const scheduler = yield* VibeScheduler;
          const item = yield* startItem(world);
          assert.ok(item.worktreePath);
          const { worktreePath } = item;
          NodeFS.writeFileSync(NodePath.join(worktreePath, "app.txt"), "built\n");

          const review = yield* handInAndOpenReview(world, item.itemId);
          yield* boards.submitReview({
            threadId: review.reviewerThreadId,
            grades: passingGrades,
            summary: "Looks good.",
            evidence: yield* passingEvidence(review.reviewerThreadId),
          });
          // Drop an untracked archive during review before the passing verdict settles.
          NodeFS.writeFileSync(NodePath.join(worktreePath, "x.tar"), "stray archive\n");
          yield* settleTurn(world, {
            threadId: review.reviewerThreadId,
            messageId: review.promptMessageId,
            state: "completed",
          });
          yield* drainSettled;

          // Stops in review-commit-blocked reporting x.tar rather than looping in reviewer-edited.
          const blocked = yield* getItem(item.itemId);
          assert.strictEqual(blocked.status, "needs-you");
          assert.strictEqual(blocked.attention?.kind, "review-commit-blocked");
          assert.include(blocked.attention?.message ?? "", "x.tar");
          assert.notInclude(
            gitOutput(worktreePath, "ls-tree", "-r", "--name-only", "HEAD"),
            "x.tar",
          );

          // Retrying while x.tar is still present stays review-commit-blocked (never a changed loop).
          assert.strictEqual((yield* boards.retryItem(item.itemId, "front")).status, "reviewing");
          yield* scheduler.drain;
          const stillBlocked = yield* getItem(item.itemId);
          assert.strictEqual(stillBlocked.status, "needs-you");
          assert.strictEqual(stillBlocked.attention?.kind, "review-commit-blocked");
          assert.include(stillBlocked.attention?.message ?? "", "x.tar");

          // Removing x.tar and retrying advances cleanly to merging/landing.
          NodeFS.unlinkSync(NodePath.join(worktreePath, "x.tar"));
          assert.strictEqual((yield* boards.retryItem(item.itemId, "front")).status, "reviewing");
          yield* scheduler.drain;

          // Switch to manual release? No, auto-merge moves it to merging; drop x.tar again right
          // before merge admission to prove landing also blocks cleanly without invalidating review.
          const afterReview = yield* getItem(item.itemId);
          assert.strictEqual(afterReview.status, "merging");
          NodeFS.writeFileSync(NodePath.join(worktreePath, "x.tar"), "stray merge archive\n");
          yield* scheduler.drain;

          const mergeBlocked = yield* getItem(item.itemId);
          assert.strictEqual(mergeBlocked.status, "needs-you");
          assert.strictEqual(mergeBlocked.attention?.kind, "merge-blocked");
          assert.include(mergeBlocked.attention?.message ?? "", "x.tar");

          // Deleting x.tar and retrying merge finishes and lands on main without re-review.
          NodeFS.unlinkSync(NodePath.join(worktreePath, "x.tar"));
          assert.strictEqual((yield* boards.retryItem(item.itemId, "front")).status, "merging");
          yield* scheduler.drain;
          const landed = yield* getItem(item.itemId);
          assert.strictEqual(landed.status, "done");
          assert.strictEqual(gitOutput(world.workspaceRoot, "show", "main:app.txt"), "built");
          assert.notInclude(
            gitOutput(world.workspaceRoot, "ls-tree", "-r", "--name-only", "main"),
            "x.tar",
          );
        }),
      ),
  );

  it.effect(
    "blocks unrequested verification screenshots committed or untracked in repo docs at hand-in and release while keeping intentional docs images intact",
    () =>
      withReviewerEditRepo((world) =>
        Effect.gen(function* () {
          // Track an intentional user-facing docs image and dashboard on main before starting.
          NodeFS.mkdirSync(NodePath.join(world.workspaceRoot, "docs/media/readme"), {
            recursive: true,
          });
          NodeFS.mkdirSync(NodePath.join(world.workspaceRoot, "docs/dashboards"), {
            recursive: true,
          });
          NodeFS.writeFileSync(
            NodePath.join(world.workspaceRoot, "docs/media/readme/board.png"),
            "existing board png v1\n",
          );
          NodeFS.writeFileSync(
            NodePath.join(world.workspaceRoot, "docs/dashboards/overview.png"),
            "existing dashboard png v1\n",
          );
          runGit(world.workspaceRoot, ["add", "--all"]);
          runGit(world.workspaceRoot, ["commit", "--message", "track intentional docs images"]);

          const boards = yield* setUp;
          const scheduler = yield* VibeScheduler;
          const store = yield* VibeStore;
          const item = yield* startItem(world);
          assert.ok(item.worktreePath && item.workerThreadId && item.promptMessageId);
          const { worktreePath } = item;

          // 1. Updating an existing tracked doc image + writing scratch captures under .solla-cache/ is allowed.
          NodeFS.writeFileSync(
            NodePath.join(worktreePath, "docs/media/readme/board.png"),
            "existing board png v2\n",
          );
          NodeFS.mkdirSync(NodePath.join(worktreePath, ".solla-cache/verify"), {
            recursive: true,
          });
          NodeFS.writeFileSync(
            NodePath.join(worktreePath, ".solla-cache/verify/after.png"),
            "scratch capture\n",
          );

          // 2. Committing ad-hoc verification PNGs under nested Engine/docs/ blocks vibe_submit_work.
          NodeFS.mkdirSync(NodePath.join(worktreePath, "Engine/docs/road-capture"), {
            recursive: true,
          });
          NodeFS.writeFileSync(
            NodePath.join(worktreePath, "Engine/docs/road-capture/old-low.png"),
            "stale verification png\n",
          );
          runGit(worktreePath, ["add", "Engine/docs/road-capture/old-low.png"]);
          runGit(worktreePath, ["commit", "--message", "accidental verification capture"]);

          const refusedCommitted = yield* Effect.result(
            boards.submitWork({ threadId: item.workerThreadId, summary: "Done." }),
          );
          assert.strictEqual(refusedCommitted._tag, "Failure");
          if (refusedCommitted._tag === "Failure") {
            assert.include(
              refusedCommitted.failure.message,
              "Engine/docs/road-capture/old-low.png",
            );
            assert.include(refusedCommitted.failure.message, "display_image");
          }

          // 3. Remove the committed verification PNG -> hand-in succeeds, then drop an untracked PNG before review starts.
          runGit(worktreePath, ["rm", "-f", "Engine/docs/road-capture/old-low.png"]);
          runGit(worktreePath, ["commit", "--message", "remove accidental verification capture"]);
          yield* submitInspected({ threadId: item.workerThreadId, summary: "Cleaned capture." });
          NodeFS.mkdirSync(NodePath.join(worktreePath, "Engine/docs/road-capture"), {
            recursive: true,
          });
          NodeFS.writeFileSync(
            NodePath.join(worktreePath, "Engine/docs/road-capture/new-far.png"),
            "untracked verification png\n",
          );
          yield* settleTurn(world, {
            threadId: item.workerThreadId,
            messageId: item.promptMessageId,
            state: "completed",
          });
          yield* drainSettled;

          const preReviewBlocked = yield* getItem(item.itemId);
          assert.strictEqual(preReviewBlocked.status, "needs-you");
          assert.strictEqual(preReviewBlocked.attention?.kind, "review-not-submitted");
          assert.include(
            preReviewBlocked.attention?.message ?? "",
            "Engine/docs/road-capture/new-far.png",
          );
          assert.notInclude(
            gitOutput(worktreePath, "ls-tree", "-r", "--name-only", "HEAD"),
            "Engine/docs/road-capture/new-far.png",
          );

          // 4. Delete the untracked verification PNG, retry, pass review, then verify release admission also blocks if one reappears.
          NodeFS.unlinkSync(NodePath.join(worktreePath, "Engine/docs/road-capture/new-far.png"));
          assert.strictEqual((yield* boards.retryItem(item.itemId, "front")).status, "queued");
          yield* scheduler.drain; // claim
          yield* scheduler.drain; // resume prompt
          const resumed = yield* getItem(item.itemId);
          assert.strictEqual(resumed.status, "working");
          assert.ok(resumed.workerThreadId && resumed.promptMessageId);
          const review = yield* handInAndOpenReview(world, item.itemId);
          yield* boards.submitReview({
            threadId: review.reviewerThreadId,
            grades: passingGrades,
            summary: "Clean diff.",
            evidence: yield* passingEvidence(review.reviewerThreadId),
          });
          yield* settleTurn(world, {
            threadId: review.reviewerThreadId,
            messageId: review.promptMessageId,
            state: "completed",
          });
          yield* drainSettled;

          const merging = yield* getItem(item.itemId);
          assert.strictEqual(merging.status, "merging");
          NodeFS.mkdirSync(NodePath.join(worktreePath, "Engine/docs/road-capture"), {
            recursive: true,
          });
          NodeFS.writeFileSync(
            NodePath.join(worktreePath, "Engine/docs/road-capture/moving.png"),
            "stray release capture\n",
          );
          yield* scheduler.drain;

          const mergeBlocked = yield* getItem(item.itemId);
          assert.strictEqual(mergeBlocked.status, "needs-you");
          assert.strictEqual(mergeBlocked.attention?.kind, "merge-blocked");
          assert.include(
            mergeBlocked.attention?.message ?? "",
            "Engine/docs/road-capture/moving.png",
          );

          // 5. Removing the stray PNG lets the item land with intentional docs/dashboards intact.
          NodeFS.unlinkSync(NodePath.join(worktreePath, "Engine/docs/road-capture/moving.png"));
          assert.strictEqual((yield* boards.retryItem(item.itemId, "front")).status, "merging");
          yield* scheduler.drain;
          const done = yield* getItem(item.itemId);
          assert.strictEqual(done.status, "done");
          assert.strictEqual(
            gitOutput(world.workspaceRoot, "show", "main:docs/media/readme/board.png"),
            "existing board png v2",
          );
          assert.strictEqual(
            gitOutput(world.workspaceRoot, "show", "main:docs/dashboards/overview.png"),
            "existing dashboard png v1",
          );
          assert.notInclude(
            gitOutput(world.workspaceRoot, "ls-tree", "-r", "--name-only", "main"),
            "Engine/docs/road-capture/",
          );

          // 6. An item whose brief explicitly requests a new docs screenshot deliverable hands in cleanly.
          const docsItem = yield* boards.createItem({
            projectId,
            title: "Add new dashboard screenshot to docs",
            description: "Add updated dashboard screenshot at docs/dashboards/new-view.png.",
            itemType: "docs",
          });
          yield* scheduler.drain; // claim
          yield* scheduler.drain; // prompt
          const activeDocs = Option.getOrThrow(yield* store.getItem(docsItem.itemId));
          assert.ok(activeDocs.worktreePath && activeDocs.workerThreadId);
          NodeFS.mkdirSync(NodePath.join(activeDocs.worktreePath, "docs/dashboards"), {
            recursive: true,
          });
          NodeFS.writeFileSync(
            NodePath.join(activeDocs.worktreePath, "docs/dashboards/new-view.png"),
            "intentional deliverable png\n",
          );
          runGit(activeDocs.worktreePath, ["add", "docs/dashboards/new-view.png"]);
          runGit(activeDocs.worktreePath, ["commit", "--message", "add requested dashboard png"]);
          const submittedDocs = yield* Effect.result(
            submitInspected({
              threadId: activeDocs.workerThreadId,
              summary: "Added docs/dashboards/new-view.png.",
            }),
          );
          assert.strictEqual(submittedDocs._tag, "Success");
        }),
      ),
  );

  it.effect(
    "does not falsely flag pre-existing docs screenshots from a distinct release target branch during release audit",
    () =>
      withReviewerEditRepo((world) =>
        Effect.gen(function* () {
          // Create a separate `release` target branch that already tracks an intentional docs PNG.
          runGit(world.workspaceRoot, ["checkout", "-b", "release"]);
          NodeFS.mkdirSync(NodePath.join(world.workspaceRoot, "docs/media/readme"), {
            recursive: true,
          });
          NodeFS.writeFileSync(
            NodePath.join(world.workspaceRoot, "docs/media/readme/release-guide.png"),
            "release target png\n",
          );
          runGit(world.workspaceRoot, ["add", "docs/media/readme/release-guide.png"]);
          runGit(world.workspaceRoot, ["commit", "--message", "track release docs png"]);
          runGit(world.workspaceRoot, ["checkout", "main"]);

          const boards = yield* setUp;
          const scheduler = yield* VibeScheduler;
          yield* boards.updateBoard({
            projectId,
            releaseApproval: "manual",
          });

          const item = yield* startItem(world);
          assert.ok(item.worktreePath && item.workerThreadId && item.promptMessageId);
          NodeFS.writeFileSync(NodePath.join(item.worktreePath, "feature.txt"), "clean code\n");

          const review = yield* handInAndOpenReview(world, item.itemId);
          yield* boards.submitReview({
            threadId: review.reviewerThreadId,
            grades: passingGrades,
            summary: "Looks good.",
            evidence: yield* passingEvidence(review.reviewerThreadId),
          });
          yield* settleTurn(world, {
            threadId: review.reviewerThreadId,
            messageId: review.promptMessageId,
            state: "completed",
          });
          yield* drainSettled;

          const staged = yield* getItem(item.itemId);
          assert.strictEqual(staged.status, "ready-to-release");

          yield* boards.shipRelease({
            projectId,
            itemIds: [item.itemId],
            targetBranch: "release",
          });
          yield* scheduler.drain;

          const auditing = yield* getItem(item.itemId);
          assert.strictEqual(auditing.status, "merging");
          assert.strictEqual(auditing.releaseAudit?.targetBranch, "release");
          assert.ok(auditing.releaseThreadId);
          const releaseTurn = world.commands.find(
            (command) =>
              command.type === "thread.turn.start" && command.threadId === auditing.releaseThreadId,
          );
          assert.ok(releaseTurn && releaseTurn.type === "thread.turn.start");
          assert.include(releaseTurn.message.text, "`release`");
          assert.notInclude(releaseTurn.message.text, "FLAGGED REPO DOCS SCREENSHOTS");
          assert.notInclude(releaseTurn.message.text, "docs/media/readme/release-guide.png");
        }),
      ),
  );

  it.effect(
    "excludes actively deploying done items from snapshot keptWorktreeCount until deploy finishes",
    () => {
      const world = newWorld();
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const store = yield* VibeStore;
        const item = yield* boards.createItem({
          projectId,
          title: "Shipped feature awaiting deploy",
          description: "Should not trigger yellow kept-worktree banner while deploying.",
        });
        const saved = Option.getOrThrow(yield* store.getItem(item.itemId));
        yield* store.saveItem({
          ...saved,
          status: "done",
          workspaceKind: "worktree",
          repositoryRoot: world.workspaceRoot,
          branch: "vibe/shipped-feature-awaiting-deploy",
          baseBranch: "main",
          worktreePath: "/tmp/worktrees/acme-deploying-kept/vibe-shipped-feature-awaiting-deploy",
          mergedCommit: "abc1234",
          completedAt: "2026-12-10T12:00:00.000Z",
        });
        const releaseId = VibeReleaseId.make("rel-deploying-kept");
        yield* store.insertRelease({
          releaseId,
          projectId,
          baseBranch: "main",
          releaseVersion: "1.0.1",
          status: "shipped",
          autoApproved: true,
          itemIds: [item.itemId],
          itemTitles: [item.title],
          landedCommits: ["abc1234"],
          createdAt: "2026-12-10T11:55:00.000Z",
          shippedAt: "2026-12-10T12:00:00.000Z",
          deployStatus: "running",
          deployThreadId: null,
          deploySummary: null,
          deployError: null,
          deployStartedAt: "2026-12-10T12:00:05.000Z",
          deployCompletedAt: null,
          deployFailureAcknowledgedAt: null,
          deployPromptMessageId: null,
          deployPromptDispatchedAt: null,
          deployPromptAttempts: NonNegativeInt.make(0),
          deployNudgedAt: null,
        });

        const whileDeploying = yield* boards.snapshot(projectId);
        assert.strictEqual(whileDeploying.keptWorktreeCount, 0);

        const release = Option.getOrThrow(yield* store.getRelease(releaseId));
        yield* store.saveRelease({
          ...release,
          deployStatus: "succeeded",
          deployCompletedAt: "2026-12-10T12:05:00.000Z",
        });

        const afterDeploy = yield* boards.snapshot(projectId);
        assert.strictEqual(afterDeploy.keptWorktreeCount, 1);
      }).pipe(Effect.provide(makeLayer(world)));
    },
  );

  it.effect(
    "manages, inspects, and cleans up worktrees and orphans located under backupWorktreesDir",
    () => {
      const world = newWorld();
      const scratch = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-backup-wt-")),
      );
      const repo = NodePath.join(scratch, "acme");
      const stateDir = NodePath.join(scratch, "state");
      const primaryWorktreesDir = NodePath.join(scratch, "primary-worktrees");
      const backupWorktreesDir = NodePath.join(scratch, "backup-worktrees");
      NodeFS.mkdirSync(repo, { recursive: true });
      NodeFS.mkdirSync(stateDir, { recursive: true });
      NodeFS.mkdirSync(primaryWorktreesDir, { recursive: true });
      NodeFS.mkdirSync(backupWorktreesDir, { recursive: true });

      const git = (cwd: string, ...args: Array<string>) => {
        const result = runGit(cwd, args);
        if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
        return result.stdout.trim();
      };
      git(repo, "init", "--initial-branch=main");
      git(repo, "config", "user.name", "Test Author");
      git(repo, "config", "user.email", "work@example.com");
      git(repo, "config", "commit.gpgsign", "false");
      NodeFS.writeFileSync(NodePath.join(repo, "README.md"), "hello\n");
      git(repo, "add", "--all");
      git(repo, "commit", "--message", "initial");
      world.workspaceRoot = repo;

      const testServerConfig = Layer.succeed(ServerConfig, {
        attachmentsDir: NodePath.join(stateDir, "attachments"),
        worktreesDir: primaryWorktreesDir,
        stateDir,
        baseDir: scratch,
      } as never);
      const testSettings = Layer.mock(ServerSettingsService)({
        getSettings: Effect.succeed({
          ...DEFAULT_SERVER_SETTINGS,
          backupWorktreesDir,
        }),
      });
      const layer = makeLayer(world, { realGit: true, worktreesDir: primaryWorktreesDir }).pipe(
        Layer.provideMerge(testServerConfig),
        Layer.provideMerge(testSettings),
      );

      return Effect.gen(function* () {
        const boards = yield* setUp;
        const store = yield* VibeStore;
        const item = yield* boards.createItem({
          projectId,
          title: "Backup drive worktree",
          description: "Lives on backupWorktreesDir and should clean up cleanly.",
        });
        const branch = `vibe/backup-drive-worktree-${item.itemId.slice(0, 8)}`;
        const backupCheckout = NodePath.join(
          backupWorktreesDir,
          "acme",
          branch.replaceAll("/", "-"),
        );
        NodeFS.mkdirSync(NodePath.dirname(backupCheckout), { recursive: true });
        git(repo, "worktree", "add", "-b", branch, backupCheckout, "main");
        const headSha = git(repo, "rev-parse", "main");
        const saved = Option.getOrThrow(yield* store.getItem(item.itemId));
        yield* store.saveItem({
          ...saved,
          status: "done",
          workspaceKind: "worktree",
          repositoryRoot: repo,
          branch,
          baseBranch: "main",
          worktreePath: backupCheckout,
          mergedCommit: headSha,
          completedAt: "2026-12-10T12:00:00.000Z",
        });

        // Also place a clean orphan directory in backupWorktreesDir to prove orphan scanning covers both roots.
        const backupOrphan = NodePath.join(backupWorktreesDir, "acme", "vibe-stale-empty-12345678");
        NodeFS.mkdirSync(backupOrphan, { recursive: true });

        const snap = yield* boards.snapshot(projectId);
        assert.strictEqual(snap.keptWorktreeCount, 2);

        const dry = yield* boards.cleanupStorage({ projectId, dryRun: true });
        assert.strictEqual(dry.cleanRemovableCount, 2);

        const cleaned = yield* boards.cleanupStorage({ projectId });
        assert.strictEqual(cleaned.removedWorktrees, 2);
        assert.isFalse(NodeFS.existsSync(backupCheckout));
        assert.isFalse(NodeFS.existsSync(backupOrphan));
      }).pipe(
        Effect.provide(layer),
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true })),
        ),
      );
    },
  );

  it.effect(
    "defaults new boards to 10 maxReviewRounds and preserves reviewRoundLimit when a priority merge blocker preempts an active review",
    () => {
      const world = newWorld();
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const store = yield* VibeStore;
        const snap = yield* boards.snapshot(projectId);
        assert.strictEqual(snap.board.maxReviewRounds, 10);

        const blocker = yield* boards.createItem({
          projectId,
          title: "Merge blocker item",
          description: "Needs rebase first.",
        });
        const peer = yield* boards.createItem({
          projectId,
          title: "Peer item in review",
          description: "Should not lose a review round when preempted.",
        });
        const blockerRecord = Option.getOrThrow(yield* store.getItem(blocker.itemId));
        const releaseThreadId = ThreadId.make(`vibe-release:${blocker.itemId}:1`);
        yield* store.saveItem({
          ...blockerRecord,
          status: "merging",
          releaseThreadId,
        });
        const peerRecord = Option.getOrThrow(yield* store.getItem(peer.itemId));
        const reviewId = VibeReviewId.make("rev-preempted-1");
        yield* store.insertReview({
          reviewId,
          itemId: peer.itemId,
          round: 2,
          status: "running",
          reviewerThreadId: ThreadId.make(`vibe-review:${peer.itemId}`),
          promptMessageId: MessageId.make("msg-rev-preempted"),
          promptDispatchedAt: "2026-12-10T12:00:00.000Z",
          promptAttempts: 1,
          nudgedAt: null,
          targetGrade: "A+",
          grades: [],
          summary: null,
          reviewedCommit: null,
          workspaceFingerprint: null,
          evidence: null,
          createdAt: "2026-12-10T12:00:00.000Z",
          completedAt: null,
        });
        yield* store.saveItem({
          ...peerRecord,
          status: "reviewing",
          reviewRound: 2,
          reviewRoundLimit: 10,
          activeReviewId: reviewId,
        });

        yield* boards.submitReleaseDecision({
          threadId: releaseThreadId,
          verdict: "request_changes",
          summary: "Branch has merge conflicts with main.",
          blocker: true,
        });

        const pausedPeer = Option.getOrThrow(yield* store.getItem(peer.itemId));
        assert.strictEqual(pausedPeer.status, "queued");
        assert.strictEqual(pausedPeer.reviewRoundLimit, 11);
        const abandonedReview = Option.getOrThrow(yield* store.getReview(reviewId));
        assert.strictEqual(abandonedReview.status, "invalid");
        assert.include(abandonedReview.summary ?? "", "Merge blocker item");
      }).pipe(Effect.provide(makeLayer(world)));
    },
  );
});

describe("owner-attested criteria", () => {
  const ownerBrief = [
    "## Acceptance",
    "- [inspection] Inspect the loader source",
    "- [owner] The level renders correctly in the engine on a GPU machine",
    "- [owner-attested] Frame pacing feels right on the target hardware",
  ].join("\n");

  const withOwnerRepo = <A, E, R>(run: (world: World, repo: string) => Effect.Effect<A, E, R>) => {
    const world = newWorld();
    const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-owner-"));
    const repo = NodePath.join(scratch, "repo");
    makeRepository(repo);
    world.workspaceRoot = repo;
    return run(world, repo).pipe(
      Effect.provide(makeLayer(world, { realGit: true })),
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true }))),
    );
  };

  /** The Builder's commit in the item's worktree. */
  const commitWork = (worktree: string, content: string) => {
    NodeFS.writeFileSync(NodePath.join(worktree, "app.txt"), content);
    for (const args of [
      ["add", "."],
      ["commit", "-m", content],
    ]) {
      const result = runGit(worktree, args);
      assert.strictEqual(result.exitCode, 0, result.stderr);
    }
    return runGit(worktree, ["rev-parse", "HEAD"]).stdout.trim();
  };

  /** A passing review that leaves the owner criteria out, as the reviewer is told to. */
  const passWithoutOwnerChecks = (
    world: World,
    review: { readonly reviewerThreadId: ThreadId; readonly promptMessageId: string },
  ) =>
    Effect.gen(function* () {
      const evidence = yield* passingEvidence(review.reviewerThreadId);
      yield* (yield* VibeBoards).submitReview({
        threadId: review.reviewerThreadId,
        grades: passingGrades,
        evidence: { ...evidence, checks: evidence.checks.filter((c) => c.criterion === "C1") },
        summary: "C2 and C3 await owner attestation.",
      });
      yield* settleTurn(world, {
        threadId: review.reviewerThreadId,
        messageId: review.promptMessageId,
        state: "completed",
      });
      yield* drainSettled;
    });

  const startOwnerItem = (world: World) =>
    Effect.gen(function* () {
      const item = yield* startItem(world, "Fix level streaming");
      yield* (yield* VibeStore).saveItem({
        ...(yield* getItem(item.itemId)),
        description: ownerBrief,
      });
      assert.ok(item.worktreePath);
      return { ...item, worktreePath: item.worktreePath };
    });

  const reviewsOf = (itemId: VibeItemId) =>
    Effect.gen(function* () {
      const reviews = yield* (yield* VibeStore).listItemReviews(itemId);
      return reviews.map((review) => [review.round, review.status] as const);
    });

  it.effect("goes to Needs you once after a single passing review and starts no other round", () =>
    withOwnerRepo((world) =>
      Effect.gen(function* () {
        const boards = yield* setUp;
        yield* boards.updateBoard({ projectId, autoReleaseReview: false });
        const item = yield* startOwnerItem(world);
        const commitX = commitWork(item.worktreePath, "streamed");
        const review = yield* handInAndOpenReview(world, item.itemId);
        const starts = turnStarts(world).length;

        // Citing a check against an owner criterion is refused at submission, with the reason.
        const evidence = yield* passingEvidence(review.reviewerThreadId);
        const refused = yield* boards
          .submitReview({
            threadId: review.reviewerThreadId,
            grades: passingGrades,
            evidence,
            summary: "Checked everything.",
          })
          .pipe(Effect.flip);
        assert.include(
          refused.message,
          "C2 is an [owner] criterion. Only the owner can attest it, so a reviewer check cannot satisfy it",
        );
        assert.include(refused.message, "C3 is an [owner] criterion");

        yield* passWithoutOwnerChecks(world, review);
        const parked = yield* getItem(item.itemId);
        assert.strictEqual(parked.status, "needs-you");
        assert.strictEqual(parked.attention?.kind, "owner-attestation");
        assert.include(parked.attention?.message ?? "", "C2 ([owner] The level renders");
        assert.include(parked.attention?.message ?? "", "C3 ([owner-attested] Frame pacing");
        assert.isNull(parked.activeReviewId);

        // The loop leaves it there: no Builder prompt, no second review.
        const scheduler = yield* VibeScheduler;
        yield* scheduler.drain;
        yield* drainSettled;
        assert.strictEqual((yield* getItem(item.itemId)).status, "needs-you");
        assert.strictEqual(turnStarts(world).length, starts);
        assert.deepStrictEqual(yield* reviewsOf(item.itemId), [[1, "passed"]]);

        const detail = yield* boards.itemDetail(item.itemId);
        assert.deepStrictEqual(
          detail.ownerCriteria?.map((entry) => [entry.criterion, entry.attestation]),
          [
            ["C2", null],
            ["C3", null],
          ],
        );

        // Vibe role chats cannot attest, even through the board service.
        const fromWorker = yield* boards
          .attestCriterion(
            { itemId: item.itemId, criterion: "C2", note: "Looks fine to me." },
            "Builder",
            parked.workerThreadId!,
          )
          .pipe(Effect.flip);
        assert.include(fromWorker.message, "cannot attest owner criteria");
        const fromReviewer = yield* boards
          .attestCriterion(
            { itemId: item.itemId, criterion: "C2", note: "Looks fine to me." },
            "Reviewer",
            review.reviewerThreadId,
          )
          .pipe(Effect.flip);
        assert.include(fromReviewer.message, "cannot attest owner criteria");
        // Only owner criteria take an attestation.
        const notOwner = yield* boards
          .attestCriterion({ itemId: item.itemId, criterion: "C1", note: "Read it." }, "Owner")
          .pipe(Effect.flip);
        assert.include(notOwner.message, "C1 is not an [owner] criterion");

        const first = yield* boards.attestCriterion(
          { itemId: item.itemId, criterion: "C2", note: "Ran the level on my GPU box; no holes." },
          "Owner (Studio Mac, session 1234abcd)",
        );
        assert.strictEqual(first.item.status, "needs-you");
        assert.strictEqual(first.ownerCriteria[0]?.attestation?.commit, commitX);
        assert.isNull(first.ownerCriteria[1]?.attestation ?? null);
        const twice = yield* boards
          .attestCriterion({ itemId: item.itemId, criterion: "C2", note: "Again." }, "Owner")
          .pipe(Effect.flip);
        assert.include(twice.message, "already attested");

        const last = yield* boards.attestCriterion(
          { itemId: item.itemId, criterion: "C3", note: "Played 10 minutes at 60 fps on target." },
          "Owner (Studio Mac, session 1234abcd)",
        );
        assert.strictEqual(last.item.status, "reviewing");
        yield* scheduler.drain;
        yield* scheduler.drain;
        const done = yield* getItem(item.itemId);
        assert.strictEqual(done.status, "done");
        assert.ok(done.mergedCommit);
        assert.strictEqual(turnStarts(world).length, starts, "no Builder or Review round ran");

        const [saved] = yield* (yield* VibeStore).listItemReviews(item.itemId);
        assert.deepStrictEqual(
          saved?.evidence?.ownerAttestations?.map((entry) => [
            entry.criterion,
            entry.commit,
            entry.attestedBy,
            entry.note,
          ]),
          [
            [
              "C2",
              commitX,
              "Owner (Studio Mac, session 1234abcd)",
              "Ran the level on my GPU box; no holes.",
            ],
            [
              "C3",
              commitX,
              "Owner (Studio Mac, session 1234abcd)",
              "Played 10 minutes at 60 fps on target.",
            ],
          ],
        );
      }),
    ),
  );

  it.effect("keeps an attestation on the same commit and clears it on a new Builder commit", () =>
    withOwnerRepo((world) =>
      Effect.gen(function* () {
        const boards = yield* setUp;
        yield* boards.updateBoard({ projectId, autoReleaseReview: false });
        const item = yield* startOwnerItem(world);
        const commitX = commitWork(item.worktreePath, "streamed");
        yield* passWithoutOwnerChecks(world, yield* handInAndOpenReview(world, item.itemId));
        yield* boards.attestCriterion(
          { itemId: item.itemId, criterion: "C2", note: "Renders on my GPU box." },
          "Owner",
        );

        // The owner sends it back. The Builder hands in without a new commit:
        // the round-2 review is on X again, so C2 stays attested.
        yield* boards.retryItem(item.itemId, "front");
        const scheduler = yield* VibeScheduler;
        yield* scheduler.drain;
        yield* scheduler.drain;
        const resumed = yield* getItem(item.itemId);
        assert.include(resumed.resumeNote ?? lastTurnStart(world).message.text, "[owner] criteria");
        yield* passWithoutOwnerChecks(world, yield* handInAndOpenReview(world, item.itemId));
        const sameCommit = yield* boards.itemDetail(item.itemId);
        assert.strictEqual((yield* getItem(item.itemId)).attention?.kind, "owner-attestation");
        assert.deepStrictEqual(
          sameCommit.ownerCriteria?.map((entry) => [entry.criterion, entry.attestation?.commit]),
          [
            ["C2", commitX],
            ["C3", undefined],
          ],
        );

        // A new Builder commit Y clears it: both criteria need the owner again.
        yield* boards.retryItem(item.itemId, "front");
        yield* scheduler.drain;
        yield* scheduler.drain;
        const commitY = commitWork(item.worktreePath, "streamed faster");
        assert.notStrictEqual(commitY, commitX);
        yield* passWithoutOwnerChecks(world, yield* handInAndOpenReview(world, item.itemId));
        const parked = yield* getItem(item.itemId);
        assert.strictEqual(parked.attention?.kind, "owner-attestation");
        assert.include(parked.attention?.message ?? "", "C2 (");
        const cleared = yield* boards.itemDetail(item.itemId);
        assert.deepStrictEqual(
          cleared.ownerCriteria?.map((entry) => entry.attestation),
          [null, null],
        );
        assert.deepStrictEqual(yield* reviewsOf(item.itemId), [
          [1, "passed"],
          [2, "passed"],
          [3, "passed"],
        ]);

        // An attestation is refused once the checkout moves past the reviewed commit.
        commitWork(item.worktreePath, "unreviewed edit");
        const moved = yield* boards
          .attestCriterion({ itemId: item.itemId, criterion: "C2", note: "Renders." }, "Owner")
          .pipe(Effect.flip);
        assert.include(moved.message, `no longer the reviewed revision ${commitY.slice(0, 12)}`);
      }),
    ),
  );

  it.effect(
    "keeps owner-attestation parked when the Builder chat is active and refuses dirty worktree edits",
    () =>
      withOwnerRepo((world) =>
        Effect.gen(function* () {
          const boards = yield* setUp;
          yield* boards.updateBoard({ projectId, autoReleaseReview: false });
          const item = yield* startOwnerItem(world);
          const commitX = commitWork(item.worktreePath, "streamed");
          yield* passWithoutOwnerChecks(world, yield* handInAndOpenReview(world, item.itemId));
          const parked = yield* getItem(item.itemId);
          assert.strictEqual(parked.status, "needs-you");
          assert.strictEqual(parked.attention?.kind, "owner-attestation");
          assert.ok(parked.workerThreadId);
          const starts = turnStarts(world).length;

          // An active Builder turn (for example, the owner asking how to launch the manual check)
          // must not clear owner-attestation or kick off another Builder/Review round.
          resumeBuilderChat(world, parked.workerThreadId);
          const scheduler = yield* VibeScheduler;
          yield* scheduler.drain;
          yield* drainSettled;
          const stillParked = yield* getItem(item.itemId);
          assert.strictEqual(stillParked.status, "needs-you");
          assert.strictEqual(stillParked.attention?.kind, "owner-attestation");
          assert.strictEqual(turnStarts(world).length, starts);
          assert.deepStrictEqual(yield* reviewsOf(item.itemId), [[1, "passed"]]);

          // Uncommitted tracked, staged, or untracked edits on the reviewed HEAD diverge from
          // the reviewed snapshot and must be refused without saving an attestation.
          const trackedPath = NodePath.join(item.worktreePath, "app.txt");
          NodeFS.writeFileSync(trackedPath, "dirty tracked edit");
          const dirtyTracked = yield* boards
            .attestCriterion({ itemId: item.itemId, criterion: "C2", note: "Renders." }, "Owner")
            .pipe(Effect.flip);
          assert.include(
            dirtyTracked.message,
            `no longer the reviewed revision ${commitX.slice(0, 12)}`,
          );

          assert.strictEqual(runGit(item.worktreePath, ["add", "app.txt"]).exitCode, 0);
          const dirtyStaged = yield* boards
            .attestCriterion({ itemId: item.itemId, criterion: "C2", note: "Renders." }, "Owner")
            .pipe(Effect.flip);
          assert.include(
            dirtyStaged.message,
            `no longer the reviewed revision ${commitX.slice(0, 12)}`,
          );

          assert.strictEqual(runGit(item.worktreePath, ["reset", "--hard", "HEAD"]).exitCode, 0);
          const untrackedPath = NodePath.join(item.worktreePath, "stray.tmp");
          NodeFS.writeFileSync(untrackedPath, "untracked");
          const dirtyUntracked = yield* boards
            .attestCriterion({ itemId: item.itemId, criterion: "C2", note: "Renders." }, "Owner")
            .pipe(Effect.flip);
          assert.include(
            dirtyUntracked.message,
            `no longer the reviewed revision ${commitX.slice(0, 12)}`,
          );

          // Restoring the clean reviewed snapshot allows attestation to proceed cleanly.
          NodeFS.unlinkSync(untrackedPath);
          const ok = yield* boards.attestCriterion(
            { itemId: item.itemId, criterion: "C2", note: "Verified on clean checkout." },
            "Owner",
          );
          assert.strictEqual(ok.ownerCriteria[0]?.attestation?.commit, commitX);
        }),
      ),
  );

  it.effect(
    "runs reviewers with full access in a disposable review worktree deleted on completion, while pausing if the Builder's worktree is modified",
    () =>
      withOwnerRepo((world) =>
        Effect.gen(function* () {
          const boards = yield* setUp;
          yield* boards.updateBoard({
            projectId,
            autoReleaseReview: false,
            releaseApproval: "manual",
          });
          const created = yield* boards.createItem({
            projectId,
            title: "Verify disposable review worktree",
            description: "## Acceptance\n- [execution] Verify app.txt runtime output",
          });
          const scheduler = yield* VibeScheduler;
          yield* scheduler.drain;
          yield* drainSettled;
          const item = yield* getItem(created.itemId);
          assert.ok(item.worktreePath);
          commitWork(item.worktreePath, "verified-v1");

          const review = yield* handInAndOpenReview(world, item.itemId);
          const reviewThread = world.shells.get(review.reviewerThreadId);
          assert.ok(reviewThread?.worktreePath, "reviewer thread gets its own worktreePath");
          assert.notStrictEqual(reviewThread.worktreePath, item.worktreePath);
          assert.include(NodePath.basename(reviewThread.worktreePath), "vibe-review-");
          assert.strictEqual(lastTurnStart(world).runtimeMode, "full-access");
          assert.isTrue(NodeFS.existsSync(reviewThread.worktreePath));

          // Modifying the Reviewer's OWN disposable worktree is completely fine.
          NodeFS.writeFileSync(
            NodePath.join(reviewThread.worktreePath, "reviewer-scratch.log"),
            "test output from reviewer run\n",
          );
          const evidence = yield* passingEvidence(review.reviewerThreadId);
          yield* boards.submitReview({
            threadId: review.reviewerThreadId,
            grades: passingGrades,
            summary: "Ran runtime test directly in disposable review worktree.",
            evidence: {
              ...evidence,
              checks: evidence.checks.map((check) => ({
                ...check,
                source: "reviewer" as const,
                kind: "execution" as const,
                status: "passed" as const,
                steps: "Ran test command inside disposable review worktree",
                result: "1/1 passed",
                artifact: `commit:${review.reviewedCommit}`,
              })),
            },
          });
          yield* settleTurn(world, {
            threadId: review.reviewerThreadId,
            messageId: review.promptMessageId,
            state: "completed",
          });
          yield* scheduler.drain;
          yield* drainSettled;

          const passedItem = yield* getItem(item.itemId);
          assert.strictEqual(passedItem.status, "ready-to-release");
          assert.isFalse(
            NodeFS.existsSync(reviewThread.worktreePath),
            "disposable review worktree is deleted automatically when the review completes",
          );

          // Now verify that mutating the Builder's worktree during a review immediately pauses for user review.
          const item2Created = yield* boards.createItem({
            projectId,
            title: "Detect builder worktree edit during review",
            description: "## Acceptance\n- [execution] Verify untouched builder tree",
          });
          yield* scheduler.drain;
          yield* drainSettled;
          const item2 = yield* getItem(item2Created.itemId);
          assert.ok(item2.worktreePath);
          commitWork(item2.worktreePath, "builder-v1");
          const review2 = yield* handInAndOpenReview(world, item2.itemId);
          const review2Thread = world.shells.get(review2.reviewerThreadId);
          assert.ok(review2Thread?.worktreePath);
          assert.isTrue(NodeFS.existsSync(review2Thread.worktreePath));

          // Simulate a rogue reviewer touching the Builder's worktree directly.
          NodeFS.writeFileSync(NodePath.join(item2.worktreePath, "rogue.txt"), "mutated builder\n");
          const ev2 = yield* passingEvidence(review2.reviewerThreadId);
          yield* boards.submitReview({
            threadId: review2.reviewerThreadId,
            grades: failingGrades,
            summary: "Found an issue.",
            evidence: ev2,
          });
          yield* settleTurn(world, {
            threadId: review2.reviewerThreadId,
            messageId: review2.promptMessageId,
            state: "completed",
          });
          yield* scheduler.drain;
          yield* drainSettled;

          const paused = yield* getItem(item2.itemId);
          assert.strictEqual(paused.status, "needs-you");
          assert.strictEqual(paused.attention?.kind, "reviewer-edited");
          assert.isFalse(NodeFS.existsSync(review2Thread.worktreePath));
        }),
      ),
  );

  it.effect(
    "automatically upgrades legacy approval-required reviewer threads to full-access and clears pending approvals",
    () => {
      const world = newWorld();
      const legacyReviewerId = ThreadId.make(`${VIBE_REVIEW_THREAD_ID_PREFIX}legacy-item`);
      world.shells.set(legacyReviewerId, {
        id: legacyReviewerId,
        projectId,
        title: "Reviewer: Legacy item",
        isSideChat: true,
        sideChatParentThreadId: null,
        modelSelection: model,
        runtimeMode: "approval-required",
        interactionMode: "agent",
        branch: null,
        worktreePath: null,
        latestTurn: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        pendingWork: null,
        session: null,
        latestUserMessageAt: null,
        hasPendingApprovals: true,
        hasPendingUserInput: false,
      } as unknown as OrchestrationThreadShell);
      world.activities = new Map([
        [
          legacyReviewerId,
          [
            {
              id: "act-legacy-1",
              tone: "approval",
              kind: "approval.requested",
              summary: "Command approval requested",
              payload: { requestId: "req-legacy-1", requestKind: "command", detail: "git diff" },
              turnId: null,
              createdAt: "2026-01-01T00:00:01.000Z",
            },
          ],
        ],
      ]);
      return Effect.gen(function* () {
        yield* setUp;
        const scheduler = yield* VibeScheduler;
        yield* scheduler.drain;

        assert.isTrue(
          world.commands.some(
            (cmd) =>
              cmd.type === "thread.approval.respond" &&
              cmd.threadId === legacyReviewerId &&
              cmd.requestId === "req-legacy-1" &&
              cmd.decision === "acceptForSession",
          ),
        );
        assert.isTrue(
          world.commands.some(
            (cmd) =>
              cmd.type === "thread.runtime-mode.set" &&
              cmd.threadId === legacyReviewerId &&
              cmd.runtimeMode === "full-access",
          ),
        );
      }).pipe(Effect.provide(makeLayer(world)));
    },
  );
});

describe("inline item steering (steerItem)", () => {
  const advisorModel: ModelSelection = {
    instanceId: ProviderInstanceId.make("advisor-provider"),
    model: "advisor-deep",
  };

  it.effect("delivers steering directly to an active worker thread as a user message", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      const boards = yield* setUp;
      const item = yield* startItem(world, "Build inline steer");
      assert.ok(item.workerThreadId);

      const beforeTurns = turnStarts(world).length;
      const steered = yield* boards.steerItem({
        itemId: item.itemId,
        message: "Keep the Steer button compact and aligned with Start/Stop.",
      });
      assert.strictEqual(steered.delivery, "thread");
      assert.strictEqual(steered.threadId, item.workerThreadId);

      const allTurns = turnStarts(world);
      assert.strictEqual(allTurns.length, beforeTurns + 1);
      const steerTurn = allTurns.at(-1)!;
      assert.strictEqual(steerTurn.threadId, item.workerThreadId);
      assert.strictEqual(steerTurn.message.role, "user");
      assert.isUndefined(steerTurn.message.inputOrigin);
      assert.strictEqual(
        steerTurn.message.text,
        "Keep the Steer button compact and aligned with Start/Stop.",
      );
      assert.isFalse(steerTurn.message.messageId.startsWith("vibe:"));

      const detail = yield* boards.itemDetail(item.itemId);
      assert.isTrue(
        detail.notes.some((note) =>
          note.text.includes("Steered builder: Keep the Steer button compact"),
        ),
      );
    }).pipe(Effect.provide(makeLayer(world)));
  });

  it.effect("delivers steering to the worker thread when an item is in review or needs-you", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      const boards = yield* setUp;
      const item = yield* startItem(world, "Verify review steer");
      assert.ok(item.workerThreadId);
      const store = yield* VibeStore;

      // Move to reviewing with the worker thread still attached.
      const reviewingRecord = Option.getOrThrow(yield* store.getItem(item.itemId));
      yield* store.saveItem({
        ...reviewingRecord,
        status: "reviewing",
      });
      const reviewingResult = yield* boards.steerItem({
        itemId: item.itemId,
        message: "Also add an Escape-key test.",
      });
      assert.strictEqual(reviewingResult.delivery, "thread");
      assert.strictEqual(reviewingResult.threadId, item.workerThreadId);
      assert.strictEqual(reviewingResult.item.status, "working");
      assert.strictEqual(lastTurnStart(world).threadId, item.workerThreadId);
      assert.strictEqual(lastTurnStart(world).message.text, "Also add an Escape-key test.");

      // Move to needs-you (e.g. stopped) with the worker thread attached.
      yield* store.saveItem({
        ...reviewingRecord,
        status: "needs-you",
        attention: {
          kind: "stopped",
          message: "Someone stopped the agent in its chat.",
          at: "2026-12-14T10:00:00.000Z",
        },
      });
      const needsYouResult = yield* boards.steerItem({
        itemId: item.itemId,
        message: "Continue from where you paused.",
      });
      assert.strictEqual(needsYouResult.delivery, "thread");
      assert.strictEqual(needsYouResult.threadId, item.workerThreadId);
      assert.strictEqual(lastTurnStart(world).message.text, "Continue from where you paused.");
    }).pipe(Effect.provide(makeLayer(world)));
  });

  it.effect(
    "aborts an in-flight startReview transition when steered concurrently during git snapshotting and stays in working",
    () => {
      const world = newWorld();
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        const item = yield* startItem(world, "Race steer with startReview");
        assert.ok(item.workerThreadId && item.promptMessageId);

        yield* submitInspected({ threadId: item.workerThreadId, summary: "First pass done." });
        yield* settleTurn(world, {
          threadId: item.workerThreadId,
          messageId: item.promptMessageId,
          state: "completed",
        });

        // Prime settleSeen, then pause startReview during its unlocked git verification step.
        yield* scheduler.drain;
        yield* TestClock.adjust(Duration.millis(VIBE_SETTLE_STABLE_MS + 1));

        const enteredStartReviewGit = yield* Deferred.make<void>();
        const releaseStartReviewGit = yield* Deferred.make<void>();
        let pausedOnce = false;
        world.onGitExecute = ({ args }) =>
          !pausedOnce && args[0] === "rev-parse"
            ? Effect.gen(function* () {
                pausedOnce = true;
                yield* Deferred.succeed(enteredStartReviewGit, undefined);
                yield* Deferred.await(releaseStartReviewGit);
              })
            : Effect.void;

        const drainFiber = yield* Effect.forkChild(scheduler.drain);
        yield* Deferred.await(enteredStartReviewGit);

        // Steer concurrently while startReview is mid-flight before locking its review commit.
        const steered = yield* boards.steerItem({
          itemId: item.itemId,
          message: "Include retry backoff for timeouts too.",
        });
        assert.strictEqual(steered.delivery, "thread");
        assert.strictEqual(steered.threadId, item.workerThreadId);
        assert.strictEqual(steered.item.status, "working");

        yield* Deferred.succeed(releaseStartReviewGit, undefined);
        yield* Fiber.join(drainFiber);
        world.onGitExecute = undefined;

        // startReview must have aborted cleanly with no review row and no In review transition.
        const afterRace = yield* getItem(item.itemId);
        assert.strictEqual(afterRace.status, "working");
        assert.isNull(afterRace.activeReviewId);
        assert.strictEqual(afterRace.reviewRound, 0);
        assert.isNull(afterRace.submittedAt);
        assert.strictEqual(
          (yield* boards.snapshot(projectId)).reviews.filter((r) => r.itemId === item.itemId)
            .length,
          0,
        );

        // Subsequent drains while the steered turn is still starting must NOT re-enter review on the old turn.
        yield* scheduler.drain;
        assert.strictEqual((yield* getItem(item.itemId)).status, "working");

        // Completing the steered turn transitions cleanly into Review Round 1.
        const steerMsgId = lastTurnStart(world).message.messageId;
        assert.strictEqual(afterRace.promptMessageId, steerMsgId);
        yield* settleTurn(world, {
          threadId: item.workerThreadId,
          messageId: steerMsgId,
          state: "completed",
          reply: "Added retry backoff and verified.\n\nAGENT_STOP",
        });
        yield* drainSettled;
        const reviewing = yield* getItem(item.itemId);
        assert.strictEqual(reviewing.status, "reviewing");
        assert.strictEqual(reviewing.reviewRound, 1);
        assert.strictEqual(reviewing.submittedSummary, "Added retry backoff and verified.");
      }).pipe(Effect.provide(makeLayer(world)));
    },
  );

  it.effect(
    "reports reviewerThreadExists=false before chat creation, returns cleanly to working when steered before chat creation, and creates no orphan reviewer thread",
    () => {
      const world = newWorld();
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        const item = yield* startItem(world, "Steer pending review chat");
        assert.ok(item.workerThreadId && item.promptMessageId);
        const initialLimit = item.reviewRoundLimit;

        yield* submitInspected({ threadId: item.workerThreadId, summary: "Initial pass." });
        yield* settleTurn(world, {
          threadId: item.workerThreadId,
          messageId: item.promptMessageId,
          state: "completed",
        });
        // Commit startReview (status -> reviewing), but stop BEFORE stepReviewing creates the reviewer chat.
        yield* drainSettled;

        const pendingItem = yield* getItem(item.itemId);
        assert.strictEqual(pendingItem.status, "reviewing");
        assert.strictEqual(pendingItem.reviewRound, 1);
        assert.ok(pendingItem.activeReviewId);

        // Snapshot and detail must both report reviewerThreadExists=false while the reviewer thread does not exist.
        const pendingSnapshot = yield* boards.snapshot(projectId);
        const pendingSnapReview = pendingSnapshot.reviews.find((r) => r.itemId === item.itemId);
        assert.ok(pendingSnapReview);
        assert.strictEqual(pendingSnapReview.reviewerThreadExists, false);
        const pendingDetail = yield* boards.itemDetail(item.itemId);
        assert.strictEqual(pendingDetail.reviews[0]?.reviewerThreadExists, false);

        const interruptsBefore = world.commands.filter(
          (cmd) => cmd.type === "thread.turn.interrupt",
        ).length;

        // Steering while in review with a pending (uncreated) reviewer chat must abandon Round 1 and return to working.
        const steered = yield* boards.steerItem({
          itemId: item.itemId,
          message: "Use the compact banner layout instead.",
        });
        assert.strictEqual(steered.delivery, "thread");
        assert.strictEqual(steered.threadId, item.workerThreadId);
        assert.strictEqual(steered.item.status, "working");
        assert.strictEqual(steered.item.reviewRoundLimit, initialLimit + 1);

        // No noisy interrupt for the non-existent reviewer thread.
        assert.strictEqual(
          world.commands.filter((cmd) => cmd.type === "thread.turn.interrupt").length,
          interruptsBefore,
        );

        // Draining the scheduler must NOT create the abandoned Round 1 reviewer chat.
        yield* scheduler.drain;
        assert.isFalse(world.shells.has(pendingSnapReview.reviewerThreadId));
        assert.strictEqual((yield* getItem(item.itemId)).status, "working");

        const afterSteerSnap = yield* boards.snapshot(projectId);
        const abandonedReview = afterSteerSnap.reviews.find(
          (r) => r.reviewId === pendingSnapReview.reviewId,
        );
        assert.ok(abandonedReview);
        assert.strictEqual(abandonedReview.status, "invalid");
        assert.strictEqual(abandonedReview.reviewerThreadExists, false);

        // Once the steered turn completes and hands in, Round 2 starts and creates a live reviewer thread.
        const steerMsgId = lastTurnStart(world).message.messageId;
        yield* submitInspected({
          threadId: item.workerThreadId,
          summary: "Switched to compact banner layout.",
        });
        yield* settleTurn(world, {
          threadId: item.workerThreadId,
          messageId: steerMsgId,
          state: "completed",
        });
        yield* drainSettled; // startReview R2
        yield* scheduler.drain; // createChat R2
        const liveSnapshot = yield* boards.snapshot(projectId);
        const round2 = liveSnapshot.reviews.find((r) => r.itemId === item.itemId && r.round === 2);
        assert.ok(round2);
        assert.strictEqual(round2.status, "running");
        assert.strictEqual(round2.reviewerThreadExists, true);
        assert.isTrue(world.shells.has(round2.reviewerThreadId));
      }).pipe(Effect.provide(makeLayer(world)));
    },
  );

  it.effect(
    "skips orphan reviewer thread creation when steered concurrently while stepReviewing is preparing to create the chat",
    () => {
      const world = newWorld();
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        const item = yield* startItem(world, "Race steer with stepReviewing createChat");
        assert.ok(item.workerThreadId && item.promptMessageId);

        yield* submitInspected({ threadId: item.workerThreadId, summary: "Ready for review." });
        yield* settleTurn(world, {
          threadId: item.workerThreadId,
          messageId: item.promptMessageId,
          state: "completed",
        });
        yield* drainSettled; // status -> reviewing, reviewer chat not yet created

        const reviewing = yield* getItem(item.itemId);
        assert.strictEqual(reviewing.status, "reviewing");
        const review = Option.getOrThrow(
          yield* (yield* VibeStore).getReview(reviewing.activeReviewId as never),
        );

        // Stall stepReviewing when it reads the reviewer shell before calling createChat.
        const enteredStepReviewing = yield* Deferred.make<void>();
        const releaseStepReviewing = yield* Deferred.make<void>();
        world.stallShellOnce = {
          threadId: review.reviewerThreadId,
          entered: enteredStepReviewing,
          release: releaseStepReviewing,
          uninterruptible: false,
        };

        const drainFiber = yield* Effect.forkChild(scheduler.drain);
        yield* Deferred.await(enteredStepReviewing);

        // Steer concurrently before stepReviewing creates the reviewer thread.
        const steered = yield* boards.steerItem({
          itemId: item.itemId,
          message: "Hold review — add one more check.",
        });
        assert.strictEqual(steered.item.status, "working");

        yield* Deferred.succeed(releaseStepReviewing, undefined);
        yield* Fiber.join(drainFiber);

        // Reviewer thread must never have been created.
        assert.isFalse(
          world.commands.some(
            (cmd) => cmd.type === "thread.create" && cmd.threadId === review.reviewerThreadId,
          ),
        );
        assert.isFalse(world.shells.has(review.reviewerThreadId));
        assert.strictEqual((yield* getItem(item.itemId)).status, "working");
      }).pipe(Effect.provide(makeLayer(world)));
    },
  );

  it.effect(
    "interrupts an active reviewer chat, invalidates the open review, and returns to working when steered in review",
    () => {
      const world = newWorld();
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const store = yield* VibeStore;
        const item = yield* startItem(world, "Steer active review");
        assert.ok(item.workerThreadId);

        const review = yield* handInAndOpenReview(world, item.itemId);
        const snapBefore = yield* boards.snapshot(projectId);
        assert.strictEqual(
          snapBefore.reviews.find((r) => r.reviewId === review.reviewId)?.reviewerThreadExists,
          true,
        );

        const steered = yield* boards.steerItem({
          itemId: item.itemId,
          message: "Also cover empty input states.",
        });
        assert.strictEqual(steered.delivery, "thread");
        assert.strictEqual(steered.threadId, item.workerThreadId);
        assert.strictEqual(steered.item.status, "working");

        // Open review was invalidated and the live reviewer thread was interrupted.
        const updatedReview = Option.getOrThrow(yield* store.getReview(review.reviewId));
        assert.strictEqual(updatedReview.status, "invalid");
        assert.isTrue(
          world.commands.some(
            (cmd) =>
              cmd.type === "thread.turn.interrupt" && cmd.threadId === review.reviewerThreadId,
          ),
        );

        // A late verdict from the interrupted reviewer must be rejected.
        const lateSubmit = yield* Effect.flip(
          boards.submitReview({
            threadId: review.reviewerThreadId,
            grades: passingGrades,
            summary: "Late approval.",
          }),
        );
        assert.include(lateSubmit.message, "already closed");
      }).pipe(Effect.provide(makeLayer(world)));
    },
  );

  it.effect(
    "clears a pending vibe_submit_work hand-in when steered while the builder turn is still running",
    () => {
      const world = newWorld();
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const item = yield* startItem(world, "Steer after submitWork mid-turn");
        assert.ok(item.workerThreadId && item.promptMessageId);

        // Builder is mid-turn and calls vibe_submit_work before finishing.
        const runningTurnId = TurnId.make(`turn-${item.promptMessageId}`);
        const runningNow = DateTime.formatIso(yield* DateTime.now);
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO projection_turns
            (thread_id, turn_id, pending_message_id, state, requested_at, checkpoint_files_json)
          VALUES (${item.workerThreadId}, ${runningTurnId}, ${item.promptMessageId}, 'running', ${runningNow}, '[]')
        `;
        const workerShell = world.shells.get(item.workerThreadId)!;
        world.shells.set(item.workerThreadId, {
          ...workerShell,
          session: {
            threadId: item.workerThreadId,
            status: "running",
            providerName: "mock",
            runtimeMode: "full-access",
            activeTurnId: runningTurnId,
            lastError: null,
            updatedAt: runningNow,
          } as never,
        });
        yield* submitInspected({
          threadId: item.workerThreadId,
          summary: "Pre-steer hand-in.",
        });
        assert.isNotNull((yield* getItem(item.itemId)).submittedAt);

        // User steers before the builder turn finishes.
        const steered = yield* boards.steerItem({
          itemId: item.itemId,
          message: "Wait, include the CLI flag too.",
        });
        assert.strictEqual(steered.delivery, "thread");
        assert.strictEqual(steered.item.status, "working");

        const afterSteer = yield* getItem(item.itemId);
        assert.isNull(afterSteer.submittedAt);
        assert.isNull(afterSteer.submittedSummary);

        // If the turn stops without a post-steer hand-in, stale submittedAt must NOT move it to review.
        yield* sql`
          UPDATE projection_turns
          SET state = 'interrupted'
          WHERE thread_id = ${item.workerThreadId} AND turn_id = ${runningTurnId}
        `;
        world.shells.set(item.workerThreadId, {
          ...workerShell,
          session: null,
          latestTurn: {
            turnId: runningTurnId,
            state: "interrupted",
            requestedAt: runningNow,
            startedAt: runningNow,
            completedAt: runningNow,
            assistantMessageId: null,
          },
        });
        yield* drainSettled;
        const afterStop = yield* getItem(item.itemId);
        assert.strictEqual(afterStop.status, "needs-you");
        assert.strictEqual(afterStop.attention?.kind, "stopped");
      }).pipe(Effect.provide(makeLayer(world)));
    },
  );

  it.effect(
    "does not let a concurrent stepReviewing error transition clobber a steered working item into needs-you",
    () =>
      withReviewerEditRepo((world) =>
        Effect.gen(function* () {
          const boards = yield* setUp;
          const scheduler = yield* VibeScheduler;
          const item = yield* startItem(world, "Race steer with stepReviewing error");
          assert.ok(item.workerThreadId);

          const review = yield* handInAndOpenReview(world, item.itemId);
          assert.ok(review.workspaceFingerprint);
          yield* settleTurn(world, {
            threadId: review.reviewerThreadId,
            messageId: review.promptMessageId,
            state: "error",
          });
          const revShell = world.shells.get(review.reviewerThreadId)!;
          world.shells.set(review.reviewerThreadId, {
            ...revShell,
            session: {
              threadId: review.reviewerThreadId,
              status: "error",
              providerName: "mock",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: "Usage limit reached",
              updatedAt: "2026-12-15T10:00:00.000Z",
            } as never,
          });

          // Prime settleSeen for the reviewer's errored turn, then pause during
          // stepReviewing's unlocked workspaceFingerprint git I/O before its error branch runs.
          yield* scheduler.drain;
          yield* TestClock.adjust(Duration.millis(VIBE_SETTLE_STABLE_MS + 1));

          const enteredFingerprint = yield* Deferred.make<void>();
          const releaseFingerprint = yield* Deferred.make<void>();
          let pausedOnce = false;
          world.onGitExecute = () =>
            !pausedOnce
              ? Effect.gen(function* () {
                  pausedOnce = true;
                  yield* Deferred.succeed(enteredFingerprint, undefined);
                  yield* Deferred.await(releaseFingerprint);
                })
              : Effect.void;

          const drainFiber = yield* Effect.forkChild(scheduler.drain);
          yield* Deferred.await(enteredFingerprint);

          // Steer concurrently while stepReviewing is in unlocked git I/O: item returns to working.
          const steered = yield* boards.steerItem({
            itemId: item.itemId,
            message: "Keep working and add retry metrics.",
          });
          assert.strictEqual(steered.item.status, "working");

          yield* Deferred.succeed(releaseFingerprint, undefined);
          yield* Fiber.join(drainFiber);
          world.onGitExecute = undefined;

          // stepReviewing's stale error path must NOT overwrite the steered working item into needs-you.
          const afterRace = yield* getItem(item.itemId);
          assert.strictEqual(afterRace.status, "working");
          assert.isNull(afterRace.attention);
          assert.isNull(afterRace.activeReviewId);
        }),
      ),
  );

  it.effect(
    "does not let a concurrent stepReviewing setup-failed transition clobber a steered working item into needs-you",
    () => {
      const world = newWorld();
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        const item = yield* startItem(world, "Race steer with stepReviewing setup-failed");
        assert.ok(item.workerThreadId && item.promptMessageId);

        yield* submitInspected({ threadId: item.workerThreadId, summary: "Ready for review." });
        yield* settleTurn(world, {
          threadId: item.workerThreadId,
          messageId: item.promptMessageId,
          state: "completed",
        });
        yield* drainSettled; // status -> reviewing, reviewer chat not yet created

        const reviewing = yield* getItem(item.itemId);
        assert.strictEqual(reviewing.status, "reviewing");

        // Simulate createChat leaving no active reviewer shell (triggering the setup-failed
        // path) while steerItem concurrently returns the item to working.
        world.onThreadCreate = (threadId) =>
          Effect.gen(function* () {
            world.onThreadCreate = undefined;
            world.shells.delete(threadId);
            const steered = yield* boards.steerItem({
              itemId: item.itemId,
              message: "Also cover empty payloads before review.",
            });
            assert.strictEqual(steered.item.status, "working");
          }).pipe(Effect.orDie);

        yield* scheduler.drain;

        // stepReviewing's setup-failed closeReviewToNeedsYou must see the item is no longer
        // reviewing that round and leave the steered builder working.
        const afterRace = yield* getItem(item.itemId);
        assert.strictEqual(afterRace.status, "working");
        assert.isNull(afterRace.attention);
        assert.isNull(afterRace.activeReviewId);
      }).pipe(Effect.provide(makeLayer(world)));
    },
  );

  it.effect(
    "persists steering notes on queued items without a worker thread and delivers them on start",
    () => {
      const world = newWorld();
      return Effect.gen(function* () {
        const boards = yield* setUp;
        yield* boards.updateBoard({ projectId, autoDequeue: false });
        const queued = yield* boards.createItem({
          projectId,
          title: "Queued ticket",
          description: "Implement feature cleanly.",
        });
        assert.strictEqual(queued.status, "queued");
        assert.isNull(queued.workerThreadId);

        const firstSteer = yield* boards.steerItem({
          itemId: queued.itemId,
          message: "Use dark-mode friendly colors.",
        });
        assert.strictEqual(firstSteer.delivery, "queued");
        assert.isNull(firstSteer.threadId);
        assert.strictEqual(turnStarts(world).length, 0);

        const secondSteer = yield* boards.steerItem({
          itemId: queued.itemId,
          message: "Include mobile viewport checks.",
        });
        assert.strictEqual(secondSteer.delivery, "queued");
        assert.isNull(secondSteer.threadId);

        const detail = yield* boards.itemDetail(queued.itemId);
        assert.isTrue(
          detail.notes.some((note) =>
            note.text.includes("Queued steer: Use dark-mode friendly colors."),
          ),
        );
        assert.isTrue(
          detail.notes.some((note) =>
            note.text.includes("Queued steer: Include mobile viewport checks."),
          ),
        );

        // Start the queued item and verify the builder's initial prompt contains both steering notes.
        yield* boards.startItem(queued.itemId);
        const scheduler = yield* VibeScheduler;
        yield* scheduler.drain;
        yield* scheduler.drain;

        const firstPrompt = lastTurnStart(world);
        assert.include(
          firstPrompt.message.text,
          "You are working one item from this project's Vibe board.",
        );
        assert.include(firstPrompt.message.text, "Steering instructions from the owner:");
        assert.include(firstPrompt.message.text, "- Use dark-mode friendly colors.");
        assert.include(firstPrompt.message.text, "- Include mobile viewport checks.");
      }).pipe(Effect.provide(makeLayer(world)));
    },
  );

  it.effect(
    "preserves queued steering notes for Advisor and queues steering added while Advisor is running",
    () => {
      const world = newWorld();
      return Effect.gen(function* () {
        const boards = yield* setUp;
        yield* boards.updateBoard({
          projectId,
          autoDequeue: false,
          advisorModelSelection: advisorModel,
        });
        const queued = yield* boards.createItem({
          projectId,
          title: "Queued with advisor",
          description: "Add inline steer.",
        });
        yield* boards.steerItem({
          itemId: queued.itemId,
          message: "Keep the component small and well-tested.",
        });

        yield* boards.startItem(queued.itemId);
        const scheduler = yield* VibeScheduler;
        yield* scheduler.drain;
        yield* scheduler.drain;

        const advising = yield* getItem(queued.itemId);
        assert.strictEqual(advising.status, "working");
        assert.ok(advising.workerThreadId);
        assert.ok(advising.advisorThreadId && advising.advisorPromptMessageId);

        const advisorTurn = turnStarts(world).find((cmd) =>
          cmd.threadId.startsWith("vibe-advisor:"),
        );
        assert.ok(advisorTurn, "expected advisor to still run for a freshly steered queued item");
        assert.include(advisorTurn.message.text, "Steering instructions from the owner:");
        assert.include(advisorTurn.message.text, "- Keep the component small and well-tested.");

        // Steering while the initial Advisor is still running must queue onto the item
        // rather than dispatching a raw turn to the empty builder thread.
        const workerTurnsBefore = turnStarts(world).filter(
          (cmd) => cmd.threadId === advising.workerThreadId,
        ).length;
        assert.strictEqual(workerTurnsBefore, 0);

        const midAdvisorSteer = yield* boards.steerItem({
          itemId: queued.itemId,
          message: "Also restore focus to the Steer button on submit.",
        });
        assert.strictEqual(midAdvisorSteer.delivery, "queued");
        assert.isNull(midAdvisorSteer.threadId);
        assert.strictEqual(
          turnStarts(world).filter((cmd) => cmd.threadId === advising.workerThreadId).length,
          0,
        );

        // When Advisor finishes, finishAdvisor folds latest.resumeNote (including both
        // pre-start and mid-advisor steers) into the Builder's initial start prompt.
        yield* settleTurn(world, {
          threadId: advising.advisorThreadId,
          messageId: advising.advisorPromptMessageId,
          state: "completed",
          reply: "Keep steering state in a dedicated hook.\n\nAGENT_STOP",
        });
        yield* drainSettled;
        yield* scheduler.drain;

        const builderTurn = turnStarts(world).find(
          (cmd) => cmd.threadId === advising.workerThreadId,
        );
        assert.ok(builderTurn, "expected builder to receive its initial start prompt");
        assert.include(
          builderTurn.message.text,
          "You are working one item from this project's Vibe board.",
        );
        assert.include(builderTurn.message.text, "Advisor guidance:");
        assert.include(builderTurn.message.text, "Keep steering state in a dedicated hook.");
        assert.include(builderTurn.message.text, "- Keep the component small and well-tested.");
        assert.include(
          builderTurn.message.text,
          "- Also restore focus to the Steer button on submit.",
        );
      }).pipe(Effect.provide(makeLayer(world)));
    },
  );

  it.effect(
    "preserves queued steering notes when returning an active pre-prompt item to the queue",
    () => {
      const world = newWorld();
      return Effect.gen(function* () {
        const boards = yield* setUp;
        yield* boards.updateBoard({
          projectId,
          autoDequeue: false,
          advisorModelSelection: advisorModel,
        });
        const item = yield* boards.createItem({
          projectId,
          title: "Return while advising",
          description: "Preserve queued steering.",
        });
        yield* boards.startItem(item.itemId);
        const scheduler = yield* VibeScheduler;
        yield* scheduler.drain;
        yield* scheduler.drain;

        // Steer while Advisor is running (queued on resumeNote), then return item to queue.
        const queuedSteer = yield* boards.steerItem({
          itemId: item.itemId,
          message: "Preserve this steer across queue return.",
        });
        assert.strictEqual(queuedSteer.delivery, "queued");
        yield* boards.moveItem({
          itemId: item.itemId,
          beforeItemId: null,
          pauseAutoDequeue: true,
        });

        // Disable advisor and restart: Builder must still receive the preserved steering note.
        yield* boards.updateBoard({ projectId, advisorModelSelection: null });
        yield* boards.startItem(item.itemId);
        yield* scheduler.drain;
        yield* scheduler.drain;

        const builderPrompt = lastTurnStart(world);
        assert.include(builderPrompt.message.text, "Steering instructions from the owner:");
        assert.include(builderPrompt.message.text, "- Preserve this steer across queue return.");
      }).pipe(Effect.provide(makeLayer(world)));
    },
  );

  it.effect(
    "queues steering on paused items returned to queue instead of bypassing queue concurrency",
    () => {
      const world = newWorld();
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const item = yield* startItem(world, "Paused item");
        assert.ok(item.workerThreadId);
        yield* boards.moveItem({
          itemId: item.itemId,
          beforeItemId: null,
          pauseAutoDequeue: true,
        });
        const turnsBefore = turnStarts(world).length;

        const steered = yield* boards.steerItem({
          itemId: item.itemId,
          message: "Prioritize error states when resuming.",
        });
        assert.strictEqual(steered.delivery, "queued");
        assert.isNull(steered.threadId);
        assert.strictEqual(turnStarts(world).length, turnsBefore);

        yield* boards.startItem(item.itemId);
        const scheduler = yield* VibeScheduler;
        yield* scheduler.drain;
        yield* scheduler.drain;

        const resumePrompt = lastTurnStart(world);
        assert.include(resumePrompt.message.text, "Steering instructions from the owner:");
        assert.include(resumePrompt.message.text, "- Prioritize error states when resuming.");
      }).pipe(Effect.provide(makeLayer(world)));
    },
  );

  it.effect(
    "rejects steering completed, release-staged, merging, checkout-paused, cancelled, or missing-thread items cleanly",
    () => {
      const world = newWorld();
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const store = yield* VibeStore;
        const item = yield* startItem(world, "Finished ticket");
        assert.ok(item.workerThreadId);
        const record = Option.getOrThrow(yield* store.getItem(item.itemId));

        // Staged in Release -> rejected so approved checkout isn't mutated.
        yield* store.saveItem({ ...record, status: "ready-to-release" });
        const stagedErr = yield* Effect.flip(
          boards.steerItem({ itemId: item.itemId, message: "Tweak copy" }),
        );
        assert.include(stagedErr.message, "staged for Merge cannot be steered");

        // Actively merging -> rejected so builder doesn't race with merge/audit.
        yield* store.saveItem({ ...record, status: "merging" });
        const mergingErr = yield* Effect.flip(
          boards.steerItem({ itemId: item.itemId, message: "Hold on" }),
        );
        assert.include(mergingErr.message, "currently merging cannot be steered");

        // Frozen awaiting owner checkout decision -> rejected.
        yield* store.saveItem({
          ...record,
          status: "needs-you",
          attention: {
            kind: "reviewer-edited",
            message: "Checkout changed during review.",
            at: "2026-12-14T11:02:00.000Z",
          },
        });
        const checkoutPausedErr = yield* Effect.flip(
          boards.steerItem({ itemId: item.itemId, message: "Keep going" }),
        );
        assert.include(checkoutPausedErr.message, "awaiting a checkout decision cannot be steered");

        // Restore working state, then remove worker thread -> clear error, no silent drop.
        yield* store.saveItem(record);
        world.shells.delete(item.workerThreadId);
        const missingErr = yield* Effect.flip(
          boards.steerItem({ itemId: item.itemId, message: "Hello?" }),
        );
        assert.include(missingErr.message, "worker chat is no longer available");

        // Completed item -> rejected.
        yield* store.saveItem({
          ...record,
          status: "done",
          completedAt: "2026-12-14T11:00:00.000Z",
        });
        const doneErr = yield* Effect.flip(
          boards.steerItem({ itemId: item.itemId, message: "Too late" }),
        );
        assert.include(doneErr.message, "Completed items cannot be steered");

        // Cancelled item -> rejected.
        yield* store.saveItem({
          ...record,
          status: "needs-you",
          attention: {
            kind: "reviewer-edit-cancelled",
            message: "Attempt cancelled.",
            at: "2026-12-14T11:05:00.000Z",
          },
        });
        const cancelledErr = yield* Effect.flip(
          boards.steerItem({ itemId: item.itemId, message: "Retry me" }),
        );
        assert.include(cancelledErr.message, "Cancelled items cannot be steered");
      }).pipe(Effect.provide(makeLayer(world)));
    },
  );

  it.effect(
    "delivers attached images to an active worker thread and validates steer attachment limits/mime/size",
    () => {
      const stateDir = NodeFS.mkdtempSync(
        NodePath.join(NodeOS.tmpdir(), "solla-vibe-live-steer-img-"),
      );
      const attachmentsDir = NodePath.join(stateDir, "attachments");
      NodeFS.mkdirSync(attachmentsDir, { recursive: true });
      const testServerConfig = Layer.succeed(ServerConfig, {
        attachmentsDir,
        stateDir,
        baseDir: stateDir,
      } as never);
      const world = newWorld();
      const makeUpload = (name: string): UploadChatImageAttachment => ({
        ...mockupUpload,
        name: name as UploadChatImageAttachment["name"],
      });
      return Effect.ensuring(
        Effect.gen(function* () {
          const boards = yield* setUp;
          const item = yield* startItem(world, "Steer active worker with images");
          assert.ok(item.workerThreadId);

          const beforeTurns = turnStarts(world).length;
          const steered = yield* boards.steerItem({
            itemId: item.itemId,
            message: "Match the padding in this screenshot.",
            attachments: [makeUpload("padding.png")],
          });
          assert.strictEqual(steered.delivery, "thread");
          assert.strictEqual(steered.threadId, item.workerThreadId);
          assert.strictEqual(turnStarts(world).length, beforeTurns + 1);
          const steerTurn = lastTurnStart(world);
          assert.strictEqual(steerTurn.threadId, item.workerThreadId);
          assert.strictEqual(steerTurn.message.text, "Match the padding in this screenshot.");
          assert.strictEqual(steerTurn.message.attachments.length, 1);
          assert.strictEqual(steerTurn.message.attachments[0]?.name, "padding.png");
          assert.strictEqual(NodeFS.readdirSync(attachmentsDir).length, 1);

          // Image-only live steer succeeds and delivers the image attachment.
          const imageOnly = yield* boards.steerItem({
            itemId: item.itemId,
            message: "",
            attachments: [makeUpload("only-image.png")],
          });
          assert.strictEqual(imageOnly.delivery, "thread");
          const imageOnlyTurn = lastTurnStart(world);
          assert.strictEqual(imageOnlyTurn.message.text, "");
          assert.strictEqual(imageOnlyTurn.message.attachments.length, 1);
          assert.strictEqual(imageOnlyTurn.message.attachments[0]?.name, "only-image.png");

          // Validation errors reject cleanly without dispatching turns or writing orphan files.
          const filesBeforeInvalid = NodeFS.readdirSync(attachmentsDir).length;
          const turnsBeforeInvalid = turnStarts(world).length;
          const tooManyErr = yield* Effect.flip(
            boards.steerItem({
              itemId: item.itemId,
              message: "Too many",
              attachments: Array.from({ length: VIBE_MAX_ITEM_ATTACHMENTS + 1 }, (_, i) =>
                makeUpload(`extra-${i}.png`),
              ),
            }),
          );
          assert.strictEqual(tooManyErr._tag, "VibeInvalidRequestError");

          const badMimeErr = yield* Effect.flip(
            boards.steerItem({
              itemId: item.itemId,
              message: "Bad mime",
              attachments: [
                {
                  ...makeUpload("bad.txt"),
                  mimeType: "text/plain" as UploadChatImageAttachment["mimeType"],
                  dataUrl:
                    "data:text/plain;base64,aGVsbG8=" as UploadChatImageAttachment["dataUrl"],
                },
              ],
            }),
          );
          assert.strictEqual(badMimeErr._tag, "VibeInvalidRequestError");

          const tooBigErr = yield* Effect.flip(
            boards.steerItem({
              itemId: item.itemId,
              message: "Too big",
              attachments: [
                {
                  ...makeUpload("huge.png"),
                  sizeBytes: NonNegativeInt.make(PROVIDER_SEND_TURN_MAX_IMAGE_BYTES + 1),
                },
              ],
            }),
          );
          assert.strictEqual(tooBigErr._tag, "VibeInvalidRequestError");

          assert.strictEqual(turnStarts(world).length, turnsBeforeInvalid);
          assert.strictEqual(NodeFS.readdirSync(attachmentsDir).length, filesBeforeInvalid);
        }).pipe(Effect.provide(makeLayer(world).pipe(Layer.provideMerge(testServerConfig)))),
        Effect.sync(() => {
          NodeFS.rmSync(stateDir, { recursive: true, force: true });
        }),
      );
    },
  );

  it.effect(
    "persists attached images on queued item steering without losing existing attachments, enforces per-item cap, and delivers them on start and resume",
    () => {
      const stateDir = NodeFS.mkdtempSync(
        NodePath.join(NodeOS.tmpdir(), "solla-vibe-queued-steer-img-"),
      );
      const attachmentsDir = NodePath.join(stateDir, "attachments");
      NodeFS.mkdirSync(attachmentsDir, { recursive: true });
      const testServerConfig = Layer.succeed(ServerConfig, {
        attachmentsDir,
        stateDir,
        baseDir: stateDir,
      } as never);
      const world = newWorld();
      const makeUpload = (name: string): UploadChatImageAttachment => ({
        ...mockupUpload,
        name: name as UploadChatImageAttachment["name"],
      });
      return Effect.ensuring(
        Effect.gen(function* () {
          const boards = yield* setUp;
          const scheduler = yield* VibeScheduler;
          yield* boards.updateBoard({ projectId, autoDequeue: false });

          // 1. Fresh queued item with an existing attachment receives queued steer image.
          const queued = yield* boards.createItem({
            projectId,
            title: "Queued ticket with images",
            description: "Build from original and steered mockups.",
            attachments: [makeUpload("original.png")],
          });
          assert.strictEqual(queued.attachments?.length, 1);

          const steered = yield* boards.steerItem({
            itemId: queued.itemId,
            message: "Also match this hover state.",
            attachments: [makeUpload("hover-state.png")],
          });
          assert.strictEqual(steered.delivery, "queued");
          assert.isNull(steered.threadId);
          assert.deepStrictEqual(
            steered.item.attachments?.map((entry) => entry.name),
            ["original.png", "hover-state.png"],
          );

          // Enforcing per-item cap when existing + new exceeds VIBE_MAX_ITEM_ATTACHMENTS.
          const overflowErr = yield* Effect.flip(
            boards.steerItem({
              itemId: queued.itemId,
              message: "Overflowing attachments",
              attachments: Array.from({ length: VIBE_MAX_ITEM_ATTACHMENTS - 1 }, (_, i) =>
                makeUpload(`overflow-${i}.png`),
              ),
            }),
          );
          assert.strictEqual(overflowErr._tag, "VibeInvalidRequestError");
          assert.strictEqual((yield* getItem(queued.itemId)).attachments?.length, 2);

          // Starting the queued item delivers both the original and queued-steer images.
          yield* boards.startItem(queued.itemId);
          yield* scheduler.drain;
          yield* scheduler.drain;

          const startTurn = lastTurnStart(world);
          assert.include(startTurn.message.text, "Also match this hover state.");
          assert.deepStrictEqual(
            startTurn.message.attachments.map((entry) => entry.name),
            ["original.png", "hover-state.png"],
          );

          // Record delivery of the initial prompt before pausing/returning to queue,
          // then verify resuming sends only the newly attached queued-steer image.
          yield* settleTurn(world, {
            threadId: startTurn.threadId,
            messageId: startTurn.message.messageId,
            state: "interrupted",
          });

          // 2. Return active item to queue, queue another steer with a new image, then resume:
          // only the newly attached undelivered steer image is sent on resume without losing prior attachments.
          yield* boards.moveItem({
            itemId: queued.itemId,
            beforeItemId: null,
            pauseAutoDequeue: true,
          });
          const resumeSteered = yield* boards.steerItem({
            itemId: queued.itemId,
            message: "Update dark mode border too.",
            attachments: [makeUpload("dark-border.png")],
          });
          assert.strictEqual(resumeSteered.delivery, "queued");
          assert.deepStrictEqual(
            resumeSteered.item.attachments?.map((entry) => entry.name),
            ["original.png", "hover-state.png", "dark-border.png"],
          );

          yield* boards.startItem(queued.itemId);
          yield* scheduler.drain;
          yield* scheduler.drain;

          const resumeTurn = lastTurnStart(world);
          assert.include(resumeTurn.message.text, "Update dark mode border too.");
          assert.deepStrictEqual(
            resumeTurn.message.attachments.map((entry) => entry.name),
            ["dark-border.png"],
          );
        }).pipe(Effect.provide(makeLayer(world).pipe(Layer.provideMerge(testServerConfig)))),
        Effect.sync(() => {
          NodeFS.rmSync(stateDir, { recursive: true, force: true });
        }),
      );
    },
  );

  it.effect(
    "applies per-ticket Builder, Reviewer, and Advisor overrides with fallback to board defaults and null reset",
    () => {
      const world = newWorld();
      const boardBuilder: ModelSelection = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-board-builder",
        options: [{ id: "reasoningEffort", value: "medium" }],
      };
      const boardReviewer: ModelSelection = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-board-reviewer",
      };
      const ticketBuilder: ModelSelection = {
        instanceId: ProviderInstanceId.make("claude_work"),
        model: "claude-opus-4-6",
        options: [{ id: "effort", value: "high" }],
      };
      const ticketReviewer: ModelSelection = {
        instanceId: ProviderInstanceId.make("antigravity"),
        model: "gemini-4-neon",
        options: [{ id: "effort", value: "xhigh" }],
      };
      const ticketAdvisor: ModelSelection = {
        instanceId: ProviderInstanceId.make("claude_work"),
        model: "claude-sonnet-4-6",
        options: [{ id: "effort", value: "high" }],
      };
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        // Board has Builder and Reviewer defaults, and Advisor OFF (null).
        yield* boards.updateBoard({
          projectId,
          modelSelection: boardBuilder,
          reviewerModelSelection: boardReviewer,
          advisorModelSelection: null,
        });

        // Create item with all 3 per-ticket role overrides (including enabling Advisor for this ticket).
        const created = yield* boards.createItem({
          projectId,
          title: "Complex architecture change",
          description: "Needs dedicated account and advisor.",
          builderModelSelection: ticketBuilder,
          reviewerModelSelection: ticketReviewer,
          advisorModelSelection: ticketAdvisor,
        });
        assert.deepStrictEqual(created.builderModelSelection, ticketBuilder);
        assert.deepStrictEqual(created.reviewerModelSelection, ticketReviewer);
        assert.deepStrictEqual(created.advisorModelSelection, ticketAdvisor);

        // Claim -> creates worker chat with ticketBuilder.
        yield* scheduler.drain;
        // Start -> triggers per-ticket Advisor even though board advisor is null.
        yield* scheduler.drain;
        // Advisor prompt dispatched.
        yield* scheduler.drain;

        const advising = yield* getItem(created.itemId);
        assert.ok(advising.workerThreadId);
        assert.ok(advising.advisorThreadId);
        assert.ok(advising.advisorPromptMessageId);

        const workerCreate = world.commands.find(
          (command) =>
            command.type === "thread.create" && command.threadId === advising.workerThreadId,
        );
        const advisorCreate = world.commands.find(
          (command) =>
            command.type === "thread.create" && command.threadId === advising.advisorThreadId,
        );
        assert.ok(workerCreate && workerCreate.type === "thread.create");
        assert.ok(advisorCreate && advisorCreate.type === "thread.create");
        assert.deepStrictEqual(workerCreate.modelSelection, ticketBuilder);
        assert.deepStrictEqual(advisorCreate.modelSelection, ticketAdvisor);

        // Settle advisor -> builder turn starts with ticketBuilder.
        yield* settleTurn(world, {
          threadId: advising.advisorThreadId,
          messageId: advising.advisorPromptMessageId,
          state: "completed",
          reply: "Keep changes scoped.\n\nAGENT_STOP",
        });
        yield* drainSettled;

        const builderTurn = lastTurnStart(world);
        assert.strictEqual(builderTurn.threadId, advising.workerThreadId);
        assert.deepStrictEqual(builderTurn.modelSelection, ticketBuilder);

        // Hand in work -> reviewer uses ticketReviewer.
        const review1 = yield* handInAndOpenReview(world, created.itemId);
        const reviewerCreate = world.commands.find(
          (command) =>
            command.type === "thread.create" && command.threadId === review1.reviewerThreadId,
        );
        assert.ok(reviewerCreate && reviewerCreate.type === "thread.create");
        assert.deepStrictEqual(reviewerCreate.modelSelection, ticketReviewer);

        // Reset ticket overrides back to null (inherit board defaults) while round 1 fails.
        const cleared = yield* boards.updateItem({
          itemId: created.itemId,
          builderModelSelection: null,
          reviewerModelSelection: null,
          advisorModelSelection: null,
        });
        assert.strictEqual(cleared.builderModelSelection, null);
        assert.strictEqual(cleared.reviewerModelSelection, null);
        assert.strictEqual(cleared.advisorModelSelection, null);

        // Round 1 fails -> next builder turn falls back to boardBuilder, and round 2 reviewer falls back to boardReviewer.
        yield* gradeAndSettle(world, review1, failingGrades);
        yield* scheduler.drain;

        const fallbackBuilderTurn = lastTurnStart(world);
        assert.strictEqual(fallbackBuilderTurn.threadId, advising.workerThreadId);
        assert.deepStrictEqual(fallbackBuilderTurn.modelSelection, boardBuilder);

        const review2 = yield* handInAndOpenReview(world, created.itemId);
        const review2Turn = world.commands.findLast(
          (command) =>
            command.type === "thread.turn.start" && command.threadId === review2.reviewerThreadId,
        );
        assert.ok(review2Turn && review2Turn.type === "thread.turn.start");
        assert.deepStrictEqual(review2Turn.modelSelection, boardReviewer);
      }).pipe(Effect.provide(makeLayer(world)));
    },
  );

  it.effect(
    "syncs active ticket builder on override update, revives usage-paused tickets, and preserves overrides across retries",
    () => {
      const world = newWorld();
      const boardBuilder: ModelSelection = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-board-default",
      };
      const boardBuilderUpdated: ModelSelection = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-board-next",
      };
      const ticketOverrideA: ModelSelection = {
        instanceId: ProviderInstanceId.make("claude_a"),
        model: "claude-opus-4-6",
        options: [{ id: "effort", value: "medium" }],
      };
      const ticketOverrideB: ModelSelection = {
        instanceId: ProviderInstanceId.make("claude_b"),
        model: "claude-opus-4-6",
        options: [{ id: "effort", value: "high" }],
      };
      const ticketReviewerOverride: ModelSelection = {
        instanceId: ProviderInstanceId.make("antigravity"),
        model: "gemini-4-neon",
        options: [{ id: "effort", value: "high" }],
      };
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        yield* boards.updateBoard({
          projectId,
          modelSelection: boardBuilder,
          reviewerModelSelection: null,
          advisorModelSelection: null,
        });

        const item = yield* startItem(world, "Investigate memory leak");
        const working = yield* getItem(item.itemId);
        assert.ok(working.workerThreadId);
        assert.ok(working.promptMessageId);
        // Mark the initial builder prompt turn as actively running.
        const workerShell = world.shells.get(working.workerThreadId)!;
        const activeTurnId = TurnId.make("turn-ticket-override-1");
        world.shells.set(working.workerThreadId, {
          ...workerShell,
          session: {
            threadId: working.workerThreadId,
            status: "running",
            providerName: "mock",
            runtimeMode: "full-access",
            activeTurnId,
            lastError: null,
            updatedAt: "2026-12-15T10:01:00.000Z",
          } as never,
        });

        // Update both Builder and Reviewer overrides while the item is actively working.
        const commandsBeforeUpdate = world.commands.length;
        yield* boards.updateItem({
          itemId: item.itemId,
          builderModelSelection: ticketOverrideA,
          reviewerModelSelection: ticketReviewerOverride,
        });
        yield* scheduler.drain;

        // Active builder chat is immediately switched via guarded Settings updated turn
        // before thread metadata is synced to ticketOverrideA.
        const switchCommands = world.commands.slice(commandsBeforeUpdate);
        const switchTurnIndex = switchCommands.findIndex(
          (command) =>
            command.type === "thread.turn.start" && command.threadId === working.workerThreadId,
        );
        const metaUpdateIndex = switchCommands.findIndex(
          (command) =>
            command.type === "thread.meta.update" && command.threadId === working.workerThreadId,
        );
        assert.isTrue(switchTurnIndex >= 0);
        assert.isTrue(metaUpdateIndex > switchTurnIndex);

        const switchTurn = switchCommands[switchTurnIndex];
        assert.ok(switchTurn && switchTurn.type === "thread.turn.start");
        assert.strictEqual(switchTurn.expectedActiveTurnId, activeTurnId);
        assert.deepStrictEqual(switchTurn.modelSelection, ticketOverrideA);
        assert.include(
          switchTurn.message.text,
          "Settings updated: claude-opus-4-6 with medium effort",
        );

        const metaUpdate = switchCommands[metaUpdateIndex];
        assert.ok(metaUpdate && metaUpdate.type === "thread.meta.update");
        assert.deepStrictEqual(metaUpdate.modelSelection, ticketOverrideA);

        const detailAfterUpdate = yield* boards.itemDetail(item.itemId);
        const updateNote = detailAfterUpdate.notes.find((entry) =>
          entry.text.includes("Updated ticket role models"),
        );
        assert.ok(updateNote);
        assert.include(updateNote.text, "switching active builder immediately");
        assert.notInclude(updateNote.text, "next turn");

        // Simulate Builder hitting usage limit -> needs-you.
        const afterSwitch = yield* getItem(item.itemId);
        assert.ok(afterSwitch.promptMessageId);
        assert.strictEqual(afterSwitch.promptMessageId, switchTurn.message.messageId);
        yield* settleTurn(world, {
          threadId: working.workerThreadId,
          messageId: afterSwitch.promptMessageId,
          state: "error",
          lastError: "Usage limit exceeded on claude_a",
        });
        yield* drainSettled;

        const paused = yield* getItem(item.itemId);
        assert.strictEqual(paused.status, "needs-you");
        assert.strictEqual(paused.attention?.kind, "usage-limit");

        // Changing the BOARD default must NOT revive this ticket because its Builder is pinned by a ticket override.
        yield* boards.updateBoard({
          projectId,
          modelSelection: boardBuilderUpdated,
        });
        const stillPaused = yield* getItem(item.itemId);
        assert.strictEqual(stillPaused.status, "needs-you");

        // Updating the TICKET's Builder override to another account revives it automatically.
        const revived = yield* boards.updateItem({
          itemId: item.itemId,
          builderModelSelection: ticketOverrideB,
        });
        assert.strictEqual(revived.status, "queued");
        assert.deepStrictEqual(revived.builderModelSelection, ticketOverrideB);
        assert.deepStrictEqual(revived.reviewerModelSelection, ticketReviewerOverride);

        // Manual retry also preserves per-ticket overrides.
        const store = yield* VibeStore;
        const currentRecord = yield* getItem(item.itemId);
        yield* store.saveItem({
          ...currentRecord,
          status: "needs-you",
          attention: {
            kind: "stopped",
            message: "Paused manually.",
            at: "2026-12-15T10:00:00.000Z",
          },
        });
        const retried = yield* boards.retryItem(item.itemId, "front");
        assert.strictEqual(retried.status, "queued");
        assert.deepStrictEqual(retried.builderModelSelection, ticketOverrideB);
        assert.deepStrictEqual(retried.reviewerModelSelection, ticketReviewerOverride);
      }).pipe(Effect.provide(makeLayer(world)));
    },
  );

  it.effect(
    "immediately switches an active builder on effort-only edits, resets to board default, and retries cleanly when deferred",
    () => {
      const world = newWorld();
      const boardBuilderMedium: ModelSelection = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.4",
        options: [{ id: "reasoningEffort", value: "medium" }],
      };
      const ticketBuilderHigh: ModelSelection = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.4",
        options: [{ id: "reasoningEffort", value: "high" }],
      };
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        yield* boards.updateBoard({
          projectId,
          modelSelection: boardBuilderMedium,
          reviewerModelSelection: null,
          advisorModelSelection: null,
        });

        const item = yield* startItem(world, "Effort switch test");
        const working = yield* getItem(item.itemId);
        assert.ok(working.workerThreadId);
        assert.ok(working.promptMessageId);

        const activeTurn1 = TurnId.make("turn-effort-1");
        world.shells.set(working.workerThreadId, {
          ...world.shells.get(working.workerThreadId)!,
          session: {
            threadId: working.workerThreadId,
            status: "running",
            providerName: "mock",
            runtimeMode: "full-access",
            activeTurnId: activeTurn1,
            lastError: null,
            updatedAt: "2026-12-15T10:02:00.000Z",
          } as never,
        });

        // 1. Effort-only change (medium -> high on same provider & model) switches immediately
        const beforeEffortChange = world.commands.length;
        yield* boards.updateItem({
          itemId: item.itemId,
          builderModelSelection: ticketBuilderHigh,
        });
        yield* scheduler.drain;

        const effortCommands = world.commands.slice(beforeEffortChange);
        const effortSwitchTurn = effortCommands.find(
          (command) =>
            command.type === "thread.turn.start" && command.threadId === working.workerThreadId,
        );
        assert.ok(effortSwitchTurn && effortSwitchTurn.type === "thread.turn.start");
        assert.strictEqual(effortSwitchTurn.expectedActiveTurnId, activeTurn1);
        assert.deepStrictEqual(effortSwitchTurn.modelSelection, ticketBuilderHigh);
        assert.include(effortSwitchTurn.message.text, "Settings updated: gpt-5.4 with high effort");

        const afterEffortSwitch = yield* getItem(item.itemId);
        assert.strictEqual(afterEffortSwitch.promptMessageId, effortSwitchTurn.message.messageId);

        // 2. Resetting builder override back to null (board default medium) also switches immediately
        const activeTurn2 = TurnId.make("turn-effort-2");
        world.shells.set(working.workerThreadId, {
          ...world.shells.get(working.workerThreadId)!,
          session: {
            threadId: working.workerThreadId,
            status: "running",
            providerName: "mock",
            runtimeMode: "full-access",
            activeTurnId: activeTurn2,
            lastError: null,
            updatedAt: "2026-12-15T10:03:00.000Z",
          } as never,
        });

        const beforeReset = world.commands.length;
        yield* boards.updateItem({
          itemId: item.itemId,
          builderModelSelection: null,
        });
        yield* scheduler.drain;

        const resetCommands = world.commands.slice(beforeReset);
        const resetSwitchTurn = resetCommands.find(
          (command) =>
            command.type === "thread.turn.start" && command.threadId === working.workerThreadId,
        );
        assert.ok(resetSwitchTurn && resetSwitchTurn.type === "thread.turn.start");
        assert.strictEqual(resetSwitchTurn.expectedActiveTurnId, activeTurn2);
        assert.deepStrictEqual(resetSwitchTurn.modelSelection, boardBuilderMedium);
        assert.include(
          resetSwitchTurn.message.text,
          "Settings updated: gpt-5.4 with medium effort",
        );

        // 3. If a switch dispatch is transiently skipped (e.g. mergePriority during pending interrupts),
        //    thread metadata must NOT be prematurely overwritten, and the switch lands once unblocked.
        const store = yield* VibeStore;
        const activeTurn3 = TurnId.make("turn-effort-3");
        world.shells.set(working.workerThreadId, {
          ...world.shells.get(working.workerThreadId)!,
          session: {
            threadId: working.workerThreadId,
            status: "running",
            providerName: "mock",
            runtimeMode: "full-access",
            activeTurnId: activeTurn3,
            lastError: null,
            updatedAt: "2026-12-15T10:04:00.000Z",
          } as never,
        });
        const currentForDefer = yield* getItem(item.itemId);
        yield* store.saveItem({ ...currentForDefer, mergePriority: true });
        const pendingInterruptThreadId = ThreadId.make("vibe-item:other-pending");
        world.deferInterrupts.add(pendingInterruptThreadId);
        yield* store.savePendingInterrupt({
          projectId,
          threadId: pendingInterruptThreadId,
          commandId: CommandId.make("vibe-pause:pending-test"),
          requestedAt: "2026-12-15T10:04:00.000Z",
        });

        const beforeDeferred = world.commands.length;
        yield* boards.updateItem({
          itemId: item.itemId,
          builderModelSelection: ticketBuilderHigh,
        });
        yield* scheduler.drain;

        // While deferred, neither turn.start nor premature meta.update was sent
        const deferredCommands = world.commands.slice(beforeDeferred);
        assert.strictEqual(
          deferredCommands.filter((c) => "threadId" in c && c.threadId === working.workerThreadId)
            .length,
          0,
        );
        assert.deepStrictEqual(
          world.shells.get(working.workerThreadId)?.modelSelection,
          boardBuilderMedium,
        );

        // Once the pending interrupt clears, the next drain immediately executes the switch!
        world.deferInterrupts.delete(pendingInterruptThreadId);
        const pendingRows = yield* store.listPendingInterrupts(projectId);
        for (const pending of pendingRows) {
          yield* store.recordInterruptOutcome({
            threadId: pending.threadId,
            commandId: pending.commandId,
            stopped: true,
          });
        }
        yield* scheduler.drain;

        const retriedSwitchTurn = world.commands
          .slice(beforeDeferred)
          .find(
            (command) =>
              command.type === "thread.turn.start" && command.threadId === working.workerThreadId,
          );
        assert.ok(retriedSwitchTurn && retriedSwitchTurn.type === "thread.turn.start");
        assert.strictEqual(retriedSwitchTurn.expectedActiveTurnId, activeTurn3);
        assert.deepStrictEqual(retriedSwitchTurn.modelSelection, ticketBuilderHigh);
        assert.deepStrictEqual(
          world.shells.get(working.workerThreadId)?.modelSelection,
          ticketBuilderHigh,
        );
      }).pipe(Effect.provide(makeLayer(world)));
    },
  );
});

describe("fast (expedited) mode", () => {
  it.effect("persists the board defaults, item overrides and per-directory fast deploys", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      const boards = yield* setUp;
      const initial = yield* boards.snapshot(projectId);
      assert.deepStrictEqual(
        [initial.board.fastMode, initial.board.fastRelease, initial.board.fastDeploy],
        [false, false, false],
      );
      const saved = yield* boards.updateBoard({
        projectId,
        fastMode: true,
        fastRelease: true,
        fastDeploy: true,
      });
      assert.deepStrictEqual(
        [saved.board.fastMode, saved.board.fastRelease, saved.board.fastDeploy],
        [true, true, true],
      );
      const fast = yield* boards.snapshot(projectId);
      assert.deepStrictEqual(
        [fast.board.fastMode, fast.board.fastRelease, fast.board.fastDeploy],
        [true, true, true],
      );
      assert.isTrue((yield* boards.releasePreview(projectId)).fastDeploy);

      const inherits = yield* boards.createItem({ projectId, title: "Inherit", description: "" });
      const standard = yield* boards.createItem({
        projectId,
        title: "Standard",
        description: "",
        fastMode: false,
      });
      assert.isNull((yield* getItem(inherits.itemId)).fastMode);
      assert.isFalse((yield* getItem(standard.itemId)).fastMode);
      yield* boards.updateItem({ itemId: standard.itemId, fastMode: null });
      assert.isNull((yield* getItem(standard.itemId)).fastMode);

      // Turning one setting off leaves the others alone.
      yield* boards.updateBoard({ projectId, fastDeploy: false });
      const mixed = yield* boards.snapshot(projectId);
      assert.deepStrictEqual(
        [mixed.board.fastMode, mixed.board.fastRelease, mixed.board.fastDeploy],
        [true, true, false],
      );
    }).pipe(Effect.provide(makeLayer(world)));
  });

  it.effect("runs a fast item statically and keeps the round's mode when the item changes", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      const boards = yield* setUp;
      const scheduler = yield* VibeScheduler;
      const created = yield* boards.createItem({
        projectId,
        title: "Rename the save button",
        description: "## Acceptance\n- [execution] The save button reads Save draft",
        fastMode: true,
      });
      yield* scheduler.drain; // claim + chat
      yield* scheduler.drain; // first prompt
      const item = yield* getItem(created.itemId);
      assert.include(lastTurnStart(world).message.text, VIBE_FAST_BUILDER_NOTE);
      assert.notInclude(lastTurnStart(world).message.text, "prove behavior with tests");

      const review = yield* handInAndOpenReview(world, item.itemId);
      assert.isTrue(review.fastMode);
      const published = (yield* boards.snapshot(projectId)).reviews.find(
        (entry) => entry.reviewId === review.reviewId,
      );
      assert.isTrue(published?.fastMode);
      const reviewerPrompt = lastTurnStart(world).message.text;
      assert.include(
        reviewerPrompt,
        "Fast mode: the owner opted this item into fast (expedited) review",
      );
      assert.notInclude(reviewerPrompt, "C1 [requires execution]");

      // The owner switches the item back mid-review: this round keeps its fast gate.
      yield* boards.updateItem({ itemId: item.itemId, fastMode: false });
      const detail = yield* boards.itemDetail(item.itemId);
      assert.isTrue(
        detail.notes.some((note) =>
          note.text.startsWith("Fast mode → standard; the current review keeps its mode"),
        ),
      );
      yield* boards.submitReview({
        threadId: review.reviewerThreadId,
        grades: passingGrades,
        summary: "Reviewed statically.",
        evidence: yield* passingEvidence(review.reviewerThreadId),
      });
      // The fast gate takes a static inspection for an [execution] criterion.
      const graded = Option.getOrThrow(yield* (yield* VibeStore).getReview(review.reviewId));
      assert.deepStrictEqual(graded.grades, passingGrades);
      assert.isTrue(graded.fastMode);
      assert.isTrue(
        (yield* boards.itemDetail(item.itemId)).notes.some((note) =>
          note.text.includes("C1 · Inspection · reviewer · passed"),
        ),
      );
    }).pipe(Effect.provide(makeLayer(world)));
  });

  it.effect("expedites the Release Agent audit and the Deploy Agent run", () => {
    const world = newWorld();
    const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-fast-release-"));
    const repo = NodePath.join(scratch, "repo");
    const git = (cwd: string, ...args: Array<string>) => {
      const result = runGit(cwd, args);
      if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
      return result.stdout.trim();
    };
    NodeFS.mkdirSync(repo);
    git(repo, "init", "--initial-branch=main");
    git(repo, "config", "user.name", "Test Author");
    git(repo, "config", "user.email", "work@example.com");
    git(repo, "config", "commit.gpgsign", "false");
    NodeFS.writeFileSync(NodePath.join(repo, "app.txt"), "base\n");
    git(repo, "add", "--all");
    git(repo, "commit", "--message", "initial");
    world.workspaceRoot = repo;

    return Effect.gen(function* () {
      const boards = yield* setUp;
      const scheduler = yield* VibeScheduler;
      yield* boards.updateBoard({
        projectId,
        releaseApproval: "manual",
        fastRelease: true,
        deployMode: "auto",
        deployPrompt: "Run the install script.",
        fastDeploy: true,
      });
      const item = yield* startItem(world, "Ship a fast change");
      assert.ok(item.worktreePath);
      NodeFS.writeFileSync(NodePath.join(item.worktreePath, "app.txt"), "base\nfast\n");
      const review = yield* handInAndOpenReview(world, item.itemId);
      // fastRelease and fastDeploy leave the item's build and review standard.
      assert.isUndefined(review.fastMode);
      yield* gradeAndSettle(world, review, passingGrades);

      yield* boards.shipRelease({ projectId });
      yield* scheduler.drain;
      const auditing = yield* getItem(item.itemId);
      assert.ok(auditing.releaseThreadId);
      const releasePrompt = lastTurnStart(world).message.text;
      assert.include(releasePrompt, "3. Fast merge audit:");
      assert.notInclude(releasePrompt, "Run targeted checks/tests if needed");

      yield* boards.submitReleaseDecision({
        threadId: auditing.releaseThreadId!,
        verdict: "approve",
        summary: "Clean merge.",
        releaseVersion: "v1.0.1",
      });
      yield* scheduler.drain;
      yield* scheduler.drain;
      const deployment = (yield* boards.snapshot(projectId)).recentReleases[0];
      assert.ok(deployment?.deployThreadId, "Deploy Agent launched");
      const deployPrompt = lastTurnStart(world).message.text;
      assert.strictEqual(lastTurnStart(world).threadId, deployment.deployThreadId);
      assert.include(deployPrompt, "- Fast deploy:");
      assert.include(deployPrompt, "Run the install script.");
    }).pipe(
      Effect.provide(makeLayer(world, { realGit: true })),
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true }))),
    );
  });

  it.effect("keeps standard items on the standard gate when the board is fast", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      const boards = yield* setUp;
      const scheduler = yield* VibeScheduler;
      yield* boards.updateBoard({ projectId, fastMode: true });
      const created = yield* boards.createItem({
        projectId,
        title: "Rename the save button",
        description: "## Acceptance\n- [execution] The save button reads Save draft",
        fastMode: false,
      });
      yield* scheduler.drain;
      yield* scheduler.drain;
      assert.notInclude(lastTurnStart(world).message.text, VIBE_FAST_BUILDER_NOTE);
      const review = yield* handInAndOpenReview(world, created.itemId);
      assert.isUndefined(review.fastMode);
      assert.isUndefined(
        (yield* boards.snapshot(projectId)).reviews.find(
          (entry) => entry.reviewId === review.reviewId,
        )?.fastMode,
      );
      assert.include(lastTurnStart(world).message.text, "C1 [requires execution]");
      const refused = yield* boards
        .submitReview({
          threadId: review.reviewerThreadId,
          grades: passingGrades,
          summary: "Reviewed statically.",
          evidence: yield* passingEvidence(review.reviewerThreadId),
        })
        .pipe(Effect.flip);
      assert.include(refused.message, "C1 requires independent execution proof");
    }).pipe(Effect.provide(makeLayer(world)));
  });
});

type BusyRunner = Effect.Success<typeof makeBusyRunner>;

describe("VibeScheduler on a busy computer", () => {
  /** A board that lands a passed review by itself, one item at a time. */
  const busyFixture = <A, E>(
    test: (
      world: World,
      runner: BusyRunner,
    ) => Effect.Effect<
      A,
      E,
      | VibeBoards
      | VibeScheduler
      | VibeStore
      | SqlClient.SqlClient
      | OrchestrationEngineService
      | ProjectionSnapshotQuery
    >,
  ) =>
    Effect.gen(function* () {
      const runner = yield* makeBusyRunner;
      yield* withReviewerEditRepo(
        (world) =>
          Effect.gen(function* () {
            const boards = yield* setUp;
            yield* boards.updateBoard({
              projectId,
              maxConcurrentAgents: 1,
              releaseApproval: "auto",
              autoReleaseReview: false,
            });
            return yield* test(world, runner);
          }),
        { runnerGate: runner.gate },
      );
    });

  const underReview = Effect.fn("test.underReview")(function* (world: World, file = "app.txt") {
    const item = yield* startItem(world);
    assert.ok(item.worktreePath);
    NodeFS.writeFileSync(NodePath.join(item.worktreePath, file), "built\n");
    const review = yield* handInAndOpenReview(world, item.itemId);
    return { itemId: item.itemId, review };
  });

  /** A passed item whose merge has started but not yet run a step. */
  const passedAndMerging = Effect.fn("test.passedAndMerging")(function* (
    world: World,
    file?: string,
  ) {
    const { itemId, review } = yield* underReview(world, file);
    yield* gradeAndSettle(world, review, passingGrades);
    assert.strictEqual((yield* getItem(itemId)).status, "merging");
    return { itemId, reviewId: review.reviewId };
  });

  const notesOf = (itemId: VibeItemId) =>
    Effect.flatMap(VibeStore, (store) => store.listItemNotes(itemId, 50)).pipe(
      Effect.map((notes) => notes.map((entry) => entry.text)),
    );

  const reviewOf = (reviewId: VibeReviewId) =>
    Effect.flatMap(VibeStore, (store) => store.getReview(reviewId)).pipe(
      Effect.map(Option.getOrThrow),
    );

  /** The item as the board shows it. */
  const shownItem = Effect.fn("test.shownItem")(function* (itemId: VibeItemId) {
    const { items } = yield* (yield* VibeBoards).snapshot(projectId);
    return items.find((item) => item.itemId === itemId)!;
  });

  /** Passes as the scheduler's loop makes them, until the item reaches `status`. */
  const passUntil = Effect.fn("test.passUntil")(function* (
    itemId: VibeItemId,
    status: string,
    everyMs = VIBE_POLL_INTERVAL_MS,
  ) {
    const scheduler = yield* VibeScheduler;
    for (let pass = 0; pass < 60; pass++) {
      yield* scheduler.drain;
      const item = yield* getItem(itemId);
      assert.isNull(item.attention);
      if (item.status === status) return item;
      yield* TestClock.adjust(Duration.millis(everyMs));
    }
    return assert.fail(`the item never reached ${status}`);
  });

  /** Lets hours pass while the item can only wait. */
  const waitForHours = Effect.fn("test.waitForHours")(function* (
    itemId: VibeItemId,
    hours: number,
  ) {
    const scheduler = yield* VibeScheduler;
    const before = yield* getItem(itemId);
    for (let minutes = 0; minutes < hours * 60; minutes += 5) {
      yield* TestClock.adjust(Duration.minutes(5));
      yield* scheduler.drain;
      const item = yield* getItem(itemId);
      assert.strictEqual(item.status, before.status);
      assert.isNull(item.attention);
      assert.strictEqual(item.reviewRound, before.reviewRound);
      assert.strictEqual(item.activeReviewId, before.activeReviewId);
      assert.ok((yield* shownItem(itemId)).computerWait);
    }
  });

  /** A passed review whose verdict waits for the silent runner. */
  const gradedAndWaiting = Effect.fn("test.gradedAndWaiting")(function* (
    world: World,
    runner: BusyRunner,
    review: { readonly reviewerThreadId: ThreadId; readonly promptMessageId: string },
  ) {
    const boards = yield* VibeBoards;
    const scheduler = yield* VibeScheduler;
    runner.state.silent = true;
    yield* runner.throughTimeout(
      boards.submitReview({
        threadId: review.reviewerThreadId,
        grades: passingGrades,
        evidence: yield* passingEvidence(review.reviewerThreadId),
        summary: "Reviewed.",
      }),
    );
    yield* settleTurn(world, {
      threadId: review.reviewerThreadId,
      messageId: review.promptMessageId,
      state: "completed",
    });
    yield* scheduler.drain; // sees the turn settle
    yield* TestClock.adjust(Duration.millis(VIBE_SETTLE_STABLE_MS + 1_000));
    yield* runner.throughTimeout(scheduler.drain);
  });

  const busyPause = (resumeStatus: "reviewing" | "merging") => ({
    kind: "scheduler-timeout" as const,
    message: `${VIBE_COMPUTER_BUSY_PREFIX} to check this item's verification receipts. Vibe tried for 31 minutes.`,
    at: "2026-06-01T12:00:00.000Z",
    resumeStatus,
  });

  /** Queues a ticket whose merge needs work, which holds the board. */
  /** Makes an item's merge need work, so that it holds the board and goes first. */
  const letGoFirst = Effect.fn("test.letGoFirst")(function* (itemId: VibeItemId) {
    yield* (yield* VibeStore).saveItem({
      ...(yield* getItem(itemId)),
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
  });

  const queueBlocker = Effect.gen(function* () {
    const blocker = yield* (yield* VibeBoards).createItem({
      projectId,
      title: "Fix the build",
      description: "[inspection] Inspect the build script.",
    });
    yield* letGoFirst(blocker.itemId);
    return blocker;
  }).pipe(Effect.withSpan("test.queueBlocker"));

  const mainHead = (world: World) => gitOutput(world.workspaceRoot, "rev-parse", "main");

  it.effect("a gate that times out once and then answers lands the item without the owner", () =>
    busyFixture((world, runner) =>
      Effect.gen(function* () {
        const scheduler = yield* VibeScheduler;
        const { itemId, reviewId } = yield* passedAndMerging(world);
        const before = mainHead(world);
        runner.state.silent = true;
        yield* runner.throughTimeout(scheduler.drain);
        const waiting = yield* getItem(itemId);
        assert.strictEqual(waiting.status, "merging");
        assert.isNull(waiting.attention);
        assert.strictEqual(mainHead(world), before);

        // A pass before the retry is due does not ask the busy computer again.
        const asks = runner.state.asks;
        yield* scheduler.drain;
        assert.strictEqual(runner.state.asks, asks);

        runner.state.silent = false;
        yield* TestClock.adjust(Duration.millis(VIBE_RUNNER_RETRY_MS));
        const done = yield* passUntil(itemId, "done");
        assert.strictEqual(mainHead(world), done.mergedCommit);
        assert.isUndefined((yield* shownItem(itemId)).computerWait);
        assert.strictEqual(done.reviewRound, 1);
        assert.strictEqual(done.reviewInvalidatedThroughRound ?? 0, 0);
        assert.strictEqual((yield* reviewOf(reviewId)).status, "passed");
        assert.isFalse(
          (yield* notesOf(itemId)).some((text) => /Needs you|Retest|busy/u.test(text)),
        );
      }),
    ),
  );

  it.effect("a required receipt that is really missing still blocks the release", () =>
    busyFixture((world, runner) =>
      Effect.gen(function* () {
        const scheduler = yield* VibeScheduler;
        const { itemId } = yield* passedAndMerging(world);
        const before = mainHead(world);
        // Silent first: the wait never turns into a pass.
        runner.state.silent = true;
        yield* runner.throughTimeout(scheduler.drain);
        runner.state.silent = false;
        runner.state.blockers = ["Required runner check unit has no passed receipt"];
        yield* TestClock.adjust(Duration.millis(VIBE_RUNNER_RETRY_MS));
        yield* scheduler.drain; // asks again in the background
        yield* scheduler.drain;
        const blocked = yield* getItem(itemId);
        assert.strictEqual(blocked.status, "needs-you");
        assert.strictEqual(blocked.attention?.kind, "merge-blocked");
        assert.include(blocked.attention?.message ?? "", "Retest before merge.");
        assert.include(blocked.attention?.message ?? "", "Required runner check unit");
        assert.strictEqual(mainHead(world), before);
      }),
    ),
  );

  it.effect("a merge that gets no answer waits for hours while other tickets land", () =>
    busyFixture((world, runner) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const scheduler = yield* VibeScheduler;
        const { itemId, reviewId } = yield* passedAndMerging(world);
        const next = yield* boards.createItem({
          projectId,
          title: "Add a footer",
          description: "[inspection] Inspect the footer.",
        });
        const { reviewedCommit } = yield* reviewOf(reviewId);
        runner.state.silent = ({ commit }) => commit === reviewedCommit;
        assert.strictEqual((yield* getItem(next.itemId)).status, "queued");
        yield* runner.throughTimeout(scheduler.drain);

        // It shows the wait and gives its slot to the next ticket in the same pass.
        const since = DateTime.formatIso(yield* DateTime.now);
        assert.deepStrictEqual((yield* shownItem(itemId)).computerWait, { since });
        assert.deepStrictEqual((yield* boards.itemDetail(itemId)).item.computerWait, { since });
        assert.strictEqual((yield* getItem(next.itemId)).status, "working");
        assert.isNull((yield* boards.activationGate(projectId)).blockerId);

        yield* scheduler.drain; // the next ticket's prompt
        const { worktreePath } = yield* getItem(next.itemId);
        NodeFS.writeFileSync(NodePath.join(worktreePath!, "footer.txt"), "footer\n");
        yield* gradeAndSettle(world, yield* handInAndOpenReview(world, next.itemId), passingGrades);
        const landed = yield* passUntil(next.itemId, "done");
        assert.strictEqual(mainHead(world), landed.mergedCommit);

        yield* waitForHours(itemId, 4);
        assert.strictEqual((yield* shownItem(itemId)).computerWait?.since, since);
        assert.strictEqual(mainHead(world), landed.mergedCommit);
        assert.strictEqual((yield* reviewOf(reviewId)).status, "passed");
        const notes = yield* notesOf(itemId);
        assert.lengthOf(
          notes.filter((text) => text.startsWith("This computer is busy")),
          1,
        );
        assert.isFalse(notes.some((text) => /Needs you|heavy programs|retry/iu.test(text)));

        runner.state.silent = false;
        // The attempt that runs now still has to run out of time.
        const done = yield* passUntil(itemId, "done", 60_000);
        assert.strictEqual(done.reviewRound, 1);
        assert.strictEqual(done.reviewInvalidatedThroughRound ?? 0, 0);
        assert.strictEqual(mainHead(world), done.mergedCommit);
      }),
    ),
  );

  it.effect("a passing review waits for hours with its grades, round and no device", () =>
    busyFixture((world, runner) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const store = yield* VibeStore;
        yield* boards.updateBoard({ projectId, hostResources: [{ name: "gpu", capacity: 1 }] });
        const { itemId, review } = yield* underReview(world);
        yield* boards.requestResourceLease({ threadId: review.reviewerThreadId, resource: "gpu" });
        runner.state.silent = true;
        // Evidence that fails whatever the runner says is still refused.
        const refused = yield* runner.throughTimeout(
          Effect.flip(
            boards.submitReview({
              threadId: review.reviewerThreadId,
              grades: passingGrades,
              summary: "Reviewed.",
              evidence: { ...(yield* passingEvidence(review.reviewerThreadId)), checks: [] },
            }),
          ),
        );
        assert.include("detail" in refused ? refused.detail : "", "Retest before approval.");
        assert.lengthOf(yield* store.listResourceLeases(), 1);

        yield* gradedAndWaiting(world, runner, review);
        assert.ok((yield* shownItem(itemId)).computerWait);
        assert.lengthOf(yield* store.listResourceLeases(), 0);
        yield* waitForHours(itemId, 2);
        const saved = yield* reviewOf(review.reviewId);
        assert.strictEqual(saved.status, "running");
        assert.deepStrictEqual(
          saved.grades.map((entry) => entry.grade),
          passingGrades.map((entry) => entry.grade),
        );
        assert.lengthOf(yield* store.listItemReviews(itemId), 1);

        runner.state.silent = false;
        const starts = turnStarts(world).length;
        // The attempt that runs now still has to run out of time.
        const done = yield* passUntil(itemId, "done", 60_000);
        assert.strictEqual(done.reviewRound, 1);
        assert.strictEqual((yield* reviewOf(review.reviewId)).status, "passed");
        assert.strictEqual(turnStarts(world).length, starts);
      }),
    ),
  );

  it.effect("a check that needs longer than one attempt finishes, and never holds up a pass", () =>
    busyFixture((world, runner) =>
      Effect.gen(function* () {
        const scheduler = yield* VibeScheduler;
        const { itemId } = yield* passedAndMerging(world);
        runner.state.workMs = 25 * 60_000;
        const asks = runner.state.asks;
        yield* runner.throughTimeout(scheduler.drain);
        // Every later pass ends without the clock moving, so no pass waits for the check.
        const done = yield* passUntil(itemId, "done", 60_000);
        assert.strictEqual(mainHead(world), done.mergedCommit);
        assert.isAtMost(runner.state.asks - asks, 9);
      }),
    ),
  );

  it.effect("checks only a few waiting tickets at once", () =>
    busyFixture((world, runner) =>
      Effect.gen(function* () {
        const scheduler = yield* VibeScheduler;
        const waiting = new Set<string>();
        const items: Array<VibeItemId> = [];
        runner.state.silent = ({ commit }) => waiting.has(commit ?? "");
        for (let ticket = 0; ticket < VIBE_RUNNER_ATTEMPTS_AT_ONCE + 1; ticket++) {
          // The runner waits by commit. Separate files keep same-second commits distinct and mergeable.
          const { itemId, reviewId } = yield* passedAndMerging(world, `ticket-${ticket}.txt`);
          const { reviewedCommit } = yield* reviewOf(reviewId);
          assert.ok(reviewedCommit);
          assert.isFalse(waiting.has(reviewedCommit));
          waiting.add(reviewedCommit);
          items.push(itemId);
          yield* runner.throughTimeout(scheduler.drain);
        }
        yield* TestClock.adjust(Duration.millis(VIBE_RUNNER_RETRY_MAX_MS));
        yield* scheduler.drain;
        yield* TestClock.adjust(Duration.seconds(1));
        assert.strictEqual(runner.state.running, VIBE_RUNNER_ATTEMPTS_AT_ONCE);
        assert.strictEqual(runner.state.mostAtOnce, VIBE_RUNNER_ATTEMPTS_AT_ONCE);
        waiting.clear();
        for (const itemId of items) yield* passUntil(itemId, "done", 60_000);
      }),
    ),
  );

  it.effect("Retry now checks a waiting ticket at once and changes nothing else", () =>
    busyFixture((world, runner) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const scheduler = yield* VibeScheduler;
        const { itemId } = yield* passedAndMerging(world);
        runner.state.silent = true;
        yield* runner.throughTimeout(scheduler.drain);
        const before = yield* getItem(itemId);
        const notes = yield* notesOf(itemId);
        const refused = yield* Effect.flip(boards.retryItem(itemId, "end"));
        assert.include("detail" in refused ? refused.detail : "", "nothing to queue");

        const asks = runner.state.asks;
        const retried = yield* boards.retryItem(itemId, "front");
        assert.strictEqual(retried.status, "merging");
        assert.ok(retried.computerWait);
        yield* scheduler.drain;
        yield* TestClock.adjust(Duration.seconds(1));
        assert.strictEqual(runner.state.asks, asks + 1);
        // The check runs already, so another tap adds none.
        yield* boards.retryItem(itemId, "front");
        yield* scheduler.drain;
        yield* TestClock.adjust(Duration.seconds(1));
        assert.strictEqual(runner.state.asks, asks + 1);
        assert.deepStrictEqual(yield* getItem(itemId), before);
        assert.deepStrictEqual(yield* notesOf(itemId), notes);
      }),
    ),
  );

  it.effect("the owner can accept a merge that waits for its check", () =>
    busyFixture((world, runner) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const scheduler = yield* VibeScheduler;
        const store = yield* VibeStore;
        const { itemId } = yield* passedAndMerging(world);
        // The merge is approved already, so this board does not ask for it again.
        yield* boards.updateBoard({ projectId, releaseApproval: "manual" });
        const refused = yield* Effect.flip(boards.acceptItem({ itemId }));
        assert.include("detail" in refused ? refused.detail : "", "already merging");
        const releases = yield* store.listShippingReleases(projectId);
        assert.lengthOf(releases, 1);
        runner.state.silent = true;
        yield* runner.throughTimeout(scheduler.drain);
        yield* TestClock.adjust(Duration.millis(VIBE_RUNNER_RETRY_MS));
        yield* scheduler.drain;
        yield* TestClock.adjust(Duration.seconds(1));
        assert.strictEqual(runner.state.running, 1);

        assert.strictEqual((yield* boards.acceptItem({ itemId })).status, "merging");
        assert.deepStrictEqual(
          (yield* store.listShippingReleases(projectId)).map((release) => release.releaseId),
          releases.map((release) => release.releaseId),
        );
        assert.isUndefined((yield* shownItem(itemId)).computerWait);
        const done = yield* passUntil(itemId, "done");
        assert.strictEqual(runner.state.running, 0);
        assert.strictEqual(mainHead(world), done.mergedCommit);
      }),
    ),
  );

  it.effect("accepting a review that waits for its check keeps that round's work", () =>
    busyFixture((world, runner) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const scheduler = yield* VibeScheduler;
        const { itemId, review } = yield* underReview(world);
        yield* gradeAndSettle(world, review, failingGrades);
        yield* scheduler.drain; // the Builder's next prompt
        const { worktreePath } = yield* getItem(itemId);
        NodeFS.writeFileSync(NodePath.join(worktreePath!, "app.txt"), "fixed\n");
        yield* gradedAndWaiting(world, runner, yield* handInAndOpenReview(world, itemId));
        assert.ok((yield* shownItem(itemId)).computerWait);
        yield* boards.acceptItem({ itemId });
        const done = yield* passUntil(itemId, "done");
        assert.strictEqual(mainHead(world), done.mergedCommit);
        assert.strictEqual(gitOutput(world.workspaceRoot, "show", "main:app.txt"), "fixed");
      }),
    ),
  );

  it.effect("a ticket that goes first never sends a waiting ticket back to the queue", () =>
    busyFixture((world, runner) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const { itemId, review } = yield* underReview(world);
        yield* gradedAndWaiting(world, runner, review);
        yield* boards.updateBoard({ projectId, maxConcurrentAgents: NonNegativeInt.make(1) });
        const running = yield* startItem(world, "Running");
        // Work in a plain folder is never paused for another ticket.
        yield* (yield* VibeStore).saveItem({
          ...(yield* getItem(running.itemId)),
          workspaceKind: "folder",
        });
        const blocker = yield* queueBlocker;
        const scheduler = yield* VibeScheduler;
        yield* scheduler.drain;
        yield* scheduler.drain;
        const waiting = yield* getItem(itemId);
        assert.strictEqual(waiting.status, "reviewing");
        assert.strictEqual(waiting.activeReviewId, review.reviewId);
        assert.strictEqual((yield* getItem(running.itemId)).status, "working");
        assert.strictEqual((yield* getItem(blocker.itemId)).status, "queued");
      }),
    ),
  );

  it.effect("a review short of memory never takes the place of a waiting ticket", () =>
    busyFixture((world, runner) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const scheduler = yield* VibeScheduler;
        yield* boards.updateBoard({ projectId, maxConcurrentAgents: NonNegativeInt.make(3) });
        const { itemId, review } = yield* underReview(world);
        const { reviewedCommit } = yield* reviewOf(review.reviewId);
        yield* gradedAndWaiting(world, runner, review);
        runner.state.silent = ({ commit }) => commit === reviewedCommit;
        // One of its chats still runs, so it counts as running work.
        resumeBuilderChat(world, (yield* getItem(itemId)).workerThreadId!);

        const next = yield* startItem(world, "Goes first");
        yield* letGoFirst(next.itemId);
        const GIB = 1024 ** 3;
        world.hostMemory = {
          freePercent: 60,
          lowPercent: 10,
          commit: { availableBytes: GIB, limitBytes: 80 * GIB },
        };
        yield* TestClock.adjust(Duration.millis(HOST_MEMORY_CACHE_MS));
        const { workerThreadId, promptMessageId } = yield* getItem(next.itemId);
        assert.ok(workerThreadId && promptMessageId);
        yield* submitInspected({ threadId: workerThreadId, summary: "Built and verified." });
        yield* settleTurn(world, {
          threadId: workerThreadId,
          messageId: promptMessageId,
          state: "completed",
        });
        yield* drainSettled;
        yield* scheduler.drain;
        // The review waits for memory instead.
        assert.ok(yield* spaceWaitOf(next.itemId));
        const waiting = yield* getItem(itemId);
        assert.strictEqual(waiting.status, "reviewing");
        assert.strictEqual(waiting.activeReviewId, review.reviewId);
      }),
    ),
  );

  it.effect("a waiting ticket keeps its slot while one of its chats still runs", () =>
    busyFixture((world, runner) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const { itemId, review } = yield* underReview(world);
        yield* gradedAndWaiting(world, runner, review);
        const holders = Effect.map(boards.slotHolders(), (items) => items.map((it) => it.itemId));
        const waitingCount = Effect.map(
          boards.overview,
          ({ boards: [board] }) => board!.counts.awaitingComputer,
        );
        assert.notInclude(yield* holders, itemId);
        const worker = (yield* getItem(itemId)).workerThreadId!;
        const idle = world.shells.get(worker)!;
        resumeBuilderChat(world, worker);
        assert.strictEqual((yield* shownItem(itemId)).computerWait?.agentRunning, true);
        assert.include(yield* holders, itemId);
        assert.isUndefined(yield* waitingCount);
        world.shells.set(worker, idle);
        assert.isUndefined((yield* shownItem(itemId)).computerWait?.agentRunning);
        assert.notInclude(yield* holders, itemId);
        assert.strictEqual(yield* waitingCount, 1);
      }),
    ),
  );

  it.effect("a merge an older version paused lands by itself after an update", () =>
    busyFixture((world) =>
      Effect.gen(function* () {
        const store = yield* VibeStore;
        const { itemId } = yield* passedAndMerging(world);
        const [release] = yield* store.listShippingReleases(projectId);
        yield* store.saveRelease({ ...release!, status: "changes-requested" });
        yield* needsYou(itemId, { attention: busyPause("merging") });

        const restarted = yield* makeScheduler;
        yield* restarted.drain;
        yield* restarted.drain;
        const done = yield* getItem(itemId);
        assert.strictEqual(done.status, "done");
        assert.strictEqual(done.reviewRound, 1);
        assert.strictEqual(mainHead(world), done.mergedCommit);
        assert.lengthOf(yield* store.listShippingReleases(projectId), 0);
      }),
    ),
  );

  it.effect("a review an older version paused goes on by itself, without its chat too", () =>
    busyFixture((world, runner) =>
      Effect.gen(function* () {
        const store = yield* VibeStore;
        const { itemId, review } = yield* underReview(world);
        yield* gradedAndWaiting(world, runner, review);
        yield* store.saveReview({ ...(yield* reviewOf(review.reviewId)), status: "paused" });
        yield* needsYou(itemId, { attention: busyPause("reviewing") });
        yield* archiveThread(world, review.reviewerThreadId);
        const starts = turnStarts(world).length;

        // Still busy: it goes back to its lane and waits there.
        (yield* (yield* VibeBoards).computerWaits).clear();
        const restarted = yield* makeScheduler;
        yield* runner.throughTimeout(restarted.drain);
        const waiting = yield* getItem(itemId);
        assert.strictEqual(waiting.status, "reviewing");
        assert.isNull(waiting.attention);
        assert.ok((yield* shownItem(itemId)).computerWait);

        runner.state.silent = false;
        yield* TestClock.adjust(Duration.millis(VIBE_RUNNER_RETRY_MS));
        const done = yield* passUntil(itemId, "done");
        assert.strictEqual(done.reviewRound, 1);
        assert.strictEqual((yield* reviewOf(review.reviewId)).status, "passed");
        assert.strictEqual(turnStarts(world).length, starts);
      }),
    ),
  );

  it.effect(
    "a paused merge goes back to its lane under another ticket's hold, and waits it out",
    () =>
      busyFixture((world) =>
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const { itemId } = yield* passedAndMerging(world);
          const before = mainHead(world);
          yield* needsYou(itemId, { attention: busyPause("merging") });
          const blocker = yield* queueBlocker;
          const restarted = yield* makeScheduler;
          yield* restarted.drain;
          assert.strictEqual((yield* boards.activationGate(projectId)).blockerId, blocker.itemId);
          const held = yield* getItem(itemId);
          assert.strictEqual(held.status, "merging");
          assert.isNull(held.attention);
          assert.strictEqual(mainHead(world), before);
          assert.isUndefined((yield* shownItem(itemId)).computerWait);
        }),
      ),
  );

  it.effect("a review that found a defect goes back to the Builder without the runner", () =>
    busyFixture((world, runner) =>
      Effect.gen(function* () {
        const { itemId, review } = yield* underReview(world);
        runner.state.silent = true;
        const asks = runner.state.asks;
        yield* gradeAndSettle(world, review, failingGrades);
        assert.strictEqual((yield* getItem(itemId)).status, "working");
        assert.strictEqual(runner.state.asks, asks);
      }),
    ),
  );

  it.effect("automatic release is refused, not promoted, while the gate is silent", () =>
    busyFixture((world, runner) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        yield* boards.updateBoard({ projectId, releaseApproval: "manual" });
        const { itemId, review } = yield* underReview(world);
        yield* gradeAndSettle(world, review, passingGrades);
        assert.strictEqual((yield* getItem(itemId)).status, "ready-to-release");
        runner.state.silent = true;
        const refused = yield* runner.throughTimeout(
          Effect.flip(boards.updateBoard({ projectId, releaseApproval: "auto" })),
        );
        assert.include("detail" in refused ? refused.detail : "", VIBE_COMPUTER_BUSY_PREFIX);
        assert.strictEqual((yield* getItem(itemId)).status, "ready-to-release");
        assert.strictEqual((yield* reviewOf(review.reviewId)).status, "passed");
      }),
    ),
  );
});

describe("Solla's typecheck at hand-in", () => {
  const packages = ["packages/shared"];
  const newErrors: HandInTypecheck = {
    status: "new-errors",
    packages,
    existing: 0,
    receiptId: "a".repeat(32),
    errors: [
      {
        file: "packages/shared/src/lib.ts",
        line: 12,
        column: 3,
        severity: "error",
        code: "TS2322",
        message: "Type 'string' is not assignable to type 'number'.",
      },
    ],
  };
  const clear: HandInTypecheck = {
    status: "clear",
    packages,
    existing: 0,
    receiptId: "b".repeat(32),
  };
  const errorLine =
    "packages/shared/src/lib.ts(12,3): TS2322 Type 'string' is not assignable to type 'number'.";
  const noteTexts = (itemId: VibeItemId) =>
    Effect.gen(function* () {
      const store = yield* VibeStore;
      return (yield* store.listItemNotes(itemId, 100)).map((entry) => entry.text).join("\n");
    });
  const settle = (world: World, itemId: VibeItemId, reply?: string) =>
    Effect.gen(function* () {
      const item = yield* getItem(itemId);
      assert.ok(item.workerThreadId && item.promptMessageId);
      yield* settleTurn(world, {
        threadId: item.workerThreadId,
        messageId: item.promptMessageId,
        state: "completed",
        ...(reply === undefined ? {} : { reply }),
      });
      yield* drainSettled;
    });

  it.effect("sends new errors back in the same turn, then hands the fixed commit in", () => {
    const typecheck = fakeTypecheck(newErrors);
    return withReviewerEditRepo(
      (world) =>
        Effect.gen(function* () {
          const boards = yield* setUp;
          const scheduler = yield* VibeScheduler;
          const { itemId, workerThreadId: threadId, worktreePath } = yield* startItem(world);
          assert.ok(threadId && worktreePath);
          // Every board shares the lock, so a check that held it would hang here.
          typecheck.during = boards.withLock(Effect.void);
          NodeFS.writeFileSync(NodePath.join(worktreePath, "app.txt"), "uncommitted\n");

          const proof = yield* inspectBuilder(threadId);
          const refused = yield* Effect.flip(
            boards.submitWork({ threadId, summary: "Done.", waitSeconds: 7, ...proof }),
          );
          assert.include(refused.message, "Not handed in");
          assert.include(refused.message, errorLine);
          const kept = yield* getItem(itemId);
          assert.strictEqual(kept.status, "working");
          assert.strictEqual(kept.submittedAt, null);
          assert.include(yield* noteTexts(itemId), errorLine);
          // The check covered the files as they were, committed first.
          assert.strictEqual(gitOutput(worktreePath, "show", "HEAD:app.txt"), "uncommitted");
          assert.deepStrictEqual(typecheck.asked, [
            { commit: gitOutput(worktreePath, "rev-parse", "HEAD"), waitSeconds: 7 },
          ]);

          typecheck.answer = { status: "running", packages };
          const early = yield* Effect.flip(
            boards.submitWork({ threadId, summary: "Done.", ...proof }),
          );
          assert.include(early.message, "still typechecking packages/shared");
          assert.strictEqual((yield* getItem(itemId)).submittedAt, null);

          typecheck.answer = clear;
          const note = "Solla typechecked packages/shared: no errors.";
          assert.strictEqual(
            yield* boards.submitWork({ threadId, summary: "Done.", ...proof }),
            note,
          );
          assert.ok((yield* getItem(itemId)).submittedAt);
          yield* settle(world, itemId);
          yield* scheduler.drain;
          yield* scheduler.drain;
          assert.strictEqual((yield* getItem(itemId)).status, "reviewing");
          assert.include(yield* noteTexts(itemId), note);
          const prompt = lastTurnStart(world).message.text;
          assert.include(prompt, `receiptId ${clear.receiptId}`);
          // Nothing else the Reviewer is told changes with it.
          assert.include(prompt, "Independently verify every criterion");
        }),
      { typecheck },
    );
  });

  it.effect("hands in and says so when the check could not run", () => {
    const typecheck = fakeTypecheck({ status: "not-run", packages, reason: "timed out" });
    return withReviewerEditRepo(
      (world) =>
        Effect.gen(function* () {
          yield* setUp;
          const { itemId } = yield* startItem(world);
          yield* handInAndOpenReview(world, itemId);
          const said = "Solla could not typecheck packages/shared";
          assert.include(yield* noteTexts(itemId), `${said}: timed out. The hand-in goes ahead`);
          assert.include(lastTurnStart(world).message.text, `${said} at hand-in: timed out.`);
        }),
      { typecheck },
    );
  });

  it.effect(
    "checks work signed off without the tool, and lets the review decide after two returns",
    () => {
      const typecheck = fakeTypecheck({ status: "running", packages });
      return withReviewerEditRepo(
        (world) =>
          Effect.gen(function* () {
            yield* setUp;
            const scheduler = yield* VibeScheduler;
            const { itemId, workerThreadId: threadId } = yield* startItem(world);
            assert.ok(threadId);
            yield* inspectBuilder(threadId);
            yield* settle(world, itemId, "Done.\nAGENT_STOP");
            // Minutes may pass before it answers. The item waits, and nothing calls it stuck.
            yield* TestClock.adjust("9 minutes");
            yield* scheduler.drain;
            const waiting = yield* getItem(itemId);
            assert.strictEqual(waiting.status, "working");
            assert.ok(waiting.submittedAt);
            assert.strictEqual(waiting.activeReviewId, null);
            assert.ok(typecheck.asked.every((entry) => entry.waitSeconds === 0));

            typecheck.answer = newErrors;
            yield* scheduler.drain;
            for (const returns of [1, 2]) {
              yield* scheduler.drain;
              const item = yield* getItem(itemId);
              assert.strictEqual(item.status, "working");
              assert.strictEqual(item.submittedAt, null);
              assert.strictEqual(item.inspection?.retries, returns);
              const prompt = lastTurnStart(world);
              assert.strictEqual(prompt.threadId, threadId);
              assert.include(prompt.message.text, errorLine);
              yield* settle(world, itemId, "Not from this change.\nAGENT_STOP");
            }
            assert.strictEqual((yield* getItem(itemId)).status, "reviewing");
            assert.include(
              yield* noteTexts(itemId),
              "still finds 1 new error. The review goes ahead",
            );
          }),
        { typecheck },
      );
    },
  );

  it.effect("leaves Fast mode and folder items as they were", () => {
    const typecheck = fakeTypecheck(newErrors);
    const folder = newWorld();
    return Effect.gen(function* () {
      yield* withReviewerEditRepo(
        (world) =>
          Effect.gen(function* () {
            const boards = yield* setUp;
            const { itemId, workerThreadId: threadId } = yield* startItem(world);
            assert.ok(threadId);
            yield* boards.updateItem({ itemId, fastMode: true });
            assert.strictEqual(yield* boards.submitWork({ threadId, summary: "Done." }), null);
            yield* settle(world, itemId);
            assert.strictEqual((yield* getItem(itemId)).status, "reviewing");
          }),
        { typecheck },
      );
      yield* Effect.gen(function* () {
        yield* setUp;
        const item = yield* startItem(folder);
        assert.strictEqual(item.workspaceKind, "folder");
        yield* handInAndOpenReview(folder, item.itemId);
      }).pipe(Effect.provide(makeLayer(folder, { typecheck })));
      assert.deepStrictEqual(typecheck.asked, []);
    });
  });
});
