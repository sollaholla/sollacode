// @effect-diagnostics nodeBuiltinImport:off - The worktree test builds a throwaway git repository in a temp directory.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { SharedContextState } from "../provider/sharedContextState.ts";
import {
  clearSharedHost,
  registerSharedHostChat,
  registerSharedHostContext,
} from "../provider/sharedConversationRegistry.ts";
import {
  NonNegativeInt,
  ProjectId,
  VibeReleaseId,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  VIBE_ADVISOR_THREAD_ID_PREFIX,
  VIBE_RELEASE_THREAD_ID_PREFIX,
  VIBE_REVIEW_THREAD_ID_PREFIX,
  VIBE_WORKER_THREAD_ID_PREFIX,
  VibeItemId,
  type VibeDisciplineGrade,
} from "@t3tools/contracts";
import { POLL_CHANGED_ATTRIBUTE } from "../observability/routinePollSpans.ts";
import { PERSON_ONLY_QUESTION_REQUEST_ID_PREFIX } from "@t3tools/shared/userQuestionPrompt";
import { VIBE_WORKTREE_QUESTION_NOTE } from "@t3tools/shared/userMessagePresentation";
import { VIBE_COMPUTER_BUSY_PREFIX } from "@t3tools/shared/vibe";
import { reviewRevision } from "./reviewEvidence.ts";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { ServerConfig } from "../config.ts";
import {
  VibeStore,
  type VibeItemRecord,
  type VibeReviewRecord,
} from "../persistence/Services/VibeStore.ts";
import { recordOwnerAnswer } from "./ownerDecisions.ts";
import { VIBE_PARKED_QUESTION_QUIET_MS } from "./reviewerOpenQuestion.ts";
import { makeInitialReleaseRecord, VIBE_PROMPT_START_STALL_MS, VibeBoards } from "./VibeBoards.ts";
import {
  VIBE_SETTLE_STABLE_MS,
  VIBE_MERGE_WAIT_NOTE_MS,
  VIBE_NO_SUBMIT_GRACE_MS,
  VIBE_TURN_ERROR_GRACE_MS,
  VibeScheduler,
} from "./VibeScheduler.ts";
import {
  type World,
  decodeInspectionRevision,
  deployRecoveryFixture,
  drainSettled,
  encodeUnknownJson,
  exhaustBuilder,
  failingGrades,
  getItem,
  gradeAndSettle,
  handInAndOpenReview,
  inspectBuilder,
  inspectionRepairReview,
  lastTurnStart,
  launchTestDeploy,
  makeBusyRunner,
  makeLayer,
  makeRepository,
  newWorld,
  passingEvidence,
  passingGrades,
  projectId,
  recordTraces,
  runGit,
  setUp,
  settleTurn,
  startItem,
  submitInspected,
  turnStarts,
  useUpNudges,
  withReviewerEditRepo,
} from "./VibeScheduler.test-fixture.ts";

describe("Vibe review acceptance cutoff across merge conflicts and deploy errors", () => {
  it.effect(
    "rejects accepting reviews from before or at a direct merge conflict while allowing post-conflict reviews",
    () => {
      const world = newWorld();
      const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-accept-conflict-"));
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
      NodeFS.writeFileSync(NodePath.join(repo, "shared.txt"), "base\n");
      git(repo, "add", "--all");
      git(repo, "commit", "--message", "initial");
      world.workspaceRoot = repo;

      return Effect.gen(function* () {
        const boards = yield* setUp;
        yield* boards.updateBoard({
          projectId,
          releaseApproval: "auto",
          autoReleaseReview: false,
          reuseChats: false,
        });
        const scheduler = yield* VibeScheduler;
        const item = yield* startItem(world, "Item hitting merge conflict");
        assert.ok(item.worktreePath);

        // Round 1 fails (C).
        NodeFS.writeFileSync(NodePath.join(item.worktreePath, "shared.txt"), "round-1\n");
        const review1 = yield* handInAndOpenReview(world, item.itemId);
        yield* gradeAndSettle(world, review1, [
          { discipline: "Engineering", grade: "C", findings: "Needs work." },
        ]);

        // Round 2 passes (A), then main diverges with a conflicting edit before landing.
        NodeFS.writeFileSync(NodePath.join(item.worktreePath, "shared.txt"), "round-2\n");
        const review2 = yield* handInAndOpenReview(world, item.itemId);
        NodeFS.writeFileSync(NodePath.join(repo, "shared.txt"), "main-edit\n");
        git(repo, "add", "--all");
        git(repo, "commit", "--message", "conflicting main edit");

        yield* gradeAndSettle(world, review2, [
          { discipline: "Engineering", grade: "A", findings: "Passed." },
        ]);
        // Drain triggers direct merge -> conflict -> routes back to Builder with cutoff = 2.
        yield* scheduler.drain;

        const afterConflict = yield* getItem(item.itemId);
        assert.strictEqual(afterConflict.status, "working");
        assert.strictEqual(afterConflict.reviewInvalidatedThroughRound, 2);

        // Both pre-conflict Round 1 and at-conflict Round 2 are rejected without interrupting the worker.
        const interruptsBefore = world.commands.filter(
          (command) => command.type === "thread.turn.interrupt",
        ).length;
        for (const stale of [review1, review2]) {
          const failure = yield* Effect.flip(
            boards.acceptItem({ itemId: item.itemId, reviewId: stale.reviewId }),
          );
          assert.strictEqual(failure._tag, "VibeInvalidRequestError");
          assert.include(failure.detail, `Review round ${stale.round}`);
        }
        const interruptsAfter = world.commands.filter(
          (command) => command.type === "thread.turn.interrupt",
        ).length;
        assert.strictEqual(interruptsAfter, interruptsBefore);

        // Builder merges main, resolves the conflict cleanly, and submits Round 3 (fails C+).
        const mergeAttempt = runGit(item.worktreePath, ["merge", "main"]);
        assert.notStrictEqual(mergeAttempt.exitCode, 0);
        NodeFS.writeFileSync(
          NodePath.join(item.worktreePath, "shared.txt"),
          "main-edit + round-3-resolved\n",
        );
        git(item.worktreePath, "add", "shared.txt");
        git(item.worktreePath, "commit", "--no-edit");
        const review3 = yield* handInAndOpenReview(world, item.itemId);
        yield* gradeAndSettle(world, review3, [
          { discipline: "Engineering", grade: "C+", findings: "Minor polish left." },
        ]);

        // Round 2 is still rejected even after Round 3 completes.
        const stillRejected = yield* Effect.flip(
          boards.acceptItem({ itemId: item.itemId, reviewId: review2.reviewId }),
        );
        assert.strictEqual(stillRejected._tag, "VibeInvalidRequestError");

        // Post-conflict Round 3 can be accepted normally and lands the conflict-resolved snapshot.
        const accepted = yield* boards.acceptItem({
          itemId: item.itemId,
          reviewId: review3.reviewId,
        });
        assert.strictEqual(accepted.status, "merging");

        yield* scheduler.drain;
        const done = yield* getItem(item.itemId);
        assert.strictEqual(done.status, "done");
        assert.strictEqual(
          NodeFS.readFileSync(NodePath.join(repo, "shared.txt"), "utf8"),
          "main-edit + round-3-resolved\n",
        );
      }).pipe(
        Effect.provide(makeLayer(world, { realGit: true })),
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true })),
        ),
      );
    },
  );

  it.effect(
    "invalidates pre-conflict reviews on Release Agent conflict kickback and never rolls back when reviewId is omitted",
    () => {
      const world = newWorld();
      const scratch = NodeFS.mkdtempSync(
        NodePath.join(NodeOS.tmpdir(), "vibe-accept-release-conflict-"),
      );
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
      NodeFS.writeFileSync(NodePath.join(repo, "shared.txt"), "base\n");
      git(repo, "add", "--all");
      git(repo, "commit", "--message", "initial");
      world.workspaceRoot = repo;

      return Effect.gen(function* () {
        const boards = yield* setUp;
        yield* boards.updateBoard({
          projectId,
          releaseApproval: "auto",
          autoReleaseReview: true,
          reuseChats: false,
        });
        const scheduler = yield* VibeScheduler;
        const item = yield* startItem(world, "Release audit conflict item");
        assert.ok(item.worktreePath);

        // Round 1 passes, while main advances with a conflict so Release Agent sees conflictFiles.
        NodeFS.writeFileSync(NodePath.join(item.worktreePath, "shared.txt"), "item-v1\n");
        const review1 = yield* handInAndOpenReview(world, item.itemId);
        NodeFS.writeFileSync(NodePath.join(repo, "shared.txt"), "main-v2\n");
        git(repo, "add", "--all");
        git(repo, "commit", "--message", "main conflict");

        yield* gradeAndSettle(world, review1, [
          { discipline: "Engineering", grade: "A", findings: "Clean." },
        ]);
        yield* scheduler.drain;

        const auditing = yield* getItem(item.itemId);
        assert.strictEqual(auditing.status, "merging");
        assert.ok(auditing.releaseThreadId);
        assert.strictEqual(auditing.reviewInvalidatedThroughRound, 1);

        // Accepting while merging (default or explicit reviewId) is rejected before interrupting.
        const interruptsBeforeMerging = world.commands.filter(
          (command) => command.type === "thread.turn.interrupt",
        ).length;
        for (const payload of [
          { itemId: item.itemId },
          { itemId: item.itemId, reviewId: review1.reviewId },
        ]) {
          const mergingErr = yield* Effect.flip(boards.acceptItem(payload));
          assert.strictEqual(mergingErr._tag, "VibeInvalidRequestError");
          assert.include(mergingErr.detail, "already merging");
        }
        assert.strictEqual(
          world.commands.filter((command) => command.type === "thread.turn.interrupt").length,
          interruptsBeforeMerging,
        );

        // Release Agent kicks it back with request_changes -> sets mergePriority=true and cutoff=1.
        yield* boards.submitReleaseDecision({
          threadId: auditing.releaseThreadId,
          verdict: "request_changes",
          summary: "Merge conflict in shared.txt must be resolved.",
          issues: "Merge main and keep both changes.",
          blocker: true,
        });

        const kickedBack = yield* getItem(item.itemId);
        assert.strictEqual(kickedBack.status, "working");
        assert.strictEqual(kickedBack.mergePriority, true);
        assert.strictEqual(kickedBack.reviewInvalidatedThroughRound, 1);

        // Both explicit Round 1 and default accept are rejected while mergePriority=true without
        // interrupting any thread or touching the worktree.
        const interruptsBeforePriority = world.commands.filter(
          (command) => command.type === "thread.turn.interrupt",
        ).length;
        const headBeforePriority = git(item.worktreePath, "rev-parse", "HEAD");
        for (const payload of [
          { itemId: item.itemId, reviewId: review1.reviewId },
          { itemId: item.itemId },
        ]) {
          const rejected = yield* Effect.flip(boards.acceptItem(payload));
          assert.strictEqual(rejected._tag, "VibeInvalidRequestError");
          assert.include(rejected.detail, "merge-priority blocker");
        }
        assert.strictEqual(
          world.commands.filter((command) => command.type === "thread.turn.interrupt").length,
          interruptsBeforePriority,
        );
        assert.strictEqual(git(item.worktreePath, "rev-parse", "HEAD"), headBeforePriority);

        // Even after cancelling the hold (clearing mergePriority) and restarting the item,
        // reviewInvalidatedThroughRound still blocks pre-conflict Round 1, while accepting without
        // reviewId commits the conflict-resolved worktree instead of rolling back to Round 1.
        yield* boards.moveItem({ itemId: item.itemId, beforeItemId: null });
        yield* boards.decideHold(
          {
            itemId: item.itemId,
            decision: "cancel",
            expectedFailedAt: kickedBack.mergeResolution!.since,
          },
          "Owner (Studio Mac, session 12345678)",
        );
        yield* boards.updateBoard({ projectId, status: "running" });
        yield* boards.startItem(item.itemId);
        const restarted = yield* getItem(item.itemId);
        assert.strictEqual(restarted.status, "working");
        assert.strictEqual(restarted.mergePriority, false);
        assert.strictEqual(restarted.reviewInvalidatedThroughRound, 1);

        const staleAfterClear = yield* Effect.flip(
          boards.acceptItem({ itemId: item.itemId, reviewId: review1.reviewId }),
        );
        assert.strictEqual(staleAfterClear._tag, "VibeInvalidRequestError");
        assert.include(staleAfterClear.detail, "Review round 1");

        const mergeAttempt = runGit(item.worktreePath, ["merge", "main"]);
        assert.notStrictEqual(mergeAttempt.exitCode, 0);
        NodeFS.writeFileSync(
          NodePath.join(item.worktreePath, "shared.txt"),
          "main-v2 + manual-fix\n",
        );
        git(item.worktreePath, "add", "shared.txt");
        git(item.worktreePath, "commit", "--no-edit");

        const acceptedCurrent = yield* boards.acceptItem({ itemId: item.itemId });
        assert.strictEqual(acceptedCurrent.status, "merging");
        assert.strictEqual(
          NodeFS.readFileSync(NodePath.join(item.worktreePath, "shared.txt"), "utf8"),
          "main-v2 + manual-fix\n",
        );
      }).pipe(
        Effect.provide(makeLayer(world, { realGit: true })),
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true })),
        ),
      );
    },
  );

  it.effect(
    "rejects accepting reviews from before or at a deploy error when recovery reopens and allows post-error reviews",
    () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const scheduler = yield* VibeScheduler;

          // Initial deploy failure creates the recovery item.
          const firstDeploy = yield* launchTestDeploy("v2.0.0");
          yield* boards.submitDeployResult({
            threadId: firstDeploy.threadId,
            status: "failed",
            summary: "Build broke",
            error: "Build failed",
            failureCategory: "build",
          });
          yield* scheduler.drain;
          yield* scheduler.drain;

          const snapshot1 = yield* boards.snapshot(projectId);
          const recovery = snapshot1.items.find((entry) => entry.deployRecovery !== undefined);
          assert.ok(recovery);
          assert.ok(recovery.worktreePath);

          // Recovery pass 1: Round 1 fails (C), Round 2 passes (A) and merges to Done.
          NodeFS.writeFileSync(NodePath.join(recovery.worktreePath, "fix.txt"), "attempt-1\n");
          const review1 = yield* inspectionRepairReview(world, recovery.itemId);
          yield* gradeAndSettle(world, review1, [
            { discipline: "Engineering", grade: "C", findings: "Incomplete fix." },
          ]);

          NodeFS.writeFileSync(NodePath.join(recovery.worktreePath, "fix.txt"), "attempt-2\n");
          const review2 = yield* handInAndOpenReview(world, recovery.itemId);
          yield* gradeAndSettle(world, review2, [
            { discipline: "Engineering", grade: "A", findings: "Looks fixed." },
          ]);
          yield* scheduler.drain;
          const finishedPass1 = yield* getItem(recovery.itemId);
          assert.strictEqual(finishedPass1.status, "done");

          // The recovery release itself fails to deploy -> reopens the recovery item with cutoff = 2.
          const secondDeploy = yield* launchTestDeploy("v2.0.1", [recovery.itemId]);
          yield* boards.submitDeployResult({
            threadId: secondDeploy.threadId,
            status: "failed",
            summary: "Deploy failed again",
            error: "Smoke tests failed",
            failureCategory: "tests",
          });

          const reopened = yield* getItem(recovery.itemId);
          assert.strictEqual(reopened.status, "needs-you");
          assert.strictEqual(reopened.reviewInvalidatedThroughRound, 2);

          // User retries recovery at the end of the queue (clearing mergePriority) so it gets a
          // fresh worktree and enters working, while still enforcing the deploy-error review cutoff.
          yield* boards.retryItem(recovery.itemId, "end");
          yield* scheduler.drain;
          yield* scheduler.drain;
          const activeRecovery = yield* getItem(recovery.itemId);
          assert.strictEqual(activeRecovery.status, "working");
          assert.strictEqual(activeRecovery.mergePriority, false);
          assert.ok(activeRecovery.worktreePath);

          // Both reviews from before/at the deploy error are rejected.
          for (const stale of [review1, review2]) {
            const failure = yield* Effect.flip(
              boards.acceptItem({ itemId: recovery.itemId, reviewId: stale.reviewId }),
            );
            assert.strictEqual(failure._tag, "VibeInvalidRequestError");
            assert.include(failure.detail, `Review round ${stale.round}`);
          }

          // Once a new review completes after the deploy error fix, it can be accepted normally.
          NodeFS.writeFileSync(
            NodePath.join(activeRecovery.worktreePath, "fix.txt"),
            "attempt-3-verified\n",
          );
          const review3 = yield* handInAndOpenReview(world, recovery.itemId);
          yield* gradeAndSettle(world, review3, [
            { discipline: "Engineering", grade: "B+", findings: "Solid fix." },
          ]);
          const accepted = yield* boards.acceptItem({
            itemId: recovery.itemId,
            reviewId: review3.reviewId,
          });
          assert.strictEqual(accepted.status, "merging");
        }),
      ),
  );

  it.effect(
    "cleanupStorage supports dryRun inspection and explicit forceRemoveItemIds while protecting active/merging worktrees and acceptItem rejects ineligible states",
    () => {
      const world = newWorld();
      const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-cleanup-inspect-"));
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
      NodeFS.writeFileSync(NodePath.join(repo, "base.txt"), "base\n");
      git(repo, "add", "--all");
      git(repo, "commit", "--message", "initial");
      world.workspaceRoot = repo;

      return Effect.gen(function* () {
        const boards = yield* setUp;
        const store = yield* VibeStore;
        const scheduler = yield* VibeScheduler;

        yield* boards.updateBoard({
          projectId,
          autoReleaseReview: false,
          reuseChats: false,
        });

        // 1. Queued item cannot be accepted before starting.
        const queuedItem = yield* boards.createItem({
          projectId,
          title: "Not started yet",
          description: "Still queued.",
        });
        const queuedErr = yield* Effect.flip(boards.acceptItem({ itemId: queuedItem.itemId }));
        assert.strictEqual(queuedErr._tag, "VibeInvalidRequestError");
        assert.include(queuedErr.detail, "Queued items have not started yet");
        yield* boards.deleteItem(queuedItem.itemId);

        // 2. Finish one item and attach a kept dirty worktree on disk.
        const doneItem = yield* startItem(world, "Shipped with dirty leftover");
        assert.ok(doneItem.worktreePath);
        NodeFS.writeFileSync(NodePath.join(doneItem.worktreePath, "shipped.txt"), "ok\n");
        const review = yield* handInAndOpenReview(world, doneItem.itemId);
        yield* gradeAndSettle(world, review, [
          { discipline: "Engineering", grade: "A", findings: "Clean." },
        ]);
        yield* scheduler.drain;

        const keptPath = NodePath.join(
          scratch,
          "worktrees",
          NodePath.basename(repo),
          "vibe-kept-dirty",
        );
        NodeFS.mkdirSync(NodePath.dirname(keptPath), { recursive: true });
        git(repo, "worktree", "add", "-b", "vibe/kept-dirty", keptPath, "main");
        NodeFS.writeFileSync(NodePath.join(keptPath, ".env"), "LOCAL_SECRET=1\n");
        const storedDone = Option.getOrThrow(yield* store.getItem(doneItem.itemId));
        assert.strictEqual(storedDone.status, "done");
        yield* store.saveItem({
          ...storedDone,
          worktreePath: keptPath,
          branch: "vibe/kept-dirty",
        });

        // Also create an active working item whose worktree must never be touched.
        const activeItem = yield* startItem(world, "Active in-flight item");
        assert.ok(activeItem.worktreePath);

        // dryRun inspects without removing anything and reports dirtyFiles.
        const inspected = yield* boards.cleanupStorage({ projectId, dryRun: true });
        assert.strictEqual(inspected.removedWorktrees, 0);
        assert.strictEqual(inspected.cleanRemovableCount, 0);
        assert.strictEqual(inspected.keptWorktrees, 1);
        assert.lengthOf(inspected.keptDetails ?? [], 1);
        assert.strictEqual(inspected.keptDetails?.[0]?.itemId, doneItem.itemId);
        assert.strictEqual(inspected.keptDetails?.[0]?.reason, "uncommitted-changes");
        assert.include(inspected.keptDetails?.[0]?.dirtyFiles ?? [], ".env");
        assert.isTrue(NodeFS.existsSync(keptPath));

        // A commit made while the dialog is open must survive both individual
        // and bulk discard, even if Git now reports a clean checkout.
        const originalToken = inspected.keptDetails![0]!.discardToken!;
        assert.ok(originalToken);
        git(keptPath, "add", ".env");
        git(keptPath, "commit", "-m", "Save local work");
        const newTip = git(keptPath, "rev-parse", "HEAD");
        const stale = yield* boards.cleanupStorage({
          projectId,
          forceRemoveItemIds: [doneItem.itemId],
          discardTokens: [originalToken],
        });
        assert.strictEqual(stale.removedWorktrees, 0);
        assert.strictEqual(stale.keptDetails?.[0]?.reason, "unmerged-commits");
        assert.notStrictEqual(stale.keptDetails?.[0]?.discardToken, originalToken);
        const legacy = yield* boards.cleanupStorage({
          projectId,
          forceRemoveItemIds: [doneItem.itemId],
        });
        assert.strictEqual(legacy.removedWorktrees, 0);
        const other = yield* boards.createItem({
          projectId,
          title: "Other shipped work",
          description: "Done",
        });
        const otherPath = NodePath.join(NodePath.dirname(keptPath), "vibe-other");
        git(repo, "worktree", "add", "-b", "vibe/other", otherPath, "main");
        NodeFS.writeFileSync(NodePath.join(otherPath, ".env"), "LOCAL_SECRET=2\n");
        yield* store.saveItem({
          ...Option.getOrThrow(yield* store.getItem(other.itemId)),
          status: "done",
          workspaceKind: "worktree",
          baseBranch: "main",
          repositoryRoot: repo,
          completedAt: storedDone.completedAt,
          mergedCommit: storedDone.mergedCommit,
          worktreePath: otherPath,
          branch: "vibe/other",
        });
        const batch = yield* boards.cleanupStorage({ projectId, dryRun: true });
        const otherToken = batch.keptDetails!.find(
          (row) => row.itemId === other.itemId,
        )!.discardToken!;
        const partial = yield* boards.cleanupStorage({
          projectId,
          forceRemoveItemIds: [doneItem.itemId, other.itemId, activeItem.itemId],
          discardTokens: [originalToken, otherToken],
        });
        assert.strictEqual(partial.removedWorktrees, 1);
        assert.isFalse(NodeFS.existsSync(otherPath));
        assert.strictEqual(git(keptPath, "rev-parse", "HEAD"), newTip);
        const forced = yield* boards.cleanupStorage({
          projectId,
          forceRemoveItemIds: [doneItem.itemId, activeItem.itemId],
          discardTokens: [partial.keptDetails![0]!.discardToken!],
        });
        assert.strictEqual(forced.removedWorktrees, 1);
        assert.strictEqual(forced.keptWorktrees, 0);
        assert.isFalse(NodeFS.existsSync(keptPath));
        assert.isTrue(NodeFS.existsSync(activeItem.worktreePath));
        assert.strictEqual(
          Option.getOrThrow(yield* store.getItem(doneItem.itemId)).worktreePath,
          null,
        );

        // 3. merge-blocked and ready-to-release items cannot be accepted via acceptItem.
        const activeStored = Option.getOrThrow(yield* store.getItem(activeItem.itemId));
        yield* store.saveItem({
          ...activeStored,
          status: "needs-you",
          attention: {
            kind: "merge-blocked",
            message: "Conflict on target checkout.",
            at: "2026-12-10T10:30:00.000Z",
          },
        });
        const mergeBlockedErr = yield* Effect.flip(
          boards.acceptItem({ itemId: activeItem.itemId }),
        );
        assert.strictEqual(mergeBlockedErr._tag, "VibeInvalidRequestError");
        assert.include(mergeBlockedErr.detail, "Retry merge");

        yield* store.saveItem({
          ...activeStored,
          status: "ready-to-release",
          attention: null,
        });
        const stagedErr = yield* Effect.flip(boards.acceptItem({ itemId: activeItem.itemId }));
        assert.strictEqual(stagedErr._tag, "VibeInvalidRequestError");
        assert.include(stagedErr.detail, "Merge");
      }).pipe(
        Effect.provide(makeLayer(world, { realGit: true })),
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true })),
        ),
      );
    },
  );

  it.effect(
    "acceptItem rejects merging and mergePriority items across statuses without interrupting threads or modifying the worktree, and non-blocker Release Agent request_changes invalidates prior reviews",
    () => {
      const world = newWorld();
      const scratch = NodeFS.mkdtempSync(
        NodePath.join(NodeOS.tmpdir(), "vibe-accept-merge-priority-"),
      );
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
        const store = yield* VibeStore;
        const scheduler = yield* VibeScheduler;
        yield* boards.updateBoard({
          projectId,
          releaseApproval: "manual",
          autoReleaseReview: true,
          reuseChats: false,
        });

        const item = yield* startItem(world, "Merge priority rejection item");
        assert.ok(item.worktreePath);
        NodeFS.writeFileSync(NodePath.join(item.worktreePath, "app.txt"), "round-1\n");
        const review1 = yield* handInAndOpenReview(world, item.itemId);
        yield* gradeAndSettle(world, review1, [
          { discipline: "Engineering", grade: "A", findings: "Clean." },
        ]);
        yield* boards.shipRelease({ projectId });
        yield* scheduler.drain;

        const auditing = yield* getItem(item.itemId);
        assert.strictEqual(auditing.status, "merging");
        assert.ok(auditing.releaseThreadId);

        // Non-blocker Release Agent rejection (no git conflicts) must still set mergePriority=true
        // AND invalidate prior reviews through reviewRound so Round 1 cannot become acceptable later.
        yield* boards.submitReleaseDecision({
          threadId: auditing.releaseThreadId,
          verdict: "request_changes",
          summary: "Missing edge-case test before landing.",
          blocker: false,
        });

        const kicked = Option.getOrThrow(yield* store.getItem(item.itemId));
        assert.strictEqual(kicked.status, "working");
        assert.strictEqual(kicked.mergePriority, true);
        assert.strictEqual(kicked.reviewInvalidatedThroughRound, 1);

        // Leave an uncommitted edit in the worktree and verify acceptItem never modifies or commits
        // it, nor interrupts any thread, for merging or mergePriority=true across all statuses.
        NodeFS.writeFileSync(NodePath.join(item.worktreePath, "wip.txt"), "uncommitted\n");
        const headBefore = git(item.worktreePath, "rev-parse", "HEAD");
        const interruptsBefore = world.commands.filter(
          (command) => command.type === "thread.turn.interrupt",
        ).length;

        const statesToReject: ReadonlyArray<{
          readonly status: VibeItemRecord["status"];
          readonly mergePriority: boolean;
          readonly expectedSnippet: string;
        }> = [
          { status: "merging", mergePriority: false, expectedSnippet: "already merging" },
          { status: "merging", mergePriority: true, expectedSnippet: "already merging" },
          { status: "working", mergePriority: true, expectedSnippet: "merge-priority blocker" },
          { status: "reviewing", mergePriority: true, expectedSnippet: "merge-priority blocker" },
          {
            status: "waiting-resource",
            mergePriority: true,
            expectedSnippet: "merge-priority blocker",
          },
          { status: "needs-you", mergePriority: true, expectedSnippet: "merge-priority blocker" },
          { status: "queued", mergePriority: true, expectedSnippet: "merge-priority blocker" },
        ];

        for (const state of statesToReject) {
          yield* store.saveItem({
            ...kicked,
            status: state.status,
            mergePriority: state.mergePriority,
            attention:
              state.status === "needs-you"
                ? {
                    kind: "review-cap",
                    message: "Reached review cap.",
                    at: "2026-12-10T10:30:00.000Z",
                  }
                : null,
          });
          for (const payload of [
            { itemId: item.itemId },
            { itemId: item.itemId, reviewId: review1.reviewId },
          ]) {
            const err = yield* Effect.flip(boards.acceptItem(payload));
            assert.strictEqual(err._tag, "VibeInvalidRequestError");
            assert.include(err.detail, state.expectedSnippet);
          }
        }

        assert.strictEqual(
          world.commands.filter((command) => command.type === "thread.turn.interrupt").length,
          interruptsBefore,
        );
        assert.strictEqual(git(item.worktreePath, "rev-parse", "HEAD"), headBefore);
        assert.strictEqual(
          NodeFS.readFileSync(NodePath.join(item.worktreePath, "wip.txt"), "utf8"),
          "uncommitted\n",
        );

        // Once mergePriority is cleared (e.g. moved to queue and restarted), pre-rejection Round 1
        // must STILL be rejected because reviewInvalidatedThroughRound was updated on rejection.
        yield* store.saveItem({ ...kicked, status: "working", mergePriority: false });
        const staleRoundErr = yield* Effect.flip(
          boards.acceptItem({ itemId: item.itemId, reviewId: review1.reviewId }),
        );
        assert.strictEqual(staleRoundErr._tag, "VibeInvalidRequestError");
        assert.include(staleRoundErr.detail, "Review round 1");
      }).pipe(
        Effect.provide(makeLayer(world, { realGit: true })),
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true })),
        ),
      );
    },
  );

  it.effect(
    "moveItem with pauseAutoDequeue stops an active item without Auto launching the next queued item",
    () => {
      const world = newWorld();
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        const active = yield* startItem(world, "Active item");
        const topQueued = yield* boards.createItem({
          projectId,
          title: "Top queued item",
          description: "",
        });
        const targetQueued = yield* boards.createItem({
          projectId,
          title: "Target item to start",
          description: "",
        });

        assert.strictEqual((yield* boards.ensureBoard(projectId)).autoDequeue, true);

        // Stop the active item with pauseAutoDequeue=true.
        const stopped = yield* boards.moveItem({
          itemId: active.itemId,
          beforeItemId: null,
          pauseAutoDequeue: true,
        });
        assert.strictEqual(stopped.status, "queued");
        assert.ok(
          world.commands.some(
            (command) =>
              command.type === "thread.turn.interrupt" &&
              command.threadId === active.workerThreadId,
          ),
        );

        // Board stays running (not paused), but autoDequeue switches to false so Auto does not race.
        const board = yield* boards.ensureBoard(projectId);
        assert.strictEqual(board.status, "running");
        assert.strictEqual(board.autoDequeue, false);

        // Scheduler drain must NOT auto-claim topQueued.
        yield* scheduler.drain;
        assert.strictEqual((yield* getItem(topQueued.itemId)).status, "queued");
        assert.strictEqual((yield* getItem(active.itemId)).status, "queued");

        // User can now start their chosen targetQueued item immediately without resuming the board.
        const started = yield* boards.startItem(targetQueued.itemId);
        assert.strictEqual(started.status, "working");
        yield* scheduler.drain;
        assert.strictEqual((yield* getItem(targetQueued.itemId)).status, "working");
        assert.strictEqual((yield* getItem(topQueued.itemId)).status, "queued");
      }).pipe(Effect.provide(makeLayer(world)));
    },
  );

  it.effect(
    "maintenance removes only verified shipped caches and refreshes the measured inventory",
    () => {
      const world = newWorld();
      let beforeStatus: Effect.Effect<void> = Effect.void;
      const scratch = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-caches-")),
      );
      const repo = NodePath.join(scratch, "repo");
      makeRepository(repo);
      world.workspaceRoot = repo;
      const worktreesDir = NodePath.join(scratch, "worktrees");
      const path = NodePath.join(worktreesDir, "repo", "vibe-cache");
      const branch = "vibe/cache";
      const config = Layer.succeed(ServerConfig, {
        worktreesDir,
        stateDir: NodePath.join(scratch, "state"),
        baseDir: NodePath.join(scratch, "state"),
        attachmentsDir: NodePath.join(scratch, "attachments"),
      } as never);
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const store = yield* VibeStore;
        const scheduler = yield* VibeScheduler;
        const item = yield* boards.createItem({
          projectId,
          title: "Compiler cache",
          description: "Released",
        });
        assert.strictEqual(
          runGit(repo, ["worktree", "add", "-b", branch, path, "main"]).exitCode,
          0,
        );
        NodeFS.appendFileSync(
          NodePath.join(repo, ".git/info/exclude"),
          "\n.cache/\n*.tsbuildinfo\n",
        );
        const folder = NodePath.join(path, ".cache");
        NodeFS.mkdirSync(folder, { mode: 0o700 });
        const file = NodePath.join(folder, "app.tsbuildinfo");
        const data = yield* encodeUnknownJson({
          version: "5.7.0",
          fileNames: ["app.ts"],
          fileInfos: ["a".repeat(64)],
        });
        NodeFS.writeFileSync(file, data, { mode: 0o600 });
        const local = NodePath.join(folder, ".env");
        NodeFS.writeFileSync(local, "keep");
        yield* store.saveItem({
          ...Option.getOrThrow(yield* store.getItem(item.itemId)),
          status: "done",
          workspaceKind: "worktree",
          repositoryRoot: repo,
          branch,
          baseBranch: "main",
          worktreePath: path,
          mergedCommit: runGit(repo, ["rev-parse", "main"]).stdout.trim(),
          completedAt: "2026-12-10T11:00:00.000Z",
        });
        const inventory = boards.cleanupStorage({ projectId, dryRun: true, measureUsage: true });
        yield* scheduler.runStorageMaintenance;
        assert.strictEqual(NodeFS.readFileSync(local, "utf8"), "keep");
        assert.include((yield* inventory).keptDetails?.[0]?.detail ?? "", "Sensitive local files");
        NodeFS.unlinkSync(local);
        const release = makeInitialReleaseRecord({
          releaseId: VibeReleaseId.make("cache-release"),
          projectId,
          baseBranch: "main",
          workspaceRoot: repo,
          releaseVersion: "v0.0.1",
          status: "shipped",
          autoApproved: true,
          itemIds: [item.itemId],
          itemTitles: [item.title],
          landedCommits: [runGit(repo, ["rev-parse", "main"]).stdout.trim()],
          createdAt: "2026-12-10T11:00:00.000Z",
          shippedAt: "2026-12-10T11:00:00.000Z",
        });
        yield* store.insertRelease({ ...release, deployStatus: "queued" });
        yield* scheduler.runStorageMaintenance;
        assert.strictEqual((yield* inventory).usage?.[0]?.state, "protected");
        yield* store.saveRelease({ ...release, deployStatus: "running" });
        yield* scheduler.runStorageMaintenance;
        assert.isTrue(NodeFS.existsSync(file));
        yield* store.saveRelease({ ...release, deployStatus: "succeeded" });
        const before = yield* inventory;
        assert.isTrue(before.keptDetails?.[0]?.removableCleanly, before.keptDetails?.[0]?.detail);
        assert.strictEqual(before.usage?.[0]?.state, "clean");
        assert.isTrue(NodeFS.existsSync(file));
        // Queue during the last scan before taking the board lock. The
        // admission check inside the lock must stop removal.
        yield* boards.updateBoard({ projectId, deployPrompt: "Run deploy verification." });
        let scans = 0;
        beforeStatus = Effect.gen(function* () {
          if (++scans !== 2) return;
          const queued = yield* boards
            .deployRelease({ releaseId: release.releaseId })
            .pipe(Effect.orDie);
          assert.strictEqual(queued.deployStatus, "queued");
        });
        yield* scheduler.runStorageMaintenance;
        beforeStatus = Effect.void;
        assert.strictEqual(scans, 2);
        assert.isTrue(NodeFS.existsSync(file));
        assert.strictEqual((yield* inventory).usage?.[0]?.state, "protected");
        yield* store.saveRelease({ ...release, deployStatus: "succeeded" });
        yield* scheduler.runStorageMaintenance;
        assert.isFalse(NodeFS.existsSync(path));
        assert.isNull((yield* getItem(item.itemId)).worktreePath);
        const after = yield* inventory;
        assert.isEmpty(after.keptDetails ?? []);
        assert.isEmpty(after.usage ?? []);
      }).pipe(
        Effect.provide(
          makeLayer(world, {
            realGit: true,
            beforeStatus: Effect.suspend(() => beforeStatus),
          }).pipe(Layer.provideMerge(config)),
        ),
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true })),
        ),
      );
    },
  );

  it.effect(
    "cleanupStorage honors deploy holds and unmerged-commit guards identically in dryRun and auto-clean, and keeps orphaned dirty worktrees visible and discardable after clearDone",
    () => {
      const world = newWorld();
      const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-cleanup-parity-"));
      const repo = NodePath.join(scratch, "repo");
      const stateDir = NodePath.join(scratch, "state");
      const attachmentsDir = NodePath.join(stateDir, "attachments");
      const worktreesDir = NodePath.join(stateDir, "worktrees");
      NodeFS.mkdirSync(repo, { recursive: true });
      NodeFS.mkdirSync(attachmentsDir, { recursive: true });
      NodeFS.mkdirSync(worktreesDir, { recursive: true });
      const git = (cwd: string, ...args: Array<string>) => {
        const result = runGit(cwd, args);
        if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
        return result.stdout.trim();
      };
      git(repo, "init", "--initial-branch=main");
      git(repo, "config", "user.name", "Test Author");
      git(repo, "config", "user.email", "work@example.com");
      git(repo, "config", "commit.gpgsign", "false");
      NodeFS.writeFileSync(NodePath.join(repo, "base.txt"), "base\n");
      git(repo, "add", "--all");
      git(repo, "commit", "--message", "initial");
      world.workspaceRoot = repo;

      const testServerConfig = Layer.succeed(ServerConfig, {
        attachmentsDir,
        worktreesDir,
        stateDir,
        baseDir: stateDir,
      } as never);

      return Effect.gen(function* () {
        const boards = yield* setUp;
        const store = yield* VibeStore;
        const bucketDir = NodePath.join(worktreesDir, NodePath.basename(repo));
        NodeFS.mkdirSync(bucketDir, { recursive: true });

        // A nested chat protects even a clean merged checkout. After archival,
        // only the recorded checkout is eligible, never a lookalike orphan.
        const sql = yield* SqlClient.SqlClient;
        const scheduler = yield* VibeScheduler;
        const tracked = yield* boards.createItem({
          projectId,
          title: "Released",
          description: "Finished",
        });
        const path = NodePath.join(bucketDir, "vibe-recorded");
        const orphan = NodePath.join(bucketDir, "vibe-personal");
        git(repo, "worktree", "add", "-b", "vibe/recorded", path, "main");
        git(repo, "worktree", "add", "-b", "vibe/personal", orphan, "main");
        const finished = {
          ...Option.getOrThrow(yield* store.getItem(tracked.itemId)),
          status: "done" as const,
          workerThreadId: ThreadId.make(`vibe-item:${tracked.itemId}`),
          advisorThreadId: null,
          workspaceKind: "worktree" as const,
          repositoryRoot: repo,
          branch: "vibe/recorded",
          baseBranch: "main",
          worktreePath: path,
          mergedCommit: null,
          completedAt: "2026-12-10T11:00:00.000Z",
        };
        yield* store.saveItem(finished);
        yield* scheduler.runStorageMaintenance;
        assert.isTrue(NodeFS.existsSync(path));
        yield* store.saveItem({ ...finished, mergedCommit: git(repo, "rev-parse", "main") });
        yield* sql`INSERT INTO projection_threads(thread_id,project_id,title,worktree_path,created_at,updated_at)
           VALUES ('nested',${projectId},'Open chat',${NodePath.join(path, "subdir")},${finished.completedAt},${finished.completedAt})`;
        yield* scheduler.runStorageMaintenance;
        assert.isTrue(NodeFS.existsSync(path));
        yield* sql`UPDATE projection_threads SET archived_at=${finished.completedAt} WHERE thread_id='nested'`;

        // Advice clears the current advisor ID. Only the worker's idle advisors
        // can be released, even if the ID looks right for another side chat.
        const advisor = ThreadId.make(`${VIBE_ADVISOR_THREAD_ID_PREFIX}${tracked.itemId}`);
        yield* sql`INSERT INTO projection_threads(thread_id,project_id,title,worktree_path,created_at,updated_at,is_side_chat,side_chat_parent_thread_id)
           VALUES (${advisor},${projectId},'Advisor',${path},${finished.completedAt},${finished.completedAt},1,'another-worker')`;
        assert.isTrue((yield* store.listActiveThreadWorktreePaths()).has(path));
        yield* sql`UPDATE projection_threads SET side_chat_parent_thread_id=${finished.workerThreadId} WHERE thread_id=${advisor}`;
        yield* sql`INSERT INTO projection_thread_sessions(thread_id,status,updated_at)
           VALUES (${advisor},'running',${finished.completedAt})`;
        yield* scheduler.runStorageMaintenance;
        assert.isTrue(NodeFS.existsSync(path));
        yield* sql`UPDATE projection_thread_sessions SET status='interrupted',active_turn_id='pending' WHERE thread_id=${advisor}`;
        assert.isTrue((yield* store.listActiveThreadWorktreePaths()).has(path));
        yield* sql`UPDATE projection_thread_sessions SET active_turn_id=NULL WHERE thread_id=${advisor}`;
        assert.isFalse((yield* store.listActiveThreadWorktreePaths()).has(path));

        // Landing clears release_thread_id, so a settled per-item release chat must
        // not keep the shipped worktree pinned for days (while an unsettled one still does).
        const itemRelease = ThreadId.make(
          `${VIBE_RELEASE_THREAD_ID_PREFIX}${tracked.itemId}:audit1`,
        );
        yield* sql`INSERT INTO projection_threads(thread_id,project_id,title,worktree_path,created_at,updated_at)
           VALUES (${itemRelease},${projectId},'Release audit',${path},${finished.completedAt},${finished.completedAt})`;
        assert.isTrue((yield* store.listActiveThreadWorktreePaths()).has(path));
        yield* sql`UPDATE projection_threads SET settled_override='settled',settled_at=${finished.completedAt} WHERE thread_id=${itemRelease}`;
        assert.isFalse((yield* store.listActiveThreadWorktreePaths()).has(path));

        yield* boards.setWorktreeRetention({ projectId, itemId: tracked.itemId, keep: true });
        yield* scheduler.runStorageMaintenance;
        const pinned = yield* boards.cleanupStorage({
          projectId,
          forceRemoveItemIds: [tracked.itemId],
        });
        const detail = pinned.keptDetails?.find((entry) => entry.itemId === tracked.itemId);
        assert.isTrue(detail?.keepWorktree);
        assert.isFalse(detail?.removableCleanly);
        assert.isFalse(detail?.discardable);
        assert.isTrue(NodeFS.existsSync(path));

        // A crashed staging operation can leave the only copy of the original
        // index in the linked checkout's private admin directory.
        const admin = git(path, "rev-parse", "--absolute-git-dir");
        const recovery = NodeFS.mkdtempSync(NodePath.join(admin, "vibe-stage-"));
        const backup = NodePath.join(recovery, "original-index");
        const original = NodeFS.readFileSync(NodePath.join(admin, "index"));
        NodeFS.writeFileSync(backup, original);
        yield* boards.setWorktreeRetention({ projectId, itemId: tracked.itemId, keep: false });
        assert.strictEqual(git(path, "status", "--porcelain"), "");
        yield* scheduler.runStorageMaintenance;
        assert.deepStrictEqual(NodeFS.readFileSync(backup), original);
        assert.strictEqual((yield* getItem(tracked.itemId)).worktreePath, path);
        const unknown = NodePath.join(admin, "unknown-recovery");
        NodeFS.renameSync(recovery, unknown);
        yield* boards.cleanupStorage({ projectId });
        assert.deepStrictEqual(
          NodeFS.readFileSync(NodePath.join(unknown, "original-index")),
          original,
        );
        NodeFS.rmSync(unknown, { recursive: true });
        yield* scheduler.runStorageMaintenance;
        assert.isFalse(NodeFS.existsSync(path));
        assert.isFalse(NodeFS.existsSync(orphan));
        const notes = yield* store.listItemNotes(tracked.itemId, 20);
        const commit = git(repo, "rev-parse", "main");
        assert.isTrue(
          notes.some(
            (note) =>
              note.text.includes("Removed clean worktree") &&
              note.text.includes(commit) &&
              note.text.includes(path),
          ),
        );
        // The finished item no longer owns this path. A new checkout here
        // must not inherit its advisor exemption.
        assert.isTrue((yield* store.listActiveThreadWorktreePaths()).has(path));
        yield* sql`UPDATE projection_threads SET archived_at=${finished.completedAt} WHERE thread_id IN (${advisor}, ${itemRelease})`;
        // A retained Done card with only a branch is useful attribution, never
        // authorization to remove a recreated checkout.
        git(repo, "worktree", "add", "-b", "vibe/recorded", path, "main");
        const incomplete = yield* boards.cleanupStorage({ projectId, dryRun: true });
        const partial = incomplete.keptDetails?.find((detail) => detail.worktreePath === path);
        assert.strictEqual(partial?.itemId, tracked.itemId);
        assert.isFalse(partial?.discardable);
        yield* boards.cleanupStorage({
          projectId,
          forceRemovePaths: [path, orphan],
          forceRemoveItemIds: [tracked.itemId],
        });
        assert.isTrue(NodeFS.existsSync(path));
        git(repo, "worktree", "remove", path);
        yield* boards.deleteItem(tracked.itemId);

        const saved = yield* boards.createItem({
          projectId,
          title: "Keep for inspection",
          description: "Finished",
          keepWorktree: true,
        });
        const inherited = yield* boards.createItem({
          projectId,
          title: "Next card",
          description: "Next",
        });
        assert.isTrue((yield* getItem(inherited.itemId)).keepWorktree);
        yield* boards.deleteItem(inherited.itemId);
        const savedPath = NodePath.join(bucketDir, "vibe-saved");
        git(repo, "worktree", "add", "-b", "vibe/saved", savedPath, "main");
        // A worker holding an old snapshot cannot overwrite the preference.
        yield* store.saveItem({
          ...finished,
          itemId: saved.itemId,
          workerThreadId: ThreadId.make(`vibe-item:${saved.itemId}`),
          branch: "vibe/saved",
          worktreePath: savedPath,
          mergedCommit: commit,
        });
        yield* boards.deleteItem(saved.itemId);
        yield* scheduler.runStorageMaintenance;
        const kept = (yield* boards.cleanupStorage({ projectId })).keptDetails?.find(
          (entry) => entry.deletedItemId === saved.itemId,
        );
        assert.isTrue(kept?.keepWorktree);
        assert.isTrue(NodeFS.existsSync(savedPath));
        assert.isDefined(kept?.deletedCheckoutId);
        yield* boards.setWorktreeRetention({
          projectId,
          itemId: saved.itemId,
          deletedCheckoutId: kept!.deletedCheckoutId!,
          keep: false,
        });
        assert.isFalse(NodeFS.existsSync(savedPath));
        yield* boards.updateBoard({ projectId, keepWorktreeDefault: null });

        // Ignored sensitive local files (.env, credentials.json) must preserve ownership
        // for retries while protecting a nested chat and Git locks.
        const retry = yield* boards.createItem({
          projectId,
          title: "Retry removal",
          description: "Finished",
        });
        const retryPath = NodePath.join(bucketDir, "vibe-retry");
        git(repo, "worktree", "add", "-b", "vibe/retry", retryPath, "main");
        NodeFS.appendFileSync(
          NodePath.join(repo, ".git/info/exclude"),
          "\n.env\ncredentials.json\n",
        );
        for (const secretFile of [".env", "credentials.json"]) {
          NodeFS.writeFileSync(NodePath.join(retryPath, secretFile), "keep");
        }
        yield* store.saveItem({
          ...finished,
          itemId: retry.itemId,
          workerThreadId: ThreadId.make(`vibe-item:${retry.itemId}`),
          branch: "vibe/retry",
          worktreePath: retryPath,
          mergedCommit: git(repo, "rev-parse", "main"),
        });
        const ignored = (yield* boards.cleanupStorage({ projectId, dryRun: true }))
          .keptDetails?.[0];
        assert.strictEqual(ignored?.itemId, retry.itemId);
        assert.strictEqual(ignored?.ignoredFileCount, 2);
        assert.strictEqual(ignored?.dirtyFileCount, 2);
        assert.include(ignored?.detail ?? "", "2 ignored");
        yield* sql`INSERT INTO projection_threads(thread_id,project_id,title,worktree_path,created_at,updated_at,is_side_chat,side_chat_parent_thread_id)
           VALUES (${`${VIBE_ADVISOR_THREAD_ID_PREFIX}${retry.itemId}:round-2:abc`},${projectId},'Retry advisor',${retryPath},${finished.completedAt},${finished.completedAt},1,${`vibe-item:${retry.itemId}`})`;
        yield* boards.deleteItem(retry.itemId);
        assert.isFalse((yield* store.listActiveThreadWorktreePaths()).has(retryPath));
        yield* scheduler.runStorageMaintenance;
        assert.strictEqual(NodeFS.readFileSync(NodePath.join(retryPath, ".env"), "utf8"), "keep");
        for (const secretFile of [".env", "credentials.json"])
          NodeFS.rmSync(NodePath.join(retryPath, secretFile));
        yield* sql`UPDATE projection_threads SET archived_at=NULL,worktree_path=${retryPath} WHERE thread_id='nested'`;
        yield* scheduler.runStorageMaintenance;
        assert.isTrue(NodeFS.existsSync(retryPath));
        yield* sql`UPDATE projection_threads SET archived_at=${finished.completedAt} WHERE thread_id='nested'`;
        git(repo, "worktree", "lock", retryPath);
        const locked = yield* boards.cleanupStorage({ projectId, forceRemovePaths: [retryPath] });
        assert.strictEqual(locked.removedWorktrees, 0);
        assert.strictEqual(locked.keptDetails?.[0]?.deletedItemId, retry.itemId);
        assert.strictEqual(locked.keptDetails?.[0]?.discardable, false);
        assert.include(locked.keptDetails?.[0]?.detail ?? "", "lock");
        git(repo, "worktree", "unlock", retryPath);
        const ready = yield* boards.cleanupStorage({ projectId, dryRun: true });
        assert.strictEqual(ready.cleanRemovableCount, 1);
        assert.strictEqual(ready.keptDetails?.[0]?.deletedItemId, retry.itemId);
        const skipped = yield* boards.cleanupStorage({ projectId, onlyCleanPath: orphan });
        assert.strictEqual(skipped.removedWorktrees, 0);
        assert.isTrue(NodeFS.existsSync(retryPath));
        const removed = yield* boards.cleanupStorage({ projectId, onlyCleanPath: retryPath });
        assert.strictEqual(removed.removedWorktrees, 1);
        yield* scheduler.runStorageMaintenance;
        assert.isFalse(NodeFS.existsSync(retryPath));
        assert.lengthOf(yield* store.listDeletedWorktrees(projectId), 0);
        assert.strictEqual((yield* boards.cleanupStorage(projectId)).removedWorktrees, 0);

        // 1. Deploy-held Done item with a clean worktree must be excluded from dryRun, snapshot count, auto-clean, and forceRemove.
        const heldItem = yield* boards.createItem({
          projectId,
          title: "Deploy-held done item",
          description: "Held for failed deploy.",
        });
        const heldWt = NodePath.join(bucketDir, "vibe-held-clean");
        git(repo, "worktree", "add", "-b", "vibe/held-clean", heldWt, "main");
        const heldStored = Option.getOrThrow(yield* store.getItem(heldItem.itemId));
        yield* store.saveItem({
          ...heldStored,
          status: "done",
          workspaceKind: "worktree",
          repositoryRoot: repo,
          branch: "vibe/held-clean",
          baseBranch: "main",
          worktreePath: heldWt,
          mergedCommit: git(repo, "rev-parse", "main"),
          completedAt: "2026-12-10T11:00:00.000Z",
        });
        const holdReleaseId = VibeReleaseId.make("release-hold-cleanup-test");
        yield* store.insertRelease(
          makeInitialReleaseRecord({
            releaseId: holdReleaseId,
            projectId,
            baseBranch: "main",
            workspaceRoot: repo,
            releaseVersion: "v1.0.0",
            status: "shipped",
            autoApproved: true,
            itemIds: [heldItem.itemId],
            itemTitles: [heldItem.title],
            landedCommits: [git(repo, "rev-parse", "main")],
            createdAt: "2026-12-10T11:00:00.000Z",
            shippedAt: "2026-12-10T11:00:00.000Z",
          }),
        );
        yield* store.saveDeployHold(holdReleaseId, heldItem.itemId);

        // 2. Clean Done item with mergedCommit === null and an unmerged commit must NOT be removed by auto-clean.
        const unmergedItem = yield* boards.createItem({
          projectId,
          title: "Done with unmerged branch",
          description: "Unmerged local commit.",
        });
        const unmergedWt = NodePath.join(bucketDir, "vibe-unmerged-done");
        git(repo, "worktree", "add", "-b", "vibe/unmerged-done", unmergedWt, "main");
        NodeFS.writeFileSync(NodePath.join(unmergedWt, "unmerged.txt"), "ahead\n");
        git(unmergedWt, "add", "--all");
        git(unmergedWt, "commit", "--message", "unmerged commit");
        const unmergedStored = Option.getOrThrow(yield* store.getItem(unmergedItem.itemId));
        yield* store.saveItem({
          ...unmergedStored,
          status: "done",
          workspaceKind: "worktree",
          repositoryRoot: repo,
          branch: "vibe/unmerged-done",
          baseBranch: "main",
          worktreePath: unmergedWt,
          mergedCommit: null,
          completedAt: "2026-12-10T11:02:00.000Z",
        });

        const dry1 = yield* boards.cleanupStorage({ projectId, dryRun: true });
        assert.strictEqual(dry1.cleanRemovableCount, 0);
        assert.strictEqual(dry1.keptWorktrees, 1);
        assert.deepStrictEqual(
          dry1.keptDetails?.map((d) => ({ itemId: d.itemId, reason: d.reason })),
          [{ itemId: unmergedItem.itemId, reason: "unmerged-commits" }],
        );

        const auto1 = yield* boards.cleanupStorage({ projectId });
        assert.strictEqual(auto1.removedWorktrees, 0);
        assert.strictEqual(auto1.keptWorktrees, 1);
        assert.isTrue(NodeFS.existsSync(heldWt));
        assert.isTrue(NodeFS.existsSync(unmergedWt));
        assert.strictEqual(
          Option.getOrThrow(yield* store.getItem(unmergedItem.itemId)).worktreePath,
          unmergedWt,
        );

        // Even explicit forceRemoveItemIds must skip deploy-held items.
        const forceHeld = yield* boards.cleanupStorage({
          projectId,
          forceRemoveItemIds: [heldItem.itemId],
        });
        assert.strictEqual(forceHeld.removedWorktrees, 0);
        assert.isTrue(NodeFS.existsSync(heldWt));

        // 3. Clearing a Done item with a protected local secret file leaves it as a visible, inspectable, discardable orphan.
        const dirtyItem = yield* boards.createItem({
          projectId,
          title: "Cleared dirty done item",
          description: "Leaves protected local secret.",
        });
        const dirtyWt = NodePath.join(bucketDir, "vibe-cleared-dirty");
        git(repo, "worktree", "add", "-b", "vibe/cleared-dirty", dirtyWt, "main");
        NodeFS.writeFileSync(NodePath.join(dirtyWt, ".env.local"), "SECRET_TOKEN=keep\n");
        const dirtyStored = Option.getOrThrow(yield* store.getItem(dirtyItem.itemId));
        yield* store.saveItem({
          ...dirtyStored,
          status: "done",
          workspaceKind: "worktree",
          repositoryRoot: repo,
          branch: "vibe/cleared-dirty",
          baseBranch: "main",
          worktreePath: dirtyWt,
          mergedCommit: git(repo, "rev-parse", "main"),
          completedAt: "2026-12-10T11:03:00.000Z",
        });

        // Remove unmerged item first so we isolate the cleared dirty orphan clearly.
        yield* boards.cleanupStorage({
          projectId,
          forceRemoveItemIds: [unmergedItem.itemId],
          discardTokens: [dry1.keptDetails![0]!.discardToken!],
        });
        yield* boards.deleteItem(unmergedItem.itemId);

        const cleared = yield* boards.clearDone({ projectId });
        assert.strictEqual(cleared.deletedCount, 1);
        assert.isTrue(NodeFS.existsSync(dirtyWt));

        // Snapshot still surfaces the orphaned dirty worktree in keptWorktreeCount (excluding the deploy-held item).
        const snapAfterClear = yield* boards.snapshot(projectId);
        assert.strictEqual(snapAfterClear.keptWorktreeCount, 1);

        // dryRun detects the orphaned dirty worktree on disk with its dirtyFiles.
        const dryOrphan = yield* boards.cleanupStorage({ projectId, dryRun: true });
        assert.strictEqual(dryOrphan.cleanRemovableCount, 0);
        assert.strictEqual(dryOrphan.keptWorktrees, 1);
        assert.lengthOf(dryOrphan.keptDetails ?? [], 1);
        assert.strictEqual(dryOrphan.keptDetails?.[0]?.itemId, null);
        assert.strictEqual(dryOrphan.keptDetails?.[0]?.deletedItemId, dirtyItem.itemId);
        assert.strictEqual(dryOrphan.keptDetails?.[0]?.discardable, true);
        assert.strictEqual(dryOrphan.keptDetails?.[0]?.worktreePath, dirtyWt);
        assert.strictEqual(dryOrphan.keptDetails?.[0]?.reason, "uncommitted-changes");
        assert.include(dryOrphan.keptDetails?.[0]?.dirtyFiles ?? [], ".env.local");

        // Path-based discard also requires a fresh confirmation. Ignored output
        // remains present while a new unmerged tip changes the loss warning.
        NodeFS.appendFileSync(NodePath.join(repo, ".git/info/exclude"), ".env.local\n");
        const beforeCommit = yield* boards.cleanupStorage({ projectId, dryRun: true });
        assert.strictEqual(beforeCommit.keptDetails?.[0]?.ignoredFileCount, 1);
        git(dirtyWt, "commit", "--allow-empty", "-m", "Local commit");
        const rejected = yield* boards.cleanupStorage({
          projectId,
          forceRemovePaths: [dirtyWt],
          discardTokens: [beforeCommit.keptDetails![0]!.discardToken!],
        });
        assert.strictEqual(rejected.removedWorktrees, 0);
        assert.strictEqual(rejected.keptDetails?.[0]?.reason, "unmerged-commits");
        assert.strictEqual(rejected.keptDetails?.[0]?.ignoredFileCount, 1);
        assert.isTrue(NodeFS.existsSync(NodePath.join(dirtyWt, ".env.local")));
        const discardedOrphan = yield* boards.cleanupStorage({
          projectId,
          forceRemovePaths: [dirtyWt, heldWt],
          discardTokens: [rejected.keptDetails![0]!.discardToken!],
        });
        assert.strictEqual(discardedOrphan.removedWorktrees, 1);
        assert.strictEqual(discardedOrphan.keptWorktrees, 0);
        assert.isFalse(NodeFS.existsSync(dirtyWt));
        assert.isTrue(NodeFS.existsSync(heldWt));
        assert.strictEqual((yield* boards.snapshot(projectId)).keptWorktreeCount, 0);

        // Reusing the exact branch and path cannot transfer deletion authority.
        const replaced = yield* boards.createItem({
          projectId,
          title: "Replaced",
          description: "Old checkout",
        });
        const replacement = NodePath.join(bucketDir, "vibe-replace");
        git(repo, "worktree", "add", "-b", "vibe/replace", replacement, "main");
        yield* store.saveItem({
          ...finished,
          itemId: replaced.itemId,
          branch: "vibe/replace",
          worktreePath: replacement,
          mergedCommit: git(repo, "rev-parse", "main"),
        });
        NodeFS.writeFileSync(NodePath.join(replacement, ".env"), "keep");
        yield* boards.deleteItem(replaced.itemId);
        assert.lengthOf(yield* store.listDeletedWorktrees(projectId), 1);
        NodeFS.rmSync(NodePath.join(replacement, ".env"));
        git(repo, "worktree", "remove", replacement);
        git(repo, "worktree", "add", replacement, "vibe/replace");
        // Missing checkouts must not consume the next eight Git attempts.
        for (let n = 0; n < 8; n++) {
          yield* sql`INSERT INTO vibe_deleted_worktrees
            (item_id,project_id,repository_root,worktree_path,branch,base_branch,checkout_id,helper_ids)
            VALUES (${"gone-" + n},${projectId},${repo},${NodePath.join(bucketDir, "vibe-gone-" + n)},${"vibe/gone-" + n},'main','missing','[]')`;
        }
        const live = yield* boards.createItem({
          projectId,
          title: "Live retry",
          description: "Finished",
        });
        const livePath = NodePath.join(bucketDir, "vibe-live");
        git(repo, "worktree", "add", "-b", "vibe/live", livePath, "main");
        yield* store.saveItem({
          ...finished,
          itemId: live.itemId,
          worktreePath: livePath,
          branch: "vibe/live",
          mergedCommit: git(repo, "rev-parse", "main"),
        });
        NodeFS.writeFileSync(NodePath.join(livePath, ".env"), "keep");
        yield* boards.deleteItem(live.itemId);
        NodeFS.rmSync(NodePath.join(livePath, ".env"));
        // Both records predate a restart that renumbered the disk.
        yield* sql`UPDATE vibe_deleted_worktrees
          SET checkout_id = '999999' || substr(checkout_id, instr(checkout_id, ':'))
          WHERE checkout_id != 'missing'`;
        yield* boards.cleanupStorage({ projectId, dryRun: true });
        assert.lengthOf(yield* store.listDeletedWorktrees(projectId), 10);
        // Inaccessible metadata must not be mistaken for a removed checkout.
        if ((process.getuid?.() ?? 0) !== 0) {
          const permissions = NodeFS.statSync(livePath).mode & 0o777;
          NodeFS.chmodSync(livePath, 0);
          yield* scheduler.runStorageMaintenance.pipe(
            Effect.ensuring(Effect.sync(() => NodeFS.chmodSync(livePath, permissions))),
          );
          const remaining = yield* store.listDeletedWorktrees(projectId);
          assert.deepStrictEqual(
            remaining.map((record) => record.itemId),
            [live.itemId],
          );
        }
        yield* scheduler.runStorageMaintenance;
        assert.isFalse(NodeFS.existsSync(livePath));
        assert.lengthOf(yield* store.listDeletedWorktrees(projectId), 0);
        // An interrupted removal can delete `.git` first; a restart must not strand the
        // rest, but another folder at the same path is never removed.
        for (const [name, inodeOffset, removed] of [
          ["remnant", 0n, true],
          ["other", 1n, false],
        ] as const) {
          const path = NodePath.join(bucketDir, `vibe-${name}`);
          git(repo, "worktree", "add", "-b", `vibe/${name}`, path, "main");
          NodeFS.unlinkSync(NodePath.join(path, ".git"));
          const { ino } = NodeFS.lstatSync(path, { bigint: true });
          yield* sql`INSERT INTO vibe_deleted_worktrees
            (item_id,project_id,repository_root,worktree_path,branch,base_branch,checkout_id,helper_ids)
            VALUES (${name},${projectId},${repo},${path},${`vibe/${name}`},'main',${`999999:${ino + inodeOffset}:1:1`},'[]')`;
          yield* scheduler.runStorageMaintenance;
          assert.strictEqual(NodeFS.existsSync(path), !removed, name);
          assert.lengthOf(yield* store.listDeletedWorktrees(projectId), 0);
        }
        yield* scheduler.runStorageMaintenance;
        const stale = yield* boards.cleanupStorage({ projectId, forceRemovePaths: [replacement] });
        assert.strictEqual(stale.removedWorktrees, 0);
        assert.isUndefined(stale.keptDetails?.[0]?.deletedItemId);
        assert.isTrue(NodeFS.existsSync(replacement));
      }).pipe(
        Effect.provide(
          makeLayer(world, { realGit: true }).pipe(Layer.provideMerge(testServerConfig)),
        ),
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true })),
        ),
      );
    },
  );

  it.effect(
    "startItem with replaceItemId atomically swaps an active item back to the front of the queue when slots are full with autoDequeue enabled",
    () => {
      const world = newWorld();
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        yield* boards.updateBoard({ projectId, maxConcurrentAgents: 1, autoDequeue: true });

        const active = yield* startItem(world, "Running item");
        const topQueued = yield* boards.createItem({
          projectId,
          title: "Top queued item",
          description: "",
        });
        const target = yield* boards.createItem({
          projectId,
          title: "Urgent bottom item",
          description: "",
        });

        // Direct startItem fails when all slots are busy.
        const busyFailure = yield* Effect.flip(boards.startItem(target.itemId));
        assert.strictEqual(busyFailure._tag, "VibeInvalidRequestError");

        // Atomic swap stops active (returning it to front of queue) and starts target immediately.
        const started = yield* boards.startItem(target.itemId, {
          replaceItemId: active.itemId,
        });
        assert.strictEqual(started.status, "working");
        assert.strictEqual((yield* getItem(active.itemId)).status, "queued");
        assert.strictEqual((yield* getItem(topQueued.itemId)).status, "queued");
        assert.isBelow(
          (yield* getItem(active.itemId)).position,
          (yield* getItem(topQueued.itemId)).position,
        );
        assert.ok(
          world.commands.some(
            (command) =>
              command.type === "thread.turn.interrupt" &&
              command.threadId === active.workerThreadId,
          ),
        );

        // autoDequeue remains enabled, and scheduler drain dispatches target without reclaiming active.
        assert.strictEqual((yield* boards.ensureBoard(projectId)).autoDequeue, true);
        yield* scheduler.drain;
        assert.strictEqual((yield* getItem(target.itemId)).status, "working");
        assert.ok((yield* getItem(target.itemId)).workerThreadId);
        assert.strictEqual((yield* getItem(active.itemId)).status, "queued");

        // Swapping out an in-review item interrupts its reviewer and bumps reviewRoundLimit without burning a round.
        const review = yield* handInAndOpenReview(world, target.itemId);
        const limitBeforeSwap = (yield* getItem(target.itemId)).reviewRoundLimit;
        const swappedIn = yield* boards.startItem(topQueued.itemId, {
          replaceItemId: target.itemId,
        });
        assert.strictEqual(swappedIn.status, "working");
        const returnedReviewItem = yield* getItem(target.itemId);
        assert.strictEqual(returnedReviewItem.status, "queued");
        assert.strictEqual(returnedReviewItem.reviewRoundLimit, limitBeforeSwap + 1);
        assert.ok(
          world.commands.some(
            (command) =>
              command.type === "thread.turn.interrupt" &&
              command.threadId === review.reviewerThreadId,
          ),
        );

        // Rejects swapping a non-active item (already queued).
        const invalidReplace = yield* Effect.flip(
          boards.startItem(active.itemId, { replaceItemId: target.itemId }),
        );
        assert.strictEqual(invalidReplace._tag, "VibeInvalidRequestError");
      }).pipe(Effect.provide(makeLayer(world)));
    },
  );

  it.effect(
    "cleanupStorage never misclassifies in-flight setup, unassigned active/needs-you/queued/reviewing/ready-to-release items, active open threads, or another project's worktrees as orphaned",
    () => {
      const world = newWorld();
      const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-orphan-protect-"));
      const repo = NodePath.join(scratch, "acme");
      const stateDir = NodePath.join(scratch, "state");
      const attachmentsDir = NodePath.join(stateDir, "attachments");
      const realWorktreesDir = NodePath.join(stateDir, "real-worktrees");
      const symlinkWorktreesDir = NodePath.join(stateDir, "worktrees");
      NodeFS.mkdirSync(repo, { recursive: true });
      NodeFS.mkdirSync(attachmentsDir, { recursive: true });
      NodeFS.mkdirSync(realWorktreesDir, { recursive: true });
      NodeFS.symlinkSync(realWorktreesDir, symlinkWorktreesDir);
      const git = (cwd: string, ...args: Array<string>) => {
        const result = runGit(cwd, args);
        if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
        return result.stdout.trim();
      };
      git(repo, "init", "--initial-branch=main");
      git(repo, "config", "user.name", "Test Author");
      git(repo, "config", "user.email", "work@example.com");
      git(repo, "config", "commit.gpgsign", "false");
      NodeFS.writeFileSync(NodePath.join(repo, "base.txt"), "base\n");
      git(repo, "add", "--all");
      git(repo, "commit", "--message", "initial");
      world.workspaceRoot = repo;

      const testServerConfig = Layer.succeed(ServerConfig, {
        attachmentsDir,
        worktreesDir: symlinkWorktreesDir,
        stateDir,
        baseDir: stateDir,
      } as never);

      return Effect.gen(function* () {
        const boards = yield* setUp;
        const store = yield* VibeStore;
        const sql = yield* SqlClient.SqlClient;
        const bucketDir = NodePath.join(realWorktreesDir, NodePath.basename(repo));
        NodeFS.mkdirSync(bucketDir, { recursive: true });

        // 1. Non-done items across every protected status (queued, working, reviewing, needs-you, ready-to-release)
        //    with worktreePath stored via symlinked path OR still null after partial setup.
        const setupFailedItem = yield* boards.createItem({
          projectId,
          title: "Large checkout interrupted",
          description: "Partial worktree left before worktreePath persisted.",
        });
        const setupFailedSuffix = setupFailedItem.itemId
          .toLowerCase()
          .replace(/[^a-z0-9]/gu, "")
          .slice(0, 8);
        const partialSetupWt = NodePath.join(
          bucketDir,
          `vibe-large-checkout-interrupted-${setupFailedSuffix}`,
        );
        git(
          repo,
          "worktree",
          "add",
          "-b",
          `vibe/large-checkout-interrupted-${setupFailedSuffix}`,
          partialSetupWt,
          "main",
        );
        NodeFS.writeFileSync(NodePath.join(partialSetupWt, "partial.tmp"), "mid-checkout\n");
        const setupFailedStored = Option.getOrThrow(yield* store.getItem(setupFailedItem.itemId));
        yield* store.saveItem({
          ...setupFailedStored,
          status: "needs-you",
          worktreePath: null,
          attention: {
            kind: "setup-failed",
            message: "Worktree checkout timed out.",
            at: "2026-12-10T11:00:00.000Z",
          },
        });

        const queuedWithWt = yield* boards.createItem({
          projectId,
          title: "Paused queued item with symlink path",
          description: "Returned to queue while worktree stays on disk.",
        });
        const queuedWtReal = NodePath.join(bucketDir, "vibe-paused-queued-11223344");
        const queuedWtSymlink = NodePath.join(
          symlinkWorktreesDir,
          NodePath.basename(repo),
          "vibe-paused-queued-11223344",
        );
        git(repo, "worktree", "add", "-b", "vibe/paused-queued-11223344", queuedWtReal, "main");
        NodeFS.writeFileSync(NodePath.join(queuedWtReal, "draft.txt"), "wip\n");
        const queuedStored = Option.getOrThrow(yield* store.getItem(queuedWithWt.itemId));
        yield* store.saveItem({
          ...queuedStored,
          status: "queued",
          workspaceKind: "worktree",
          repositoryRoot: repo,
          branch: "vibe/paused-queued-11223344",
          baseBranch: "main",
          worktreePath: queuedWtSymlink,
        });

        // 2. Open (non-archived) thread still pointing inside a vibe-* worktree (including nested subdir).
        const openThreadWt = NodePath.join(bucketDir, "vibe-open-thread-55667788");
        git(repo, "worktree", "add", "-b", "vibe/open-thread-55667788", openThreadWt, "main");
        NodeFS.mkdirSync(NodePath.join(openThreadWt, "apps", "web"), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(openThreadWt, "notes.txt"), "active chat\n");
        const openThreadId = ThreadId.make("thread-open-wt-1");
        yield* sql`
          INSERT INTO projection_threads
            (thread_id, project_id, title, branch, worktree_path, created_at, updated_at,
             runtime_mode, interaction_mode, is_side_chat, side_chat_parent_thread_id)
          VALUES (
            ${openThreadId},
            ${projectId},
            'Open chat in vibe worktree',
            'vibe/open-thread-55667788',
            ${NodePath.join(openThreadWt, "apps", "web")},
            '2026-12-10T11:00:00.000Z',
            '2026-12-10T11:00:00.000Z',
            'full-access',
            'default',
            0,
            NULL
          )
        `;

        // 3. Another project sharing the same repository has a Done item with a kept worktree.
        const siblingProjectId = ProjectId.make("project-sibling-vibe");
        const siblingWt = NodePath.join(bucketDir, "vibe-sibling-done-aabbccdd");
        git(repo, "worktree", "add", "-b", "vibe/sibling-done-aabbccdd", siblingWt, "main");
        NodeFS.writeFileSync(NodePath.join(siblingWt, "sibling.log"), "kept on sibling board\n");
        yield* boards.ensureBoard(siblingProjectId);
        yield* store.insertItem({
          ...queuedStored,
          itemId: VibeItemId.make("sibling-done-item-1"),
          projectId: siblingProjectId,
          title: "Sibling project done item",
          description: "Owned by another board.",
          status: "done",
          workspaceKind: "worktree",
          repositoryRoot: repo,
          branch: "vibe/sibling-done-aabbccdd",
          baseBranch: "main",
          worktreePath: siblingWt,
          mergedCommit: git(repo, "rev-parse", "main"),
          completedAt: "2026-12-10T11:05:00.000Z",
        });

        // 4. In-flight worktree creation before DB persistence (simulated with withInFlightWorktree).
        const inFlightWt = NodePath.join(bucketDir, "vibe-inflight-create-deadbeef");
        git(repo, "worktree", "add", "-b", "vibe/inflight-create-deadbeef", inFlightWt, "main");
        NodeFS.writeFileSync(NodePath.join(inFlightWt, "checkout.tmp"), "still checking out\n");

        yield* boards.withInFlightWorktree(
          {
            worktreePath: NodePath.join(
              symlinkWorktreesDir,
              NodePath.basename(repo),
              "vibe-inflight-create-deadbeef",
            ),
            branch: "vibe/inflight-create-deadbeef",
          },
          Effect.gen(function* () {
            const snap = yield* boards.snapshot(projectId);
            assert.strictEqual(snap.keptWorktreeCount, 0);

            const dry = yield* boards.cleanupStorage({ projectId, dryRun: true });
            assert.strictEqual(dry.keptWorktrees, 0);
            assert.deepStrictEqual(dry.keptDetails ?? [], []);

            // Even explicit forceRemovePaths must refuse every protected/tracked path.
            const refused = yield* boards.cleanupStorage({
              projectId,
              forceRemovePaths: [partialSetupWt, queuedWtReal, openThreadWt, siblingWt, inFlightWt],
            });
            assert.strictEqual(refused.removedWorktrees, 0);
            assert.isTrue(NodeFS.existsSync(partialSetupWt));
            assert.isTrue(NodeFS.existsSync(queuedWtReal));
            assert.isTrue(NodeFS.existsSync(openThreadWt));
            assert.isTrue(NodeFS.existsSync(siblingWt));
            assert.isTrue(NodeFS.existsSync(inFlightWt));
          }),
        );

        // Ending a chat or setup removes protection but cannot prove deletion.
        yield* sql`
          UPDATE projection_threads
          SET archived_at = '2026-12-10T12:00:00.000Z'
          WHERE thread_id = ${openThreadId}
        `;
        const dryAfterArchive = yield* boards.cleanupStorage({ projectId, dryRun: true });
        assert.strictEqual(dryAfterArchive.keptWorktrees, 2);
        const orphanPaths = (dryAfterArchive.keptDetails ?? [])
          .filter((entry) => entry.itemId === null)
          .map((entry) => NodePath.basename(entry.worktreePath))
          .toSorted();
        assert.deepStrictEqual(orphanPaths, [
          "vibe-inflight-create-deadbeef",
          "vibe-open-thread-55667788",
        ]);

        for (const detail of dryAfterArchive.keptDetails ?? []) {
          assert.isUndefined(detail.deletedItemId);
          assert.isFalse(detail.discardable);
        }
        // Even a stale client sending both unknown paths must fail closed.
        const discarded = yield* boards.cleanupStorage({
          projectId,
          forceRemovePaths: (dryAfterArchive.keptDetails ?? []).map((entry) => entry.worktreePath),
        });
        assert.strictEqual(discarded.removedWorktrees, 0);
        assert.strictEqual(discarded.keptWorktrees, 2);
        assert.isTrue(NodeFS.existsSync(openThreadWt));
        assert.isTrue(NodeFS.existsSync(inFlightWt));
        assert.isTrue(NodeFS.existsSync(partialSetupWt));
        assert.isTrue(NodeFS.existsSync(queuedWtReal));
        assert.isTrue(NodeFS.existsSync(siblingWt));
      }).pipe(
        Effect.provide(
          makeLayer(world, { realGit: true }).pipe(Layer.provideMerge(testServerConfig)),
        ),
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true })),
        ),
      );
    },
  );

  it.effect(
    "reclaims deleted sparse/flagged/conflicted orphaned worktrees cleanly and archives orphaned item, advisor, reviewer, and per-item release chats without touching shared release chats",
    () => {
      const world = newWorld();
      const scratch = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-orphan-cleanup-")),
      );
      const repo = NodePath.join(scratch, "repo");
      const stateDir = NodePath.join(scratch, "state");
      const attachmentsDir = NodePath.join(stateDir, "attachments");
      const worktreesDir = NodePath.join(stateDir, "worktrees");
      NodeFS.mkdirSync(repo, { recursive: true });
      NodeFS.mkdirSync(attachmentsDir, { recursive: true });
      NodeFS.mkdirSync(worktreesDir, { recursive: true });
      const git = (cwd: string, ...args: Array<string>) => {
        const result = runGit(cwd, args);
        if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
        return result.stdout.trim();
      };
      git(repo, "init", "--initial-branch=main");
      git(repo, "config", "user.name", "Test Author");
      git(repo, "config", "user.email", "work@example.com");
      git(repo, "config", "commit.gpgsign", "false");
      git(repo, "config", "--local", "extensions.worktreeConfig", "true");
      NodeFS.writeFileSync(NodePath.join(repo, "base.txt"), "base\n");
      NodeFS.writeFileSync(NodePath.join(repo, "assets.bin"), "x".repeat(2048));
      git(repo, "add", "--all");
      git(repo, "commit", "--message", "initial");
      world.workspaceRoot = repo;

      const testServerConfig = Layer.succeed(ServerConfig, {
        attachmentsDir,
        worktreesDir,
        stateDir,
        baseDir: stateDir,
      } as never);
      const previousPolicy = process.env.T3CODE_VIBE_STORAGE;
      const previousMinDisk = process.env.T3CODE_VIBE_MIN_FREE_DISK_BYTES;

      return Effect.gen(function* () {
        const boards = yield* setUp;
        const store = yield* VibeStore;
        const sql = yield* SqlClient.SqlClient;
        const scheduler = yield* VibeScheduler;
        const bucketDir = NodePath.join(worktreesDir, NodePath.basename(repo));
        NodeFS.mkdirSync(bucketDir, { recursive: true });
        const mainCommit = git(repo, "rev-parse", "main");
        const ts = "2026-12-10T11:00:00.000Z";

        const registerThread = (input: {
          readonly threadId: ThreadId;
          readonly title: string;
          readonly worktreePath?: string | null;
          readonly isSideChat?: boolean;
          readonly sideChatParentThreadId?: ThreadId | null;
          readonly archivedAt?: string | null;
        }) =>
          Effect.gen(function* () {
            world.shells.set(input.threadId, {
              id: input.threadId,
              projectId,
              title: input.title,
              modelSelection: { provider: "codex", model: "gpt-5.4" },
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: input.worktreePath ?? null,
              latestTurn: null,
              createdAt: ts,
              updatedAt: ts,
              archivedAt: input.archivedAt ?? null,
              session: null,
              isSideChat: input.isSideChat === true,
              sideChatParentThreadId: input.sideChatParentThreadId ?? null,
              messageCount: 0,
              hasPendingApprovals: false,
              hasPendingUserInput: false,
              pendingWork: null,
            } as never);
            yield* sql`
              INSERT INTO projection_threads (
                thread_id, project_id, title, worktree_path, created_at, updated_at,
                archived_at, is_side_chat, side_chat_parent_thread_id
              ) VALUES (
                ${input.threadId}, ${projectId}, ${input.title}, ${input.worktreePath ?? null},
                ${ts}, ${ts}, ${input.archivedAt ?? null}, ${input.isSideChat ? 1 : 0},
                ${input.sideChatParentThreadId ?? null}
              )
            `;
          });

        // 1. Deleting an item with rotated worker, side-chat advisor/reviewer, and past per-item
        // release threads archives ALL of them while preserving the shared project release thread.
        const sharedRelease = ThreadId.make(`${VIBE_RELEASE_THREAD_ID_PREFIX}${projectId}`);
        const sharedReleaseEpoch = ThreadId.make(`${VIBE_RELEASE_THREAD_ID_PREFIX}${projectId}:e1`);
        yield* registerThread({ threadId: sharedRelease, title: "Shared Release" });
        yield* registerThread({ threadId: sharedReleaseEpoch, title: "Shared Release e1" });

        const deletedItem = yield* boards.createItem({
          projectId,
          title: "Item with side chats",
          description: "Test complete chat cleanup on delete",
        });
        const deletedWt = NodePath.join(bucketDir, "vibe-chat-cleanup");
        git(repo, "worktree", "add", "-b", "vibe/chat-cleanup", deletedWt, "main");
        const rotatedWorker = ThreadId.make(
          `${VIBE_WORKER_THREAD_ID_PREFIX}${deletedItem.itemId}:r1`,
        );
        const currentWorker = ThreadId.make(
          `${VIBE_WORKER_THREAD_ID_PREFIX}${deletedItem.itemId}:r2`,
        );
        const pastAdvisor = ThreadId.make(
          `${VIBE_ADVISOR_THREAD_ID_PREFIX}${deletedItem.itemId}:round-1:abc`,
        );
        const reviewThread = ThreadId.make(
          `${VIBE_REVIEW_THREAD_ID_PREFIX}${deletedItem.itemId}:1:def`,
        );
        const perItemRelease = ThreadId.make(
          `${VIBE_RELEASE_THREAD_ID_PREFIX}${deletedItem.itemId}:audit1`,
        );
        // Simulate an already-archived current worker whose advisor/reviewer side chats
        // would previously be skipped by `archiveDeletedItemThreads`.
        yield* registerThread({
          threadId: rotatedWorker,
          title: "Rotated worker",
          worktreePath: deletedWt,
        });
        yield* registerThread({
          threadId: currentWorker,
          title: "Current worker",
          worktreePath: deletedWt,
          archivedAt: ts,
        });
        yield* registerThread({
          threadId: pastAdvisor,
          title: "Past advisor side chat",
          worktreePath: deletedWt,
          isSideChat: true,
          sideChatParentThreadId: currentWorker,
        });
        yield* registerThread({
          threadId: reviewThread,
          title: "Reviewer side chat",
          worktreePath: deletedWt,
          isSideChat: true,
          sideChatParentThreadId: currentWorker,
        });
        yield* registerThread({
          threadId: perItemRelease,
          title: "Per-item release audit",
          worktreePath: deletedWt,
        });

        const storedDeleted = Option.getOrThrow(yield* store.getItem(deletedItem.itemId));
        yield* store.saveItem({
          ...storedDeleted,
          status: "done",
          workerThreadId: currentWorker,
          advisorThreadId: null,
          releaseThreadId: null,
          workspaceKind: "worktree",
          repositoryRoot: repo,
          branch: "vibe/chat-cleanup",
          baseBranch: "main",
          worktreePath: deletedWt,
          mergedCommit: mainCommit,
          completedAt: ts,
        });

        yield* boards.deleteItem(deletedItem.itemId);

        for (const id of [rotatedWorker, pastAdvisor, reviewThread, perItemRelease]) {
          assert.isNotNull(world.shells.get(id)?.archivedAt, `Expected ${id} to be archived`);
        }
        assert.isNull(world.shells.get(sharedRelease)?.archivedAt);
        assert.isNull(world.shells.get(sharedReleaseEpoch)?.archivedAt);
        assert.isFalse(NodeFS.existsSync(deletedWt));

        // 2. Pre-existing unsettled orphaned Vibe chats pinning a deleted worktree are archived
        // by runStorageMaintenance BEFORE worktree retirement, unpinning and reclaiming the worktree.
        const pinnedItem = yield* boards.createItem({
          projectId,
          title: "Orphan pinned by unsettled chat",
          description: "Unpinned on maintenance",
        });
        const pinnedWt = NodePath.join(bucketDir, "vibe-orphan-pinned");
        git(repo, "worktree", "add", "-b", "vibe/orphan-pinned", pinnedWt, "main");
        const storedPinned = Option.getOrThrow(yield* store.getItem(pinnedItem.itemId));
        yield* store.saveItem({
          ...storedPinned,
          status: "done",
          workspaceKind: "worktree",
          repositoryRoot: repo,
          branch: "vibe/orphan-pinned",
          baseBranch: "main",
          worktreePath: pinnedWt,
          mergedCommit: mainCommit,
          completedAt: ts,
        });
        // Add a protected local secret so deleteItem keeps the checkout in vibe_deleted_worktrees first.
        NodeFS.writeFileSync(NodePath.join(pinnedWt, ".env"), "keep");
        yield* boards.deleteItem(pinnedItem.itemId);
        NodeFS.unlinkSync(NodePath.join(pinnedWt, ".env"));
        // Insert an unsettled orphaned worker + side-chat advisor pointing at pinnedWt.
        const staleOrphanWorker = ThreadId.make(
          `${VIBE_WORKER_THREAD_ID_PREFIX}${pinnedItem.itemId}:late`,
        );
        const staleOrphanAdvisor = ThreadId.make(
          `${VIBE_ADVISOR_THREAD_ID_PREFIX}${pinnedItem.itemId}:late:1`,
        );
        yield* registerThread({
          threadId: staleOrphanWorker,
          title: "Stale orphan worker",
          worktreePath: pinnedWt,
        });
        yield* registerThread({
          threadId: staleOrphanAdvisor,
          title: "Stale orphan advisor",
          worktreePath: pinnedWt,
          isSideChat: true,
          sideChatParentThreadId: staleOrphanWorker,
        });
        assert.isTrue((yield* store.listActiveThreadWorktreePaths()).has(pinnedWt));

        yield* scheduler.runStorageMaintenance;
        assert.isNotNull(world.shells.get(staleOrphanWorker)?.archivedAt);
        assert.isNotNull(world.shells.get(staleOrphanAdvisor)?.archivedAt);
        assert.isFalse(NodeFS.existsSync(pinnedWt));
        assert.isNull(world.shells.get(sharedRelease)?.archivedAt);

        // 3. Deleted sparsely-retained worktree restores its Vibe sparse journal and auto-cleans.
        process.env.T3CODE_VIBE_MIN_FREE_DISK_BYTES = "0";
        process.env.T3CODE_VIBE_STORAGE = yield* encodeUnknownJson({
          [projectId]: {
            reserveBytes: 1,
            sparse: { repository: repo, thresholdBytes: 1, drop: ["assets.bin"] },
          },
        }).pipe(Effect.orDie);
        const sparseItem = yield* boards.createItem({
          projectId,
          title: "Sparse retained item",
          description: "Retained sparse then deleted",
        });
        const sparseWt = NodePath.join(bucketDir, "vibe-sparse-orphan");
        git(repo, "worktree", "add", "-b", "vibe/sparse-orphan", sparseWt, "main");
        NodeFS.writeFileSync(NodePath.join(sparseWt, ".env"), "temporary secret");
        const storedSparse = Option.getOrThrow(yield* store.getItem(sparseItem.itemId));
        const sparseDone = {
          ...storedSparse,
          status: "done" as const,
          workspaceKind: "worktree" as const,
          repositoryRoot: repo,
          branch: "vibe/sparse-orphan",
          baseBranch: "main",
          worktreePath: sparseWt,
          mergedCommit: mainCommit,
          completedAt: ts,
        };
        yield* store.saveItem(sparseDone);
        const retainNotes = yield* boards.retireDoneWorktrees({
          done: sparseDone,
          autoDeployQueued: false,
        });
        assert.include(retainNotes.join(" "), "Retained sparse");
        // Remove the temporary local secret so only the Vibe sparse flags remain, then delete the item.
        NodeFS.unlinkSync(NodePath.join(sparseWt, ".env"));
        yield* boards.deleteItem(sparseItem.itemId);
        assert.isFalse(NodeFS.existsSync(sparseWt));
        assert.lengthOf(yield* store.listDeletedWorktrees(projectId), 0);

        // 4. Deleted worktree with manual assume-unchanged flags stays protected from auto-clean
        // but surfaces in Storage & archive as discardable (state: "review") and discards cleanly.
        const flaggedItem = yield* boards.createItem({
          projectId,
          title: "Flagged index orphan",
          description: "Has assume-unchanged flag",
        });
        const flaggedWt = NodePath.join(bucketDir, "vibe-flagged-orphan");
        git(repo, "worktree", "add", "-b", "vibe/flagged-orphan", flaggedWt, "main");
        git(flaggedWt, "update-index", "--assume-unchanged", "base.txt");
        NodeFS.writeFileSync(NodePath.join(flaggedWt, "base.txt"), "hidden edit\n");
        const storedFlagged = Option.getOrThrow(yield* store.getItem(flaggedItem.itemId));
        yield* store.saveItem({
          ...storedFlagged,
          status: "done",
          workspaceKind: "worktree",
          repositoryRoot: repo,
          branch: "vibe/flagged-orphan",
          baseBranch: "main",
          worktreePath: flaggedWt,
          mergedCommit: mainCommit,
          completedAt: ts,
        });
        yield* boards.deleteItem(flaggedItem.itemId);
        assert.isTrue(NodeFS.existsSync(flaggedWt));

        const dryFlagged = yield* boards.cleanupStorage({
          projectId,
          dryRun: true,
          measureUsage: true,
        });
        const flaggedDetail = dryFlagged.keptDetails?.find(
          (entry) => entry.deletedItemId === flaggedItem.itemId,
        );
        assert.isDefined(flaggedDetail);
        assert.isFalse(flaggedDetail?.removableCleanly);
        assert.isTrue(flaggedDetail?.discardable);
        assert.isDefined(flaggedDetail?.discardToken);
        assert.include(flaggedDetail?.detail ?? "", "assume-unchanged");
        assert.include(flaggedDetail?.dirtyFiles ?? [], "Assume-unchanged · base.txt");
        const flaggedUsage = dryFlagged.usage?.find((row) => row.worktreePath === flaggedWt);
        assert.strictEqual(flaggedUsage?.state, "review");

        // Auto-clean must leave it untouched.
        const autoFlagged = yield* boards.cleanupStorage({ projectId });
        assert.strictEqual(autoFlagged.removedWorktrees, 0);
        assert.isTrue(NodeFS.existsSync(flaggedWt));

        // Confirmed discard reclaims it cleanly.
        const discardedFlagged = yield* boards.cleanupStorage({
          projectId,
          forceRemovePaths: [flaggedWt],
          discardTokens: [flaggedDetail!.discardToken!],
        });
        assert.strictEqual(discardedFlagged.removedWorktrees, 1);
        assert.isFalse(NodeFS.existsSync(flaggedWt));
        assert.lengthOf(yield* store.listDeletedWorktrees(projectId), 0);

        // 5. clearDone removes leftover disposable review worktrees alongside the item.
        const reviewCleanupItem = yield* boards.createItem({
          projectId,
          title: "Done with leftover review wt",
          description: "ClearDone review cleanup",
        });
        const itemWt = NodePath.join(bucketDir, "vibe-clear-review");
        const reviewWt = NodePath.join(
          bucketDir,
          `vibe-review-${reviewCleanupItem.itemId
            .toLowerCase()
            .replace(/[^a-z0-9]/gu, "")
            .slice(0, 8)}`,
        );
        git(repo, "worktree", "add", "-b", "vibe/clear-review", itemWt, "main");
        git(repo, "worktree", "add", "--detach", reviewWt, "main");
        const storedReviewCleanup = Option.getOrThrow(
          yield* store.getItem(reviewCleanupItem.itemId),
        );
        yield* store.saveItem({
          ...storedReviewCleanup,
          status: "done",
          workspaceKind: "worktree",
          repositoryRoot: repo,
          branch: "vibe/clear-review",
          baseBranch: "main",
          worktreePath: itemWt,
          mergedCommit: mainCommit,
          completedAt: ts,
        });
        yield* boards.clearDone({ projectId });
        assert.isFalse(NodeFS.existsSync(itemWt));
        assert.isFalse(NodeFS.existsSync(reviewWt));
      }).pipe(
        Effect.provide(
          makeLayer(world, { realGit: true, worktreesDir }).pipe(
            Layer.provideMerge(testServerConfig),
          ),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            if (previousPolicy === undefined) delete process.env.T3CODE_VIBE_STORAGE;
            else process.env.T3CODE_VIBE_STORAGE = previousPolicy;
            if (previousMinDisk === undefined) delete process.env.T3CODE_VIBE_MIN_FREE_DISK_BYTES;
            else process.env.T3CODE_VIBE_MIN_FREE_DISK_BYTES = previousMinDisk;
            NodeFS.rmSync(scratch, { recursive: true, force: true });
          }),
        ),
      );
    },
  );

  describe("owner questions", () => {
    const encodeJson = Schema.encodeSync(Schema.UnknownFromJsonString);
    /** Opens a question card in a chat, as the projection records one. */
    const askOwner = (
      world: World,
      threadId: ThreadId,
      requestId: string,
      question = "Accept the item as it is?",
      options = [{ label: "Accept", description: "Accept it" }],
    ) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const now = DateTime.formatIso(yield* DateTime.now);
        const payload = encodeJson({
          requestId,
          questions: [
            {
              id: "decision",
              header: "Decision",
              question,
              options,
            },
          ],
        });
        yield* sql`
          INSERT INTO projection_thread_activities
            (activity_id, thread_id, turn_id, tone, kind, summary, payload_json, created_at,
             user_input_request_id)
          VALUES (${`ask-${requestId}`}, ${threadId}, NULL, 'approval', 'user-input.requested',
            'Question', ${payload}, ${now}, ${requestId})
        `;
        const shell = world.shells.get(threadId)!;
        world.shells.set(threadId, { ...shell, hasPendingUserInput: true, updatedAt: now });
      });
    /** The owner answers the card (or it settles stale). */
    const answerOwner = (world: World, threadId: ThreadId, requestId: string) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const now = DateTime.formatIso(yield* DateTime.now);
        yield* sql`
          INSERT INTO projection_thread_activities
            (activity_id, thread_id, turn_id, tone, kind, summary, payload_json, created_at,
             user_input_request_id)
          VALUES (${`answer-${requestId}`}, ${threadId}, NULL, 'info', 'user-input.resolved',
            'Answered', ${encodeJson({ requestId, answers: { decision: "Accept" } })},
            ${now}, ${requestId})
        `;
        const shell = world.shells.get(threadId)!;
        world.shells.set(threadId, { ...shell, hasPendingUserInput: false, updatedAt: now });
      });
    const runningTurn = (world: World, item: VibeItemRecord) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const turnId = TurnId.make(`turn-${item.promptMessageId}`);
        const now = DateTime.formatIso(yield* DateTime.now);
        yield* sql`
          INSERT INTO projection_turns
            (thread_id, turn_id, pending_message_id, state, requested_at, checkpoint_files_json)
          VALUES (${item.workerThreadId!}, ${turnId}, ${item.promptMessageId!}, 'running', ${now}, '[]')
        `;
        const shell = world.shells.get(item.workerThreadId!)!;
        world.shells.set(item.workerThreadId!, {
          ...shell,
          session: {
            threadId: item.workerThreadId!,
            status: "running",
            providerName: "mock",
            runtimeMode: "full-access",
            activeTurnId: turnId,
            lastError: null,
            updatedAt: now,
          } as never,
        });
      });
    const turnStarts = (world: World, threadId: ThreadId) =>
      world.commands.filter(
        (command) => command.type === "thread.turn.start" && command.threadId === threadId,
      ).length;

    it.effect.each([
      { scope: "part", waives: "Waives the part of C2 about icon taps." },
      { scope: "whole", waives: "Waives C2." },
    ] as const)("takes one card that waives the $scope criterion through to Release", (card) =>
      withReviewerEditRepo((world) =>
        Effect.gen(function* () {
          const boards = yield* setUp;
          const scheduler = yield* VibeScheduler;
          const store = yield* VibeStore;
          yield* boards.updateBoard({ projectId, releaseApproval: "manual" });
          const { itemId } = yield* boards.createItem({
            projectId,
            title: "Icons on project cards",
            description:
              "## Acceptance\n- Icons show the project status\n- A tap on the icon does nothing",
          });
          yield* scheduler.drain;
          yield* scheduler.drain;
          const asking = yield* getItem(itemId);
          const askedIn = asking.workerThreadId!;
          NodeFS.writeFileSync(NodePath.join(asking.worktreePath!, "app.txt"), "icons\n");
          const requestId = "icon-taps";
          yield* askOwner(world, askedIn, requestId, "C2 forbids icon taps. Keep them?", [
            {
              label: "Keep the taps (Recommended)",
              description: card.waives,
            },
            { label: "Fix the taps", description: "Takes another hour." },
          ]);
          yield* recordOwnerAnswer(
            store,
            {
              threadId: askedIn,
              requestId,
              answers: {
                decision: `Keep the taps (Recommended)\n\n${VIBE_WORKTREE_QUESTION_NOTE}`,
              },
              sequence: 1,
            },
            answerOwner(world, askedIn, requestId).pipe(Effect.as(true)),
          );

          // A fresh builder chat picks the work up and finds the decision by itself.
          const threadId = ThreadId.make(`${askedIn}-next`);
          world.shells.set(threadId, { ...world.shells.get(askedIn)!, id: threadId });
          yield* store.saveItem({ ...(yield* getItem(itemId)), workerThreadId: threadId });
          const report = (
            inspection: NonNullable<Parameters<typeof boards.reportProgress>[0]["inspection"]>,
          ) => boards.reportProgress({ threadId, text: "Checking the icons", inspection });
          const status = String(yield* report({ action: "status" }));
          const { revision } = decodeInspectionRevision(status);
          const citation = /card:[0-9a-f]{16}/u.exec(status)?.[0];
          assert.ok(citation, "status lists the answered card");

          const check = (criterion: string, observed: string) => ({
            criterion,
            kind: "behavior" as const,
            status: "passed" as const,
            expected: `The ${criterion} icon behaviour matches the brief`,
            risk: `A ${criterion} icon click opens the panel unexpectedly`,
            steps: `Click the ${criterion} icon and watch the panel`,
            observed,
            artifact: "icons.test.ts:12",
          });
          const icons = check("C1", "The C1 icon showed the project status without a panel");
          const taps = check("C2", "The C2 icon ignored the keyboard and the panel stayed shut");
          const waived = (waiver: string) =>
            report({
              action: "record",
              revision,
              checks: [icons, { ...taps, status: "waived", waiver }],
            });
          // Quoting the card's wording back is the builder's own account of it.
          const quoted = yield* Effect.flip(waived(card.waives));
          assert.include(quoted.message, `cite waiver ${citation}`);
          if (card.scope === "part") {
            // It cannot stand in for the whole of C2.
            const refused = yield* Effect.flip(waived(citation));
            assert.include(refused.message, "waives only part of this criterion");
          }
          yield* report({ action: "record", revision, checks: [icons] });
          const early = yield* Effect.flip(
            boards.submitWork({ threadId, summary: "Icons done", inspectionRevision: revision }),
          );
          assert.include(early.message, "C2 missing");
          yield* report({
            action: "record",
            revision,
            checks: [
              { ...taps, status: card.scope === "part" ? "passed" : "waived", waiver: citation },
            ],
          });
          yield* boards.submitWork({
            threadId,
            summary: "Icons done",
            inspectionRevision: revision,
          });
          assert.ok((yield* getItem(itemId)).submittedAt);

          yield* settleTurn(world, {
            threadId,
            messageId: asking.promptMessageId!,
            state: "completed",
          });
          yield* drainSettled;
          yield* scheduler.drain;
          yield* scheduler.drain;
          const reviewing = yield* getItem(itemId);
          const review = Option.getOrThrow(
            yield* store.getReview(reviewing.activeReviewId as never),
          );
          const bound = card.scope === "part" ? "Waives only this part of C2" : "  Waives C2.";
          const reviewPrompt = lastTurnStart(world);
          assert.strictEqual(reviewPrompt.threadId, review.reviewerThreadId);
          assert.include(reviewPrompt.message.text, bound);
          assert.include(reviewPrompt.message.text, "C2 forbids icon taps. Keep them?");
          assert.notInclude(reviewPrompt.message.text, VIBE_WORKTREE_QUESTION_NOTE);

          const evidence = yield* passingEvidence(review.reviewerThreadId!);
          yield* boards.submitReview({
            threadId: review.reviewerThreadId!,
            grades: passingGrades,
            evidence: {
              ...evidence,
              checks: evidence.checks.map((entry) =>
                card.scope === "whole" && entry.criterion === "C2"
                  ? { ...entry, status: "waived" as const, result: `Owner answered ${card.waives}` }
                  : entry,
              ),
            },
            summary: "Reviewed.",
          });
          yield* settleTurn(world, {
            threadId: review.reviewerThreadId!,
            messageId: review.promptMessageId!,
            state: "completed",
          });
          yield* drainSettled;
          assert.strictEqual((yield* getItem(itemId)).status, "ready-to-release");
          yield* boards.shipRelease({ projectId });
          yield* scheduler.drain;
          const auditing = yield* getItem(itemId);
          const releasePrompt = lastTurnStart(world);
          assert.strictEqual(releasePrompt.threadId, auditing.releaseThreadId);
          assert.include(releasePrompt.message.text, bound);
          assert.lengthOf(yield* store.listOwnerDecisions(itemId), 1);
        }),
      ),
    );

    it.effect(
      "dismisses orphaned pending user-input requests when settling a Done Vibe item's idle thread",
      () => {
        const world = newWorld();
        return Effect.gen(function* () {
          yield* setUp;
          const store = yield* VibeStore;
          const scheduler = yield* VibeScheduler;
          const sql = yield* SqlClient.SqlClient;
          const item = yield* startItem(world, "Accepted with open question");
          const threadId = item.workerThreadId!;
          const reqId = "req-stale-done-item";
          yield* askOwner(world, threadId, reqId, "Accept this item on the board?");
          const now = DateTime.formatIso(yield* DateTime.now);
          yield* sql`
            INSERT INTO projection_threads
              (thread_id, project_id, title, created_at, updated_at, runtime_mode, interaction_mode,
               is_side_chat, pending_approval_count, pending_user_input_count)
            VALUES (${threadId}, ${projectId}, 'Worker', ${now}, ${now}, 'full-access', 'agent', 0, 0, 1)
            ON CONFLICT(thread_id) DO UPDATE SET pending_user_input_count = 1, settled_override = NULL, settled_at = NULL
          `;
          const shell = world.shells.get(threadId)!;
          world.shells.set(threadId, {
            ...shell,
            session: {
              threadId,
              status: "stopped",
              providerName: "mock",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: now,
            } as never,
            hasPendingUserInput: true,
          });
          const record = yield* getItem(item.itemId);
          yield* store.saveItem({
            ...record,
            status: "done",
            completedAt: now,
            updatedAt: now,
          });
          yield* scheduler.drain;
          const dismissed = world.commands.find(
            (command) =>
              command.type === "thread.activity.append" &&
              command.threadId === threadId &&
              command.activity.kind === "user-input.resolved" &&
              (command.activity.payload as Record<string, unknown>)?.requestId === reqId,
          );
          assert.ok(
            dismissed,
            "expected stale user-input request to be dismissed when settling Done item",
          );
          const settled = world.commands.find(
            (command) => command.type === "thread.settle" && command.threadId === threadId,
          );
          assert.ok(settled, "expected Done item thread to settle cleanly");
        }).pipe(Effect.provide(makeLayer(world)));
      },
    );

    /** The question cards the board shows on an item, from a fresh snapshot. */
    const openQuestionsOf = (itemId: VibeItemId) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const snapshot = yield* boards.snapshot(projectId);
        return snapshot.items.find((entry) => entry.itemId === itemId)?.openQuestions ?? [];
      });
    /** A long wait: far past any old bound, grace period or stall timer. */
    const LONG_WAIT = Duration.hours(6);

    it.effect(
      "keeps a Builder with an open question working in its lane, holding its slot, and carries on the same turn when answered",
      () => {
        const world = newWorld();
        return Effect.gen(function* () {
          const boards = yield* setUp;
          const scheduler = yield* VibeScheduler;
          yield* boards.updateBoard({ projectId, maxConcurrentAgents: 1 });
          const item = yield* startItem(world, "Item asking owner");
          const second = yield* boards.createItem({
            projectId,
            title: "Queued next item",
            description: "## Acceptance\n- [inspection] Inspect change",
          });
          yield* runningTurn(world, item);
          yield* askOwner(world, item.workerThreadId!, "q-builder");
          const startsBefore = turnStarts(world, item.workerThreadId!);

          yield* drainSettled;
          yield* TestClock.adjust(LONG_WAIT);
          yield* scheduler.drain;
          yield* scheduler.drain;
          const waiting = yield* getItem(item.itemId);
          assert.strictEqual(waiting.status, "working");
          assert.isNull(waiting.attention);
          // It keeps its slot: the queued item does not start behind it.
          assert.strictEqual((yield* getItem(second.itemId)).status, "queued");
          // Never treated as stalled: nothing is re-sent.
          assert.strictEqual(turnStarts(world, item.workerThreadId!), startsBefore);

          // The board shows the full question as a Question tag, waiting on the owner:
          // accepting the item is the owner's decision.
          const [question] = yield* openQuestionsOf(item.itemId);
          assert.ok(question);
          assert.strictEqual(question.requestId, "q-builder");
          assert.strictEqual(question.threadId, item.workerThreadId);
          assert.strictEqual(question.role, "builder");
          assert.strictEqual(question.waitingOn, "owner");
          assert.strictEqual(question.ownerReason, "owner-decision");
          assert.strictEqual(question.questions[0]?.question, "Accept the item as it is?");
          assert.deepStrictEqual(
            question.questions[0]?.options.map((option) => option.label),
            ["Accept"],
          );

          yield* answerOwner(world, item.workerThreadId!, "q-builder");
          yield* scheduler.drain;
          const resumed = yield* getItem(item.itemId);
          assert.strictEqual(resumed.status, "working");
          assert.isNull(resumed.attention);
          // The same turn carries on: no new prompt, same prompt message.
          assert.strictEqual(resumed.promptMessageId, item.promptMessageId);
          assert.strictEqual(turnStarts(world, item.workerThreadId!), startsBefore);
          // Answered in the chat: the board prompt goes away.
          assert.lengthOf(yield* openQuestionsOf(item.itemId), 0);
        }).pipe(Effect.provide(makeLayer(world)));
      },
    );

    it.effect("never re-sends a Builder prompt queued behind an open question", () => {
      const world = newWorld();
      return Effect.gen(function* () {
        yield* setUp;
        const scheduler = yield* VibeScheduler;
        const item = yield* startItem(world, "Prompt behind a question");
        // No provider turn ever starts for the prompt: the chat is held by an
        // earlier turn's open card.
        yield* askOwner(world, item.workerThreadId!, "q-held", "May I use the staging API key?");
        const startsBefore = turnStarts(world, item.workerThreadId!);
        yield* TestClock.adjust(Duration.millis(VIBE_PROMPT_START_STALL_MS + 1));
        yield* scheduler.drain;
        yield* TestClock.adjust(LONG_WAIT);
        yield* scheduler.drain;
        const waiting = yield* getItem(item.itemId);
        assert.strictEqual(waiting.status, "working");
        assert.isNull(waiting.attention);
        assert.strictEqual(turnStarts(world, item.workerThreadId!), startsBefore);
        const [question] = yield* openQuestionsOf(item.itemId);
        // A secret is outside the safety boundary whatever the setting says.
        assert.strictEqual(question?.ownerReason, "secrets");
      }).pipe(Effect.provide(makeLayer(world)));
    });

    it.effect(
      "holds a hand-in while the Builder's card is open, then reviews once it is answered",
      () => {
        const world = newWorld();
        return Effect.gen(function* () {
          yield* setUp;
          const scheduler = yield* VibeScheduler;
          const item = yield* startItem(world, "Hand in, then ask");
          yield* submitInspected({ threadId: item.workerThreadId!, summary: "Built." });
          yield* askOwner(world, item.workerThreadId!, "q-accept");
          // The turn ends with AGENT_STOP while the card stays open.
          yield* settleTurn(world, {
            threadId: item.workerThreadId!,
            messageId: item.promptMessageId!,
            state: "completed",
            reply: "Asked the owner to accept.\n\nAGENT_STOP",
          });
          yield* drainSettled;
          yield* TestClock.adjust(Duration.millis(VIBE_NO_SUBMIT_GRACE_MS));
          yield* scheduler.drain;
          yield* TestClock.adjust(LONG_WAIT);
          yield* scheduler.drain;
          const holding = yield* getItem(item.itemId);
          assert.strictEqual(holding.status, "working");
          assert.isNull(holding.attention);
          assert.isNull(holding.activeReviewId, "no review round while the card is open");

          yield* answerOwner(world, item.workerThreadId!, "q-accept");
          yield* scheduler.drain;
          assert.strictEqual((yield* getItem(item.itemId)).status, "working");
          // The answer starts a follow-up turn; the review waits for it to end.
          const followUp = `followup-${item.itemId}`;
          const sql = yield* SqlClient.SqlClient;
          const now = DateTime.formatIso(yield* DateTime.now);
          yield* sql`
            INSERT INTO projection_turns
              (thread_id, turn_id, pending_message_id, state, requested_at, checkpoint_files_json)
            VALUES (${item.workerThreadId!}, ${`turn-${followUp}`}, ${followUp}, 'running', ${now}, '[]')
          `;
          const shell = world.shells.get(item.workerThreadId!)!;
          world.shells.set(item.workerThreadId!, {
            ...shell,
            latestTurn: { turnId: `turn-${followUp}`, state: "running", requestedAt: now } as never,
          });
          yield* drainSettled;
          assert.isNull((yield* getItem(item.itemId)).activeReviewId);
          world.shells.set(item.workerThreadId!, {
            ...world.shells.get(item.workerThreadId!)!,
            latestTurn: {
              turnId: `turn-${followUp}`,
              state: "completed",
              requestedAt: now,
            } as never,
          });
          yield* drainSettled;
          yield* scheduler.drain;
          yield* scheduler.drain;
          const reviewing = yield* getItem(item.itemId);
          assert.strictEqual(reviewing.status, "reviewing");
          assert.ok(reviewing.activeReviewId);
        }).pipe(Effect.provide(makeLayer(world)));
      },
    );

    it.effect(
      "keeps an Advisor's question in the working lane and resumes the same Advisor turn when answered",
      () => {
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
          const created = yield* boards.createItem({
            projectId,
            title: "Advisor asks",
            description: "[inspection] Inspect it.",
          });
          yield* scheduler.drain;
          yield* scheduler.drain;
          yield* scheduler.drain;
          const advising = yield* getItem(created.itemId);
          assert.ok(advising.advisorThreadId && advising.advisorPromptMessageId);
          yield* askOwner(
            world,
            advising.advisorThreadId,
            "q-advisor",
            "Which branch is canonical?",
          );
          yield* TestClock.adjust(LONG_WAIT);
          yield* scheduler.drain;
          const waiting = yield* getItem(created.itemId);
          assert.strictEqual(waiting.status, "working");
          assert.isNull(waiting.attention);
          const [question] = yield* openQuestionsOf(created.itemId);
          assert.strictEqual(question?.role, "advisor");
          assert.strictEqual(question?.threadId, advising.advisorThreadId);

          yield* answerOwner(world, advising.advisorThreadId, "q-advisor");
          yield* scheduler.drain;
          const resumed = yield* getItem(created.itemId);
          assert.strictEqual(resumed.status, "working");
          assert.strictEqual(resumed.advisorThreadId, advising.advisorThreadId);
          assert.strictEqual(resumed.advisorPromptMessageId, advising.advisorPromptMessageId);
        }).pipe(Effect.provide(makeLayer(world)));
      },
    );

    it.effect(
      "keeps a Reviewer's question in the reviewing lane with its review running and grades the same round when answered",
      () => {
        const world = newWorld();
        return Effect.gen(function* () {
          const boards = yield* setUp;
          const scheduler = yield* VibeScheduler;
          const store = yield* VibeStore;
          yield* boards.updateBoard({ projectId, maxConcurrentAgents: 1 });
          const item = yield* startItem(world, "Reviewer asks");
          const review = yield* handInAndOpenReview(world, item.itemId);
          const queued = yield* boards.createItem({
            projectId,
            title: "Queued behind the review",
            description: "## Acceptance\n- [inspection] Inspect change",
          });
          yield* askOwner(world, review.reviewerThreadId, "q-review", "Is staging in scope?");
          yield* TestClock.adjust(LONG_WAIT);
          yield* scheduler.drain;
          yield* scheduler.drain;
          const waiting = yield* getItem(item.itemId);
          assert.strictEqual(waiting.status, "reviewing");
          assert.isNull(waiting.attention);
          assert.strictEqual(waiting.activeReviewId, review.reviewId);
          assert.strictEqual(
            Option.getOrThrow(yield* store.getReview(review.reviewId)).status,
            "running",
          );
          assert.strictEqual((yield* getItem(queued.itemId)).status, "queued");
          const [question] = yield* openQuestionsOf(item.itemId);
          assert.strictEqual(question?.role, "reviewer");
          // "in scope" is a scope choice the brief does not settle: it waits for the owner.
          assert.strictEqual(question?.ownerReason, "owner-decision");

          yield* answerOwner(world, review.reviewerThreadId, "q-review");
          yield* gradeAndSettle(world, review, passingGrades);
          const graded = Option.getOrThrow(yield* store.getReview(review.reviewId));
          assert.lengthOf(graded.grades, passingGrades.length);
          assert.strictEqual((yield* getItem(item.itemId)).reviewRound, waiting.reviewRound);
        }).pipe(Effect.provide(makeLayer(world)));
      },
    );

    /** Flags the chat as waiting on the owner, as the projection does while a card is open. */
    const flagWaiting = (threadId: ThreadId, count: number) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const now = DateTime.formatIso(yield* DateTime.now);
        yield* sql`
          INSERT INTO projection_threads
            (thread_id, project_id, title, created_at, updated_at, runtime_mode, interaction_mode,
             is_side_chat, pending_approval_count, pending_user_input_count)
          VALUES (${threadId}, ${projectId}, 'Reviewer', ${now}, ${now}, 'full-access', 'agent', 1,
            0, ${count})
          ON CONFLICT(thread_id) DO UPDATE SET pending_user_input_count = ${count}
        `;
      });
    /** The Reviewer's turn as the chat shows it now, for a turn that is still going or just ended. */
    const reviewerTurn = (
      world: World,
      review: VibeReviewRecord,
      state: "running" | "interrupted",
    ) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const turnId = TurnId.make(`turn-${review.promptMessageId}`);
        const requestedAt = review.promptDispatchedAt ?? review.createdAt;
        yield* sql`
          INSERT INTO projection_turns
            (thread_id, turn_id, pending_message_id, state, requested_at, checkpoint_files_json)
          VALUES (${review.reviewerThreadId}, ${turnId}, ${review.promptMessageId}, ${state},
            ${requestedAt}, '[]')
          ON CONFLICT DO UPDATE SET state = ${state}
        `;
        const shell = world.shells.get(review.reviewerThreadId)!;
        world.shells.set(review.reviewerThreadId, {
          ...shell,
          latestTurn: { turnId, state, requestedAt } as never,
          session: {
            threadId: review.reviewerThreadId,
            status: state === "running" ? "running" : "ready",
            providerName: "mock",
            runtimeMode: "full-access",
            activeTurnId: state === "running" ? turnId : null,
            lastError: null,
            updatedAt: DateTime.formatIso(yield* DateTime.now),
          } as never,
        });
        return turnId;
      });
    const submitGrades = (review: VibeReviewRecord, grades: ReadonlyArray<VibeDisciplineGrade>) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        yield* boards.submitReview({
          threadId: review.reviewerThreadId,
          grades,
          evidence: yield* passingEvidence(review.reviewerThreadId),
          summary: "Reviewed.",
        });
        yield* TestClock.adjust(Duration.seconds(1));
      });
    /** What `ask_user_question` leaves behind: an open card in a chat whose turn it ended. */
    const askAndStop = (world: World, review: VibeReviewRecord, requestId: string) =>
      Effect.gen(function* () {
        yield* askOwner(world, review.reviewerThreadId, requestId, "Rename the old board too?");
        yield* flagWaiting(review.reviewerThreadId, 1);
        yield* reviewerTurn(world, review, "interrupted");
      });
    const movedOnNotes = (itemId: VibeItemId) =>
      Effect.gen(function* () {
        const notes = yield* (yield* VibeStore).listItemNotes(itemId, 50);
        return notes.filter(({ text }) => text.includes("isn't waiting for it"));
      });
    const cardCommands = (world: World, threadId: ThreadId) =>
      world.commands.flatMap((command) => {
        if (command.type === "thread.turn.interrupt" && command.threadId === threadId)
          return ["interrupt"];
        if (command.type !== "thread.activity.append" || command.threadId !== threadId) return [];
        const { kind, payload } = command.activity;
        return kind.startsWith("user-input.")
          ? [`${kind} ${(payload as { requestId: string }).requestId}`]
          : [];
      });

    it.effect.each([{ reuseChats: true }, { reuseChats: false }])(
      "sends a passed ticket on to release while the question its Reviewer asked after grading stays open (reuseChats=$reuseChats)",
      ({ reuseChats }) =>
        withReviewerEditRepo((world) =>
          Effect.gen(function* () {
            const boards = yield* setUp;
            const scheduler = yield* VibeScheduler;
            const store = yield* VibeStore;
            yield* boards.updateBoard({
              projectId,
              maxConcurrentAgents: 1,
              releaseApproval: "manual",
              reuseChats,
            });
            const item = yield* startItem(world, "Passed with a question");
            const review = yield* handInAndOpenReview(world, item.itemId);
            const queued = yield* boards.createItem({
              projectId,
              title: "Next in line",
              description: "## Acceptance\n- [inspection] Inspect change",
            });
            yield* submitGrades(review, passingGrades);
            yield* askAndStop(world, review, "user-question:after-grades");
            assert.isNotNull(world.shells.get(review.reviewerThreadId)!.worktreePath);
            yield* drainSettled;

            const passed = yield* getItem(item.itemId);
            assert.strictEqual(passed.status, "ready-to-release");
            const closed = Option.getOrThrow(yield* store.getReview(review.reviewId));
            assert.strictEqual(closed.status, "passed");
            assert.isString(closed.questionLeftOpenAt);
            // Saved with the criteria it was asked about, whatever the brief says later.
            const sql = yield* SqlClient.SqlClient;
            const saved = yield* sql`SELECT request_id AS id FROM vibe_item_decisions`;
            assert.deepEqual(
              saved.map(({ id }) => id),
              ["user-question:after-grades"],
            );

            // The slot is free: the next ticket starts while the card is still open.
            yield* scheduler.drain;
            yield* scheduler.drain;
            assert.strictEqual((yield* getItem(queued.itemId)).status, "working");

            // The card is still there, on its ticket, and says it holds nothing up.
            yield* TestClock.adjust(LONG_WAIT);
            yield* scheduler.drain;
            const [question, ...others] = yield* openQuestionsOf(item.itemId);
            assert.lengthOf(others, 0);
            assert.strictEqual(question?.requestId, "user-question:after-grades");
            assert.strictEqual(question?.threadId, review.reviewerThreadId);
            assert.strictEqual(question?.askedAfterReviewRound, 1);
            assert.lengthOf(yield* movedOnNotes(item.itemId), 1);
            assert.deepEqual(cardCommands(world, review.reviewerThreadId), []);
            // Answering starts a turn in this chat, so it cannot point at the deleted checkout.
            const cleared = world.commands.filter(
              (command) =>
                command.type === "thread.meta.update" &&
                command.threadId === review.reviewerThreadId &&
                command.worktreePath === null,
            );
            assert.lengthOf(cleared, 1);

            // Finishing the ticket does not dismiss the card either.
            const now = DateTime.formatIso(yield* DateTime.now);
            yield* store.saveItem({
              ...(yield* getItem(item.itemId)),
              status: "done",
              completedAt: now,
              updatedAt: now,
            });
            yield* scheduler.drain;
            assert.deepEqual(cardCommands(world, review.reviewerThreadId), []);
            assert.strictEqual(
              (yield* openQuestionsOf(item.itemId))[0]?.requestId,
              "user-question:after-grades",
            );

            yield* answerOwner(world, review.reviewerThreadId, "user-question:after-grades");
            yield* flagWaiting(review.reviewerThreadId, 0);
            assert.lengthOf(yield* openQuestionsOf(item.itemId), 0);
          }),
        ),
    );

    it.effect(
      "sends a failed ticket back to its Builder, keeping the Reviewer's own question card, and reviews the next round in a new chat",
      () => {
        const world = newWorld();
        return Effect.gen(function* () {
          const boards = yield* setUp;
          const scheduler = yield* VibeScheduler;
          const store = yield* VibeStore;
          const item = yield* startItem(world, "Failed with a question");
          const first = yield* handInAndOpenReview(world, item.itemId);
          const chat = first.reviewerThreadId;
          yield* submitGrades(first, failingGrades);
          // The provider's own question tool keeps the turn running until it is answered.
          const turnId = yield* reviewerTurn(world, first, "running");
          yield* askOwner(world, chat, "native-1", "Rename the old board too?");
          yield* flagWaiting(chat, 1);
          yield* scheduler.drain;
          assert.deepEqual(cardCommands(world, chat), []);
          yield* TestClock.adjust(Duration.millis(VIBE_PARKED_QUESTION_QUIET_MS));
          yield* scheduler.drain;
          const kept = "user-question:kept:native-1";
          const steps = [
            `user-input.requested ${kept}`,
            "interrupt",
            "user-input.resolved native-1",
          ];
          assert.deepEqual(cardCommands(world, chat), steps);
          const interrupt = world.commands.find(
            (command) => command.type === "thread.turn.interrupt",
          );
          assert.strictEqual(interrupt?.turnId, turnId);
          assert.strictEqual((yield* getItem(item.itemId)).status, "reviewing");

          yield* answerOwner(world, chat, "native-1");
          yield* askAndStop(world, first, kept);
          yield* drainSettled;
          assert.deepEqual(cardCommands(world, chat), steps, "the card moves once");
          const back = yield* getItem(item.itemId);
          assert.strictEqual(back.status, "working");
          assert.lengthOf(yield* movedOnNotes(item.itemId), 1);
          yield* scheduler.drain;
          const revision = lastTurnStart(world);
          assert.strictEqual(revision.threadId, item.workerThreadId);
          assert.include(revision.message.text, "The save button has no label (page.tsx:40).");

          // Steering now means the Builder, not the chat with the old question.
          const steered = yield* boards.steerItem({
            itemId: item.itemId,
            message: "Label every button.",
          });
          assert.notStrictEqual(steered.threadId, chat);

          const second = yield* handInAndOpenReview(world, item.itemId);
          assert.strictEqual(second.round, 2);
          assert.notStrictEqual(second.reviewerThreadId, chat);
          assert.strictEqual(
            world.shells.get(second.reviewerThreadId)?.title,
            "Review 2: Failed with a question",
          );
          const prompt = lastTurnStart(world);
          assert.strictEqual(prompt.threadId, second.reviewerThreadId);
          assert.include(prompt.message.text, "Act as an independent reviewer");
          assert.include(
            prompt.message.text,
            'Keep the locked discipline list from Round 1 ("Programming", "Accessibility")',
          );
          assert.notInclude(prompt.message.text, "Choose the disciplines to grade yourself");

          // The old question holds nothing in round 2 and does not pass for one of its own.
          const [question, ...others] = yield* openQuestionsOf(item.itemId);
          assert.lengthOf(others, 0);
          assert.strictEqual(question?.threadId, chat);
          assert.strictEqual(question?.askedAfterReviewRound, 1);
          yield* gradeAndSettle(world, second, failingGrades);
          assert.strictEqual((yield* getItem(item.itemId)).status, "working");
          assert.lengthOf(yield* movedOnNotes(item.itemId), 1);

          // Round 3 continues in the chat round 2 opened.
          yield* scheduler.drain;
          const third = yield* handInAndOpenReview(world, item.itemId);
          assert.strictEqual(third.round, 3);
          assert.strictEqual(third.reviewerThreadId, second.reviewerThreadId);
          assert.isNull(
            Option.getOrThrow(yield* store.getReview(third.reviewId)).questionLeftOpenAt ?? null,
          );
        }).pipe(Effect.provide(makeLayer(world)));
      },
    );

    it.effect.each([
      { card: "an ordinary question", requestId: "user-question:before", before: true },
      { card: "a person-only question", requestId: "user-question:person-only:1", before: true },
      { card: "a sign-in request", requestId: "credential-request:after", before: false },
      { card: "an action approval", requestId: "action-approval:after", before: false },
    ])("keeps holding a graded review for $card (asked before grading: $before)", (asked) => {
      const world = newWorld();
      return Effect.gen(function* () {
        yield* setUp;
        const scheduler = yield* VibeScheduler;
        const store = yield* VibeStore;
        const item = yield* startItem(world, "Still waiting");
        const review = yield* handInAndOpenReview(world, item.itemId);
        if (asked.before) {
          yield* askOwner(world, review.reviewerThreadId, asked.requestId);
          yield* TestClock.adjust(Duration.seconds(1));
        }
        yield* submitGrades(review, failingGrades);
        if (!asked.before) yield* askOwner(world, review.reviewerThreadId, asked.requestId);
        yield* flagWaiting(review.reviewerThreadId, 1);
        yield* reviewerTurn(world, review, "interrupted");
        yield* drainSettled;
        yield* TestClock.adjust(LONG_WAIT);
        yield* scheduler.drain;
        assert.strictEqual((yield* getItem(item.itemId)).status, "reviewing");
        const held = Option.getOrThrow(yield* store.getReview(review.reviewId));
        assert.strictEqual(held.status, "running");
        assert.isNull(held.questionLeftOpenAt ?? null);

        yield* answerOwner(world, review.reviewerThreadId, asked.requestId);
        yield* flagWaiting(review.reviewerThreadId, 0);
        yield* drainSettled;
        assert.strictEqual((yield* getItem(item.itemId)).status, "working");
      }).pipe(Effect.provide(makeLayer(world)));
    });

    it.effect.each([
      { doing: "working with no card open", requestId: null, tool: null },
      { doing: "working beside a card", requestId: "user-question:beside", tool: null },
      { doing: "calling tools after its own card", requestId: "native-2", tool: "after" },
      { doing: "thinking after its own card", requestId: "native-9", tool: "thinking" },
      // Providers record a running command, and the question itself, differently or not at all.
      { doing: "running a command (Claude)", requestId: "native-3", tool: "command+question" },
      { doing: "running a command (Codex)", requestId: "native-6", tool: "command" },
      { doing: "running a command (ACP)", requestId: "native-7", tool: "updated-command" },
      { doing: "running a background task", requestId: "native-5", tool: "background" },
    ] as const)("waits for a graded Reviewer that is still $doing", ({ requestId, tool }) => {
      const world = newWorld();
      return Effect.gen(function* () {
        yield* setUp;
        const scheduler = yield* VibeScheduler;
        const sql = yield* SqlClient.SqlClient;
        const item = yield* startItem(world, "Reviewer still running");
        const review = yield* handInAndOpenReview(world, item.itemId);
        yield* submitGrades(review, failingGrades);
        const turnId = yield* reviewerTurn(world, review, "running");
        const toolRow = (id: string, kind = "tool.started", payload = {}) =>
          Effect.gen(function* () {
            const now = DateTime.formatIso(yield* DateTime.now);
            yield* sql`
              INSERT INTO projection_thread_activities
                (activity_id, thread_id, turn_id, tone, kind, summary, payload_json, created_at)
              VALUES (${id}, ${review.reviewerThreadId}, ${turnId}, 'tool', ${kind},
                'Tool call', ${encodeJson(payload)}, ${now})
            `;
          });
        if (tool === "background") {
          const at = DateTime.formatIso(yield* DateTime.now);
          const shell = world.shells.get(review.reviewerThreadId)!;
          world.shells.set(review.reviewerThreadId, {
            ...shell,
            backgroundTasks: { count: 1, startedAt: at, lastActivityAt: at },
          });
        }
        const command = { itemType: "command_execution" };
        if (tool === "command" || tool === "command+question")
          yield* toolRow("tool-command", "tool.started", command);
        if (tool === "command+question")
          yield* toolRow("tool-question", "tool.started", { itemType: "dynamic_tool_call" });
        if (tool === "updated-command")
          yield* toolRow("tool-command", "tool.updated", { ...command, status: "inProgress" });
        if (requestId !== null) {
          yield* askOwner(world, review.reviewerThreadId, requestId);
          yield* flagWaiting(review.reviewerThreadId, 1);
        }
        if (tool === "after" || tool === "thinking") {
          yield* TestClock.adjust(Duration.seconds(2));
          yield* toolRow("later", tool === "after" ? "tool.started" : "reasoning.updated");
        }
        yield* scheduler.drain;
        // Commands are only told by the silence, so stop just short of it. The rest never go.
        const timed = tool !== null && tool !== "background";
        yield* TestClock.adjust(
          Duration.millis(VIBE_PARKED_QUESTION_QUIET_MS - (timed ? 1_000 : 0)),
        );
        yield* scheduler.drain;
        assert.strictEqual((yield* getItem(item.itemId)).status, "reviewing");
        assert.deepEqual(cardCommands(world, review.reviewerThreadId), []);
        assert.lengthOf(yield* movedOnNotes(item.itemId), 0);
      }).pipe(Effect.provide(makeLayer(world)));
    });

    it.effect("lets a provider's card go once the work beside it has gone quiet", () => {
      const world = newWorld();
      return Effect.gen(function* () {
        yield* setUp;
        const scheduler = yield* VibeScheduler;
        const sql = yield* SqlClient.SqlClient;
        const item = yield* startItem(world, "Command ends after the card");
        const review = yield* handInAndOpenReview(world, item.itemId);
        yield* submitGrades(review, failingGrades);
        const turnId = yield* reviewerTurn(world, review, "running");
        yield* askOwner(world, review.reviewerThreadId, "native-8");
        yield* flagWaiting(review.reviewerThreadId, 1);
        yield* TestClock.adjust(Duration.minutes(5));
        const endedAt = DateTime.formatIso(yield* DateTime.now);
        yield* sql`
          INSERT INTO projection_thread_activities
            (activity_id, thread_id, turn_id, tone, kind, summary, payload_json, created_at)
          VALUES ('tool-ended', ${review.reviewerThreadId}, ${turnId}, 'tool', 'tool.completed',
            'Command run', '{}', ${endedAt})
        `;
        // Quiet long enough since the card, but not since the command.
        yield* TestClock.adjust(Duration.millis(VIBE_PARKED_QUESTION_QUIET_MS - 1_000));
        yield* scheduler.drain;
        assert.deepEqual(cardCommands(world, review.reviewerThreadId), []);
        yield* TestClock.adjust(Duration.seconds(1));
        const trace = yield* recordTraces(world);
        yield* trace.traced(scheduler.drain);
        assert.deepEqual(cardCommands(world, review.reviewerThreadId), [
          "user-input.requested user-question:kept:native-8",
          "interrupt",
          "user-input.resolved native-8",
        ]);
        assert.include(
          trace.records
            .filter((record) => record.attributes[POLL_CHANGED_ATTRIBUTE] === true)
            .map((record) => record.name),
          "vibe.keepProviderQuestion",
        );
      }).pipe(Effect.provide(makeLayer(world)));
    });

    it.effect("leaves a provider's card alone once its answer was sent", () => {
      const world = newWorld();
      return Effect.gen(function* () {
        yield* setUp;
        const scheduler = yield* VibeScheduler;
        const sql = yield* SqlClient.SqlClient;
        const item = yield* startItem(world, "Answer on its way");
        const review = yield* handInAndOpenReview(world, item.itemId);
        yield* submitGrades(review, failingGrades);
        yield* reviewerTurn(world, review, "running");
        yield* askOwner(world, review.reviewerThreadId, "native-4");
        yield* flagWaiting(review.reviewerThreadId, 1);
        yield* sql`
          INSERT INTO orchestration_events
            (event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
             command_id, actor_kind, payload_json, metadata_json)
          VALUES ('answer-sent', 'thread', ${review.reviewerThreadId}, 1,
            'thread.user-input-response-requested', ${review.createdAt}, 'answer-command', 'client',
            ${encodeJson({ threadId: review.reviewerThreadId, requestId: "native-4", answers: {} })},
            '{}')
        `;
        yield* TestClock.adjust(LONG_WAIT);
        yield* scheduler.drain;
        assert.deepEqual(cardCommands(world, review.reviewerThreadId), []);
      }).pipe(Effect.provide(makeLayer(world)));
    });

    it.effect(
      "routes Steer to a Reviewer waiting on a question instead of abandoning its review",
      () => {
        const world = newWorld();
        return Effect.gen(function* () {
          const boards = yield* setUp;
          const store = yield* VibeStore;
          const item = yield* startItem(world, "Steer the asking reviewer");
          const review = yield* handInAndOpenReview(world, item.itemId);
          yield* askOwner(world, review.reviewerThreadId, "user-question:rev-steer");
          const steered = yield* boards.steerItem({
            itemId: item.itemId,
            message: "Yes, staging is in scope.",
          });
          assert.strictEqual(steered.delivery, "thread");
          assert.strictEqual(steered.threadId, review.reviewerThreadId);
          assert.strictEqual(steered.item.status, "reviewing");
          assert.strictEqual(
            Option.getOrThrow(yield* store.getReview(review.reviewId)).status,
            "running",
          );
        }).pipe(Effect.provide(makeLayer(world)));
      },
    );

    it.effect(
      "never reports a Builder that ended its turn on an open card as having stopped without handing in",
      () => {
        const world = newWorld();
        return Effect.gen(function* () {
          yield* setUp;
          const scheduler = yield* VibeScheduler;
          const item = yield* startItem(world, "Ask, then stop");
          yield* askOwner(world, item.workerThreadId!, "q-stop");
          yield* settleTurn(world, {
            threadId: item.workerThreadId!,
            messageId: item.promptMessageId!,
            state: "completed",
            reply: "Waiting for the owner.\n\nAGENT_STOP",
          });
          yield* drainSettled;
          yield* TestClock.adjust(Duration.millis(VIBE_NO_SUBMIT_GRACE_MS + 1));
          yield* scheduler.drain;
          yield* TestClock.adjust(LONG_WAIT);
          yield* scheduler.drain;
          const waiting = yield* getItem(item.itemId);
          assert.strictEqual(waiting.status, "working");
          assert.isNull(waiting.attention);
          assert.isNull(waiting.activeReviewId);
        }).pipe(Effect.provide(makeLayer(world)));
      },
    );

    it.effect("shows a sign-in card on the board as one to answer in the chat", () => {
      const world = newWorld();
      return Effect.gen(function* () {
        yield* setUp;
        const scheduler = yield* VibeScheduler;
        const item = yield* startItem(world, "Sign-in card");
        yield* runningTurn(world, item);
        // A sign-in request: open, but it carries no questions.
        const sql = yield* SqlClient.SqlClient;
        const now = DateTime.formatIso(yield* DateTime.now);
        yield* sql`
          INSERT INTO projection_thread_activities
            (activity_id, thread_id, turn_id, tone, kind, summary, payload_json, created_at,
             user_input_request_id)
          VALUES ('ask-sign-in', ${item.workerThreadId!}, NULL, 'approval', 'user-input.requested',
            'Sign in', ${encodeJson({ requestId: "credential:1", credentialRequest: { kind: "person" } })},
            ${now}, 'credential:1')
        `;
        const shell = world.shells.get(item.workerThreadId!)!;
        world.shells.set(item.workerThreadId!, { ...shell, hasPendingUserInput: true });
        yield* TestClock.adjust(LONG_WAIT);
        yield* scheduler.drain;
        assert.strictEqual((yield* getItem(item.itemId)).status, "working");
        const [question] = yield* openQuestionsOf(item.itemId);
        assert.strictEqual(question?.requestId, "credential:1");
        assert.isTrue(question?.answerInChat);
        assert.strictEqual(question?.waitingOn, "owner");
        assert.strictEqual(question?.ownerReason, "unsupported");
      }).pipe(Effect.provide(makeLayer(world)));
    });

    const recordHumanReply = (threadId: ThreadId, messageId: string, text: string) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const now = DateTime.formatIso(yield* DateTime.now);
        yield* sql`
          INSERT INTO projection_thread_messages
            (message_id, thread_id, turn_id, role, text, is_streaming, created_at, updated_at, input_origin)
          VALUES (${messageId}, ${threadId}, NULL, 'user', ${text}, 0, ${now}, ${now}, NULL)
        `;
      });

    it.effect(
      "treats a direct Builder chat reply as the answer even if hasPendingUserInput lags, and progresses into review once the follow-up turn finishes",
      () => {
        const world = newWorld();
        return Effect.gen(function* () {
          yield* setUp;
          const scheduler = yield* VibeScheduler;
          const item = yield* startItem(world, "Reply directly in Builder chat");
          const threadId = item.workerThreadId!;
          yield* askOwner(world, threadId, "user-question:chat-reply-1", "Ship with option A?");
          yield* settleTurn(world, {
            threadId,
            messageId: item.promptMessageId!,
            state: "completed",
            reply: "Waiting for your decision.",
          });
          yield* TestClock.adjust(LONG_WAIT);
          yield* scheduler.drain;
          assert.strictEqual((yield* getItem(item.itemId)).status, "working");

          // User replies directly in the Builder chat while hasPendingUserInput is still true.
          yield* TestClock.adjust(Duration.seconds(1));
          const replyMessageId = "user-reply-option-a";
          yield* recordHumanReply(threadId, replyMessageId, "Yes, ship with option A.");
          const trace = yield* recordTraces(world);
          yield* trace.traced(scheduler.drain);
          // The scheduler resolves the superseded card so it cannot hold the chat.
          const resolvedCmd = world.commands.find(
            (command) =>
              command.type === "thread.activity.append" &&
              command.threadId === threadId &&
              command.activity.kind === "user-input.resolved" &&
              (command.activity.payload as Record<string, unknown>)?.requestId ===
                "user-question:chat-reply-1",
          );
          assert.ok(resolvedCmd, "expected stale question card to be resolved");
          // Closing a card changes nothing on the item, but the pass is still written.
          assert.sameMembers(
            trace.records
              .filter((record) => record.attributes[POLL_CHANGED_ATTRIBUTE] === true)
              .map((record) => record.name),
            ["VibeScheduler.stepItem", "VibeScheduler.drain"],
          );
          yield* inspectBuilder(threadId);

          yield* settleTurn(world, {
            threadId,
            messageId: replyMessageId,
            state: "completed",
            reply: "Implemented option A and verified.\n\nAGENT_STOP",
          });
          yield* TestClock.adjust(Duration.millis(50));
          yield* answerOwner(world, threadId, "user-question:chat-reply-1");
          yield* drainSettled;
          yield* scheduler.drain;
          const reviewing = yield* getItem(item.itemId);
          assert.strictEqual(reviewing.status, "reviewing");
          assert.ok(reviewing.activeReviewId);
          assert.strictEqual(reviewing.submittedSummary, "Implemented option A and verified.");
        }).pipe(Effect.provide(makeLayer(world)));
      },
    );

    it.effect(
      "keeps a question for the person only on the board until its card is answered",
      () => {
        const world = newWorld();
        return Effect.gen(function* () {
          yield* setUp;
          const scheduler = yield* VibeScheduler;
          const { itemId, workerThreadId } = yield* startItem(world, "Only the owner may say");
          const threadId = workerThreadId!;
          const requestId = `${PERSON_ONLY_QUESTION_REQUEST_ID_PREFIX}1`;
          yield* askOwner(world, threadId, requestId, "Which name should the button have?");
          yield* TestClock.adjust(LONG_WAIT);
          // The owner's own chat reply closes the card in the reactor. One still
          // open here was followed by something else, such as a Resume.
          yield* recordHumanReply(threadId, "resume-after-question", "Continue.");
          yield* scheduler.drain;
          const [question] = yield* openQuestionsOf(itemId);
          assert.strictEqual(question?.requestId, requestId);
          assert.strictEqual(question?.waitingOn, "owner");
          assert.strictEqual(question?.ownerReason, "owner-decision");
          assert.isUndefined(question?.answerInChat);
          yield* answerOwner(world, threadId, requestId);
          assert.lengthOf(yield* openQuestionsOf(itemId), 0);
        }).pipe(Effect.provide(makeLayer(world)));
      },
    );

    it.effect(
      "advances to review when the Builder already resumed and completed its answer turn before the scheduler drains",
      () => {
        const world = newWorld();
        return Effect.gen(function* () {
          yield* setUp;
          const scheduler = yield* VibeScheduler;
          const item = yield* startItem(world, "Fast answer and finish");
          const threadId = item.workerThreadId!;
          yield* askOwner(world, threadId, "user-question:fast-1", "Confirm API shape?");
          yield* settleTurn(world, {
            threadId,
            messageId: item.promptMessageId!,
            state: "completed",
            reply: "Asked the owner about API shape.",
          });
          yield* scheduler.drain;
          assert.strictEqual((yield* getItem(item.itemId)).status, "working");

          // A structured answer (from the chat or the board) closes the card AND the
          // Builder completes its follow-up turn before the scheduler drains again.
          yield* TestClock.adjust(Duration.seconds(1));
          yield* inspectBuilder(threadId);
          yield* answerOwner(world, threadId, "user-question:fast-1");
          yield* settleTurn(world, {
            threadId,
            messageId: "user-question-response:user-question:fast-1",
            state: "completed",
            reply: "Updated API shape per owner answer.\n\nAGENT_STOP",
          });

          yield* drainSettled;
          yield* scheduler.drain;
          const reviewing = yield* getItem(item.itemId);
          assert.strictEqual(reviewing.status, "reviewing");
          assert.isNull(reviewing.attention);
          assert.strictEqual(reviewing.submittedSummary, "Updated API shape per owner answer.");
        }).pipe(Effect.provide(makeLayer(world)));
      },
    );

    // Rows an earlier version parked under Needs you on a question move back to
    // their lane, whatever else holds the board.
    const LEGACY_AT = "2026-12-01T00:00:00.000Z";
    const legacyParkedBuilder = (itemId: VibeItemId) =>
      Effect.gen(function* () {
        const store = yield* VibeStore;
        const parked: VibeItemRecord = {
          ...(yield* getItem(itemId)),
          status: "needs-you",
          attention: {
            kind: "owner-question",
            message:
              'The Builder asked: "Accept the item as it is?" Answer it in the Builder chat.',
            at: LEGACY_AT,
          },
        };
        yield* store.saveItem(parked);
        return parked;
      });
    const legacyParkedReview = (world: World, title: string, requestId: string) =>
      Effect.gen(function* () {
        const store = yield* VibeStore;
        const item = yield* startItem(world, title);
        const review = yield* handInAndOpenReview(world, item.itemId);
        yield* askOwner(world, review.reviewerThreadId, requestId);
        // The Reviewer's turn is still running, holding the card.
        const shell = world.shells.get(review.reviewerThreadId)!;
        world.shells.set(review.reviewerThreadId, {
          ...shell,
          session: {
            threadId: review.reviewerThreadId,
            status: "running",
            providerName: "mock",
            runtimeMode: "full-access",
            activeTurnId: TurnId.make(`turn-${requestId}`),
            lastError: null,
            updatedAt: shell.updatedAt,
          } as never,
        });
        yield* store.saveReview({
          ...Option.getOrThrow(yield* store.getReview(review.reviewId)),
          status: "paused",
        });
        const parked: VibeItemRecord = {
          ...(yield* getItem(item.itemId)),
          status: "needs-you",
          attention: {
            kind: "owner-question",
            message:
              'The Reviewer asked: "Accept the item as it is?" Answer it in the Reviewer chat.',
            at: LEGACY_AT,
          },
        };
        yield* store.saveItem(parked);
        return { item: parked, review };
      });
    const interrupted = (world: World, threadId: ThreadId) =>
      world.commands.some(
        (command) => command.type === "thread.turn.interrupt" && command.threadId === threadId,
      );

    it.effect(
      "moves a legacy Builder question out of Needs you back to working while the card is still open",
      () => {
        const world = newWorld();
        return Effect.gen(function* () {
          yield* setUp;
          const scheduler = yield* VibeScheduler;
          const item = yield* startItem(world, "Legacy builder question");
          yield* runningTurn(world, item);
          yield* askOwner(world, item.workerThreadId!, "q-legacy");
          yield* legacyParkedBuilder(item.itemId);
          yield* scheduler.drain;
          const back = yield* getItem(item.itemId);
          assert.strictEqual(back.status, "working");
          assert.isNull(back.attention);
          assert.strictEqual(back.promptMessageId, item.promptMessageId);
          const [question] = yield* openQuestionsOf(item.itemId);
          assert.strictEqual(question?.requestId, "q-legacy");
        }).pipe(Effect.provide(makeLayer(world)));
      },
    );

    it.effect(
      "reopens a legacy parked review in the reviewing lane while its question is still open",
      () => {
        const world = newWorld();
        return Effect.gen(function* () {
          yield* setUp;
          const scheduler = yield* VibeScheduler;
          const store = yield* VibeStore;
          const { item, review } = yield* legacyParkedReview(world, "Legacy review", "q-lr");
          yield* scheduler.drain;
          const back = yield* getItem(item.itemId);
          assert.strictEqual(back.status, "reviewing");
          assert.isNull(back.attention);
          assert.strictEqual(back.activeReviewId, review.reviewId);
          assert.strictEqual(
            Option.getOrThrow(yield* store.getReview(review.reviewId)).status,
            "running",
          );
          const [question] = yield* openQuestionsOf(item.itemId);
          assert.strictEqual(question?.role, "reviewer");
        }).pipe(Effect.provide(makeLayer(world)));
      },
    );

    it.effect("stops a Reviewer on a legacy parked question when the item is accepted", () => {
      const world = newWorld();
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const store = yield* VibeStore;
        const { item, review } = yield* legacyParkedReview(world, "Accept while asking", "q-a");
        assert.isFalse(interrupted(world, review.reviewerThreadId));
        yield* boards.acceptItem({ itemId: item.itemId });
        assert.isTrue(interrupted(world, review.reviewerThreadId));
        assert.strictEqual(
          Option.getOrThrow(yield* store.getReview(review.reviewId)).status,
          "invalid",
        );
      }).pipe(Effect.provide(makeLayer(world)));
    });

    it.effect("stops the chats of an item on a legacy parked question when it is deleted", () => {
      const world = newWorld();
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const { item, review } = yield* legacyParkedReview(world, "Delete while asking", "q-d");
        yield* boards.deleteItem(item.itemId);
        assert.isTrue(interrupted(world, review.reviewerThreadId));
        assert.isTrue(interrupted(world, item.workerThreadId!));
      }).pipe(Effect.provide(makeLayer(world)));
    });

    it.effect(
      "keeps a legacy parked review closed to grades while its question is still open",
      () => {
        const world = newWorld();
        return Effect.gen(function* () {
          const boards = yield* setUp;
          const { review } = yield* legacyParkedReview(world, "Submit too soon", "q-s");
          const refused = yield* boards
            .submitReview({
              threadId: review.reviewerThreadId,
              grades: passingGrades,
              evidence: yield* passingEvidence(review.reviewerThreadId),
              summary: "Reviewed.",
            })
            .pipe(Effect.flip);
          assert.include(refused.message, "still open");
        }).pipe(Effect.provide(makeLayer(world)));
      },
    );

    it.effect(
      "accepts grades a Reviewer submits on a legacy parked review once its question is answered",
      () => {
        const world = newWorld();
        return Effect.gen(function* () {
          const boards = yield* setUp;
          const store = yield* VibeStore;
          const { item, review } = yield* legacyParkedReview(world, "Reviewer answers fast", "q-f");
          // The owner answers and the Reviewer submits before the next poll.
          yield* answerOwner(world, review.reviewerThreadId, "q-f");
          yield* boards.submitReview({
            threadId: review.reviewerThreadId,
            grades: passingGrades,
            evidence: yield* passingEvidence(review.reviewerThreadId),
            summary: "Reviewed.",
          });
          const after = yield* getItem(item.itemId);
          assert.strictEqual(after.status, "reviewing");
          assert.isNull(after.attention);
          const graded = Option.getOrThrow(yield* store.getReview(review.reviewId));
          assert.lengthOf(graded.grades, passingGrades.length);
        }).pipe(Effect.provide(makeLayer(world)));
      },
    );
  });

  it.effect(
    "reconciles answered owner questions and accepts vibe_submit_work even while another item holds mergePriority",
    () => {
      const world = newWorld();
      const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-owner-q-priority-"));
      const repo = NodePath.join(scratch, "repo");
      makeRepository(repo);
      world.workspaceRoot = repo;
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        const store = yield* VibeStore;
        yield* boards.updateBoard({ projectId, maxConcurrentAgents: 2 });

        const priorityBlocker = yield* startItem(world, "Priority merge blocker");
        const askingItem = yield* startItem(world, "Item paused on owner question");
        const blockerRecord = yield* getItem(priorityBlocker.itemId);
        yield* store.saveItem({ ...blockerRecord, mergePriority: true });

        // Pause askingItem on an owner question while priorityBlocker owns the activation gate.
        const askingRecord = yield* getItem(askingItem.itemId);
        yield* store.saveItem({
          ...askingRecord,
          status: "needs-you",
          attention: {
            kind: "owner-question",
            message: "Waiting for your answer to a question in the Builder chat.",
            at: "2026-12-14T18:01:25.000Z",
          },
        });

        // 1. Calling vibe_submit_work right after the owner answers must succeed even before
        //    reconcileNeedsYou runs and while priorityBlocker holds mergePriority.
        yield* submitInspected({
          threadId: askingItem.workerThreadId!,
          summary: "Owner approved proceeding as-is.",
        });
        const afterSubmit = yield* getItem(askingItem.itemId);
        assert.strictEqual(afterSubmit.status, "working");
        assert.strictEqual(afterSubmit.attention, null);
        assert.strictEqual(afterSubmit.submittedSummary, "Owner approved proceeding as-is.");

        // 2. If the owner answers and the Builder has not yet submitted, reconcileNeedsYou
        //    must still clear owner-question back to working despite priorityBlocker.
        yield* store.saveItem({
          ...afterSubmit,
          status: "needs-you",
          submittedSummary: null,
          submittedAt: null,
          attention: {
            kind: "owner-question",
            message: "Waiting for your answer to a question in the Builder chat.",
            at: "2026-12-14T18:02:00.000Z",
          },
        });
        const turnId = TurnId.make("turn-q-priority");
        const sql = yield* SqlClient.SqlClient;
        const now = DateTime.formatIso(yield* DateTime.now);
        yield* sql`
          INSERT INTO projection_turns
            (thread_id, turn_id, pending_message_id, state, requested_at, checkpoint_files_json)
          VALUES (${askingItem.workerThreadId!}, ${turnId}, ${askingItem.promptMessageId!}, 'running', ${now}, '[]')
        `;
        const shell = world.shells.get(askingItem.workerThreadId!)!;
        world.shells.set(askingItem.workerThreadId!, {
          ...shell,
          hasPendingUserInput: false,
          session: { ...shell.session!, status: "running", activeTurnId: turnId },
          updatedAt: "2099-01-01T00:00:00.000Z",
        });

        yield* scheduler.drain;
        const reconciled = yield* getItem(askingItem.itemId);
        assert.strictEqual(reconciled.status, "working");
        assert.strictEqual(reconciled.attention, null);
      }).pipe(
        Effect.provide(makeLayer(world, { realGit: true })),
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true })),
        ),
      );
    },
  );

  it.effect(
    "acceptItem succeeds while another item holds mergePriority and queues the merge behind the priority blocker",
    () => {
      const world = newWorld();
      const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-accept-priority-"));
      const repo = NodePath.join(scratch, "repo");
      makeRepository(repo);
      world.workspaceRoot = repo;
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        const store = yield* VibeStore;
        yield* boards.updateBoard({
          projectId,
          maxConcurrentAgents: 2,
          releaseApproval: "auto",
          autoReleaseReview: false,
        });

        const priorityBlocker = yield* startItem(world, "Priority merge blocker");
        const second = yield* startItem(world, "Second worktree item");
        NodeFS.writeFileSync(NodePath.join(second.worktreePath!, "accepted-change.txt"), "ok\n");
        const blockerRecord = yield* getItem(priorityBlocker.itemId);
        yield* store.saveItem({ ...blockerRecord, mergePriority: true });

        // Accept second while priorityBlocker owns mergePriority: must succeed immediately
        // instead of failing with "Resolve the priority blocker", and note the holding item.
        const accepted = yield* boards.acceptItem({
          itemId: second.itemId,
          shipImmediately: true,
        });
        assert.strictEqual(accepted.status, "merging");
        const acceptNotes = (yield* boards.itemDetail(second.itemId)).notes;
        assert.isTrue(
          acceptNotes.some(
            (n) =>
              n.text.includes(`Priority merge blocker (${priorityBlocker.itemId})`) &&
              n.text.includes("Cancel blocker or Veto hold"),
          ),
        );

        // While priorityBlocker holds mergePriority, stepMerging must wait instead of
        // merging second ahead of the priority blocker.
        yield* scheduler.drain;
        assert.strictEqual((yield* getItem(second.itemId)).status, "merging");
        assert.strictEqual(NodeFS.existsSync(NodePath.join(repo, "accepted-change.txt")), false);

        // Once priorityBlocker clears, the next drain merges second automatically.
        const latestBlocker = yield* getItem(priorityBlocker.itemId);
        yield* store.saveItem({
          ...latestBlocker,
          status: "done",
          mergePriority: false,
        });
        yield* scheduler.drain;
        assert.strictEqual((yield* getItem(second.itemId)).status, "done");
        assert.strictEqual(NodeFS.existsSync(NodePath.join(repo, "accepted-change.txt")), true);
      }).pipe(
        Effect.provide(makeLayer(world, { realGit: true })),
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true })),
        ),
      );
    },
  );

  /**
   * Two accepted merges park behind a merge-priority blocker that went back to
   * the queue. Parked merges run no agent, so they must not fill the board's
   * slots: the blocker starts by itself, and once it lands (or is deleted) the
   * parked merges land too.
   */
  const parkMergesBehindQueuedBlocker = (world: World) =>
    Effect.gen(function* () {
      const boards = yield* VibeBoards;
      const store = yield* VibeStore;
      yield* boards.updateBoard({
        projectId,
        maxConcurrentAgents: 3,
        releaseApproval: "auto",
        autoReleaseReview: false,
      });
      const blocker = yield* startItem(world, "Fix release conflict");
      const first = yield* startItem(world, "Add search filters");
      const second = yield* startItem(world, "Polish onboarding copy");
      NodeFS.writeFileSync(NodePath.join(first.worktreePath!, "search.txt"), "ok\n");
      NodeFS.writeFileSync(NodePath.join(second.worktreePath!, "onboarding.txt"), "ok\n");
      yield* store.saveItem({ ...(yield* getItem(blocker.itemId)), mergePriority: true });
      for (const item of [first, second]) {
        const accepted = yield* boards.acceptItem({ itemId: item.itemId, shipImmediately: true });
        assert.strictEqual(accepted.status, "merging");
      }
      // The Release Agent kicked the blocker back to the queue with a merge brief,
      // and the board has exactly as many slots as parked merges.
      const now = "2026-06-01T12:30:00.000Z";
      const kicked = yield* getItem(blocker.itemId);
      yield* store.saveItem({
        ...kicked,
        status: "queued",
        mergeResolution: {
          source: "release-kickback",
          targetBranch: "main",
          conflictFiles: ["src/release.ts"],
          reviewedCommit: null,
          detail: "Conflicts with the target branch.",
          since: now,
        },
        updatedAt: now,
      });
      yield* boards.updateBoard({ projectId, maxConcurrentAgents: 2 });
      return { blocker, first, second };
    });

  it.effect(
    "a queued merge-priority blocker starts on its own when only merges parked behind it fill the slots, then the parked merges land",
    () => {
      const world = newWorld();
      const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-parked-merges-"));
      const repo = NodePath.join(scratch, "repo");
      makeRepository(repo);
      world.workspaceRoot = repo;
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        const store = yield* VibeStore;
        const { blocker, first, second } = yield* parkMergesBehindQueuedBlocker(world);
        const blockerTurns = () =>
          turnStarts(world).filter((command) => command.threadId === blocker.workerThreadId).length;
        const turnsBefore = blockerTurns();

        yield* scheduler.drain;
        const resumed = yield* getItem(blocker.itemId);
        assert.strictEqual(resumed.status, "working");
        assert.strictEqual(resumed.mergePriority, true);
        assert.strictEqual(resumed.mergeResolution?.source, "release-kickback");
        // Its Builder chat gets the merge brief.
        yield* scheduler.drain;
        assert.isAbove(blockerTurns(), turnsBefore);
        // The board summary counts only the running blocker against its 2 slots.
        const summary = (yield* boards.overview).boards.find(
          (entry) => entry.projectId === projectId,
        );
        assert.strictEqual(summary?.counts.working, 1);
        assert.strictEqual(summary?.counts.merging, 0);
        // The parked merges still wait, untouched, behind the running blocker.
        for (const item of [first, second]) {
          assert.strictEqual((yield* getItem(item.itemId)).status, "merging");
        }
        assert.isFalse(NodeFS.existsSync(NodePath.join(repo, "search.txt")));

        // The blocker finishes: even with its priority flag left set, a done
        // item no longer holds the board, and both parked merges land.
        yield* store.saveItem({ ...(yield* getItem(blocker.itemId)), status: "done" });
        yield* scheduler.drain;
        for (const item of [first, second]) {
          assert.strictEqual((yield* getItem(item.itemId)).status, "done");
        }
        assert.isTrue(NodeFS.existsSync(NodePath.join(repo, "search.txt")));
        assert.isTrue(NodeFS.existsSync(NodePath.join(repo, "onboarding.txt")));
      }).pipe(
        Effect.provide(makeLayer(world, { realGit: true })),
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true })),
        ),
      );
    },
  );

  it.effect(
    "Escalate starts a blocker that pickup skips, the parked merges say when it needs the owner, and a deleted blocker releases them",
    () => {
      const world = newWorld();
      const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-parked-escalate-"));
      const repo = NodePath.join(scratch, "repo");
      makeRepository(repo);
      world.workspaceRoot = repo;
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        const store = yield* VibeStore;
        const { blocker, first, second } = yield* parkMergesBehindQueuedBlocker(world);
        // Another item paused on a usage limit stops pickup on this board, so the
        // owner's Escalate is the way to start the blocker.
        const paused = yield* boards.createItem({
          projectId,
          title: "Tidy the changelog",
          description: "[inspection] Inspect the changelog.",
        });
        yield* store.saveItem({
          ...(yield* getItem(paused.itemId)),
          status: "needs-you",
          attention: {
            kind: "usage-limit",
            message: "Builder paused on a usage limit.",
            at: "2026-06-01T12:30:00.000Z",
          },
        });
        yield* scheduler.drain;
        const queued = yield* getItem(blocker.itemId);
        assert.strictEqual(queued.status, "queued");

        const escalated = yield* boards.decideHold(
          {
            itemId: blocker.itemId,
            decision: "escalate",
            expectedFailedAt: queued.mergeResolution!.since,
          },
          "Owner (Studio Mac, session 12345678)",
        );
        assert.strictEqual(escalated.item?.status, "working");
        assert.strictEqual(escalated.item?.mergePriority, true);

        // The blocker stops and needs the owner: the parked merges say so plainly.
        yield* store.saveItem({
          ...(yield* getItem(blocker.itemId)),
          status: "needs-you",
          attention: {
            kind: "turn-failed",
            message: "The provider returned an error.",
            at: "2026-06-01T12:31:00.000Z",
          },
        });
        yield* scheduler.drain;
        yield* TestClock.adjust(Duration.millis(VIBE_MERGE_WAIT_NOTE_MS));
        yield* scheduler.drain;
        const waitNotes = (yield* store.listItemNotes(first.itemId, 50))
          .map((entry) => entry.text)
          .filter((text) => text.startsWith("Still merging:"));
        assert.isTrue(
          waitNotes.some((text) =>
            text.includes(
              'waiting for priority item "Fix release conflict", which stopped and needs you. Open it to retry, or decide on its hold.',
            ),
          ),
          waitNotes.join("\n"),
        );
        assert.strictEqual((yield* getItem(first.itemId)).status, "merging");

        // A deleted blocker is no longer live work: the hold lifts and the parked
        // merges land without any other owner action.
        yield* boards.deleteItem(blocker.itemId);
        yield* scheduler.drain;
        for (const item of [first, second]) {
          assert.strictEqual((yield* getItem(item.itemId)).status, "done");
        }
        assert.isTrue(NodeFS.existsSync(NodePath.join(repo, "search.txt")));
        assert.isTrue(NodeFS.existsSync(NodePath.join(repo, "onboarding.txt")));
      }).pipe(
        Effect.provide(makeLayer(world, { realGit: true })),
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true })),
        ),
      );
    },
  );

  it.effect(
    "priority-merge refusals name the holding item and how to release it, moveItem keeps the hold, and kicked-back releases leave shipping",
    () => {
      const world = newWorld();
      const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-priority-named-"));
      const repo = NodePath.join(scratch, "repo");
      makeRepository(repo);
      world.workspaceRoot = repo;
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        const store = yield* VibeStore;
        yield* boards.updateBoard({
          projectId,
          maxConcurrentAgents: 3,
          releaseApproval: "manual",
          autoReleaseReview: true,
        });

        const holder = yield* startItem(world, "Fix auth race");
        NodeFS.writeFileSync(NodePath.join(holder.worktreePath!, "auth.txt"), "v1\n");
        const stagedOther = yield* startItem(world, "Ready staged item");
        NodeFS.writeFileSync(NodePath.join(stagedOther.worktreePath!, "staged.txt"), "ok\n");
        const needsYouItem = yield* startItem(world, "Paused merge item");

        yield* gradeAndSettle(
          world,
          yield* handInAndOpenReview(world, holder.itemId),
          passingGrades,
        );
        yield* gradeAndSettle(
          world,
          yield* handInAndOpenReview(world, stagedOther.itemId),
          passingGrades,
        );
        const { releaseId } = yield* boards.shipRelease({
          projectId,
          itemIds: [holder.itemId],
          releaseVersion: "v2.0.0",
        });
        assert.strictEqual(
          Option.getOrThrow(yield* store.getRelease(releaseId)).status,
          "shipping",
        );
        yield* scheduler.drain;

        const auditing = yield* getItem(holder.itemId);
        assert.ok(auditing.releaseThreadId);

        // Put needsYouItem into merge-blocked so retryItem("front") hits requireActivation.
        const needsYouRecord = yield* getItem(needsYouItem.itemId);
        yield* store.saveItem({
          ...needsYouRecord,
          status: "needs-you",
          attention: {
            kind: "merge-blocked",
            message: "Merge conflict on target.",
            at: needsYouRecord.updatedAt,
          },
        });

        // Release Agent kicks holder back -> holder holds mergePriority, and its release
        // leaves "shipping" and becomes "changes-requested".
        yield* boards.submitReleaseDecision({
          threadId: auditing.releaseThreadId,
          verdict: "request_changes",
          summary: "Fix race condition before landing.",
          issues: "Guard concurrent refresh.",
        });
        const kicked = yield* getItem(holder.itemId);
        assert.strictEqual(kicked.status, "working");
        assert.strictEqual(kicked.mergePriority, true);
        const kickedRelease = Option.getOrThrow(yield* store.getRelease(releaseId));
        assert.strictEqual(kickedRelease.status, "changes-requested");
        const previewAfterKick = yield* boards.releasePreview(projectId);
        assert.strictEqual(
          previewAfterKick.recentReleases.find((r) => r.releaseId === releaseId)?.status,
          "changes-requested",
        );

        const queuedOther = yield* boards.createItem({
          projectId,
          title: "Queued follow-up",
          description: "",
        });
        assert.strictEqual(queuedOther.status, "queued");

        // Every blocked requireActivation caller names the holding item and how to release the hold.
        const expectedBlocker = `Fix auth race (${holder.itemId}) is a priority merge and holds this board until it lands. Wait for it to finish, or move it back to Queue first to Cancel blocker or Veto hold; it keeps the hold there.`;
        const startErr = yield* Effect.flip(boards.startItem(queuedOther.itemId));
        assert.strictEqual(startErr._tag, "VibeInvalidRequestError");
        assert.strictEqual(startErr.message, expectedBlocker);

        const retryErr = yield* Effect.flip(boards.retryItem(needsYouItem.itemId, "front"));
        assert.strictEqual(retryErr._tag, "VibeInvalidRequestError");
        assert.strictEqual(retryErr.message, expectedBlocker);

        const shipErr = yield* Effect.flip(
          boards.shipRelease({ projectId, itemIds: [stagedOther.itemId] }),
        );
        assert.strictEqual(shipErr._tag, "VibeInvalidRequestError");
        assert.strictEqual(shipErr.message, expectedBlocker);

        const rejectErr = yield* Effect.flip(
          boards.rejectReleaseItem({ itemId: stagedOther.itemId, feedback: "Needs tweak" }),
        );
        assert.strictEqual(rejectErr._tag, "VibeInvalidRequestError");
        assert.strictEqual(rejectErr.message, expectedBlocker);

        // Moving the holding item to the queue keeps the hold, its merge resolution
        // and its changes-requested release: it comes back to finish its merge.
        const moved = yield* boards.moveItem({
          itemId: holder.itemId,
          beforeItemId: null,
          pauseAutoDequeue: true,
        });
        assert.strictEqual(moved.status, "queued");
        assert.strictEqual(moved.mergePriority, true);
        assert.strictEqual(moved.mergeResolution?.source, "release-kickback");
        assert.strictEqual(
          Option.getOrThrow(yield* store.getRelease(releaseId)).status,
          "changes-requested",
        );
        const stillHeld = yield* Effect.flip(boards.startItem(queuedOther.itemId));
        assert.include(stillHeld.message, `Fix auth race (${holder.itemId}) is a priority merge`);
        assert.include(stillHeld.message, "Cancel blocker");

        // Cancel blocker is the explicit way back to an ordinary item: it settles the
        // release as cancelled and unblocks other work.
        const cancelled = yield* boards.decideHold(
          {
            itemId: holder.itemId,
            decision: "cancel",
            expectedFailedAt: moved.mergeResolution!.since,
          },
          "Owner (Studio Mac, session 12345678)",
        );
        assert.strictEqual(cancelled.item?.mergePriority, false);
        assert.isNull(cancelled.item?.mergeResolution ?? null);
        const cancelledRelease = Option.getOrThrow(yield* store.getRelease(releaseId));
        assert.strictEqual(cancelledRelease.status, "cancelled");
        assert.deepStrictEqual(cancelledRelease.memberOutcomes, [
          { itemId: holder.itemId, status: "cancelled" },
        ]);

        const startedAfterRelease = yield* boards.startItem(queuedOther.itemId);
        assert.strictEqual(startedAfterRelease.status, "working");
      }).pipe(
        Effect.provide(makeLayer(world, { realGit: true })),
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true })),
        ),
      );
    },
  );

  /** Ships a passed item and lets the Release Agent send it back: it now holds the board. */
  const kickBackFromRelease = Effect.fn("test.kickBackFromRelease")(function* (
    world: World,
    title: string,
    issues: string,
  ) {
    const boards = yield* VibeBoards;
    const scheduler = yield* VibeScheduler;
    const holder = yield* startItem(world, title);
    NodeFS.writeFileSync(NodePath.join(holder.worktreePath!, "auth.txt"), "item guard\n");
    yield* gradeAndSettle(world, yield* handInAndOpenReview(world, holder.itemId), passingGrades);
    const { releaseId } = yield* boards.shipRelease({
      projectId,
      itemIds: [holder.itemId],
      releaseVersion: "v2.0.0",
    });
    yield* scheduler.drain;
    const auditing = yield* getItem(holder.itemId);
    assert.ok(auditing.releaseThreadId);
    yield* boards.submitReleaseDecision({
      threadId: auditing.releaseThreadId,
      verdict: "request_changes",
      summary: "Merging conflicts with main.",
      issues,
    });
    const kicked = yield* getItem(holder.itemId);
    assert.strictEqual(kicked.mergePriority, true);
    assert.strictEqual(kicked.mergeResolution?.source, "release-kickback");
    assert.include(kicked.mergeResolution?.detail ?? "", issues);
    yield* scheduler.drain; // the merge-resolution prompt goes out
    assert.match(
      lastTurnStart(world).message.text,
      /^MERGE RESOLUTION: ".+" already passed review\./u,
    );
    return { item: yield* getItem(holder.itemId), releaseId };
  });

  it.effect(
    "a merge priority keeps the board held through a provider failure, and Retry or Requeue resume only its merge",
    () => {
      const world = newWorld();
      const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-merge-hold-"));
      const repo = NodePath.join(scratch, "repo");
      makeRepository(repo);
      world.workspaceRoot = repo;
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        const store = yield* VibeStore;
        yield* boards.updateBoard({
          projectId,
          maxConcurrentAgents: 3,
          releaseApproval: "manual",
          autoReleaseReview: true,
        });
        const { item: kicked, releaseId } = yield* kickBackFromRelease(
          world,
          "Fix auth race",
          "Keep both auth guards.",
        );
        const queuedOther = yield* boards.createItem({
          projectId,
          title: "Queued follow-up",
          description: "",
        });

        // A provider failure stops the Builder. The merge has not landed, so the board
        // stays held and the queued item does not start.
        yield* exhaustBuilder(kicked.itemId);
        const failed = yield* getItem(kicked.itemId);
        assert.strictEqual(failed.status, "needs-you");
        assert.strictEqual(failed.mergePriority, true);
        assert.strictEqual((yield* boards.activationGate(projectId)).blockerId, kicked.itemId);
        yield* scheduler.drain;
        assert.strictEqual((yield* getItem(queuedOther.itemId)).status, "queued");
        const refused = yield* Effect.flip(boards.startItem(queuedOther.itemId));
        assert.include(refused.message, `Fix auth race (${kicked.itemId}) is a priority merge`);

        // Requeue resumes the merge resolution: the hold, the open release and the
        // review rounds stay, no Advisor is consulted, and the Builder gets the narrow brief.
        yield* boards.updateBoard({
          projectId,
          advisorModelSelection: {
            instanceId: ProviderInstanceId.make("advisor-provider"),
            model: "advisor-deep",
          },
        });
        const requeued = yield* boards.retryItem(kicked.itemId, "end");
        assert.strictEqual(requeued.status, "queued");
        assert.strictEqual(requeued.mergePriority, true);
        assert.strictEqual(requeued.mergeResolution?.source, "release-kickback");
        assert.strictEqual(requeued.reviewRound, kicked.reviewRound);
        assert.strictEqual(
          Option.getOrThrow(yield* store.getRelease(releaseId)).status,
          "changes-requested",
        );
        const turnsBefore = turnStarts(world).length;
        yield* scheduler.drain; // the holder is picked up first
        yield* scheduler.drain; // and gets its prompt
        const resumed = yield* getItem(kicked.itemId);
        assert.strictEqual(resumed.status, "working");
        assert.isNull(resumed.advisorThreadId);
        const resumedTurns = turnStarts(world).slice(turnsBefore);
        assert.lengthOf(resumedTurns, 1);
        const resumePrompt = resumedTurns[0]!.message.text;
        assert.match(resumePrompt, /^MERGE RESOLUTION: "Fix auth race" already passed review\./u);
        assert.include(resumePrompt, "Do not re-open, re-implement, extend or refactor it.");
        assert.include(resumePrompt, "Keep both auth guards.");
        assert.notInclude(resumePrompt, "back up from where it stopped");
        assert.strictEqual((yield* getItem(queuedOther.itemId)).status, "queued");

        // Returning the running holder to the queue keeps the hold as well.
        const movedBack = yield* boards.moveItem({
          itemId: kicked.itemId,
          beforeItemId: null,
          pauseAutoDequeue: true,
        });
        assert.strictEqual(movedBack.status, "queued");
        assert.strictEqual(movedBack.mergePriority, true);
        assert.strictEqual(movedBack.mergeResolution?.source, "release-kickback");
        assert.strictEqual((yield* boards.activationGate(projectId)).blockerId, kicked.itemId);

        // Hold decisions name the resolution they saw; a stale one is refused.
        const since = movedBack.mergeResolution!.since;
        const stale = yield* Effect.flip(
          boards.decideHold(
            {
              itemId: kicked.itemId,
              decision: "veto",
              expectedFailedAt: "2020-01-01T00:00:00.000Z",
            },
            "Owner (Studio Mac, session 12345678)",
          ),
        );
        assert.include(stale.message, "sent back again since you looked");

        // Veto hold is the owner's explicit release: other work may start while the
        // holder stays visible, and nothing starts it automatically.
        const vetoed = yield* boards.decideHold(
          { itemId: kicked.itemId, decision: "veto", expectedFailedAt: since },
          "Owner (Studio Mac, session 12345678)",
        );
        assert.strictEqual(vetoed.item?.mergePriority, false);
        assert.ok(vetoed.item?.mergeResolution?.holdVetoedAt);
        assert.isNull((yield* boards.activationGate(projectId)).blockerId);
        assert.strictEqual((yield* boards.startItem(queuedOther.itemId)).status, "working");
        assert.isTrue(Option.isNone(yield* store.nextQueuedItem(projectId, since)));
        const retryRefused = yield* Effect.flip(boards.retryItem(kicked.itemId, "front"));
        assert.include(retryRefused.message, "vetoed");

        // Reinstate restores the hold.
        const reinstated = yield* boards.decideHold(
          { itemId: kicked.itemId, decision: "reinstate", expectedFailedAt: since },
          "Owner (Studio Mac, session 12345678)",
        );
        assert.strictEqual(reinstated.item?.mergePriority, true);
        assert.isUndefined(reinstated.item?.mergeResolution?.holdVetoedAt);
        assert.strictEqual((yield* boards.activationGate(projectId)).blockerId, kicked.itemId);
        // Escalate resumes the merge now, still holding the board.
        const escalated = yield* boards.decideHold(
          { itemId: kicked.itemId, decision: "escalate", expectedFailedAt: since },
          "Owner (Studio Mac, session 12345678)",
        );
        assert.strictEqual(escalated.item?.status, "working");
        assert.strictEqual(escalated.item?.mergePriority, true);
        assert.include(escalated.detail, "its merge resolution started now");
        const notes = (yield* boards.itemDetail(kicked.itemId)).notes.map((note) => note.text);
        assert.isTrue(notes.some((text) => text.includes("vetoed this merge-priority hold")));
        assert.isTrue(notes.some((text) => text.includes("reinstated this merge-priority hold")));
        assert.isTrue(notes.some((text) => text.includes("escalated this merge to resume now")));
      }).pipe(
        Effect.provide(makeLayer(world, { realGit: true })),
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true })),
        ),
      );
    },
  );

  it.effect(
    "requeueing a merge priority stopped on a failed checkout commit keeps the hold and resumes only the merge",
    () => {
      const world = newWorld();
      const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-merge-commit-"));
      const repo = NodePath.join(scratch, "repo");
      makeRepository(repo);
      world.workspaceRoot = repo;
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        const store = yield* VibeStore;
        yield* boards.updateBoard({
          projectId,
          maxConcurrentAgents: 3,
          releaseApproval: "manual",
          autoReleaseReview: true,
        });
        const { item: kicked, releaseId } = yield* kickBackFromRelease(
          world,
          "Fix auth race",
          "Resolve against main.",
        );
        const queuedOther = yield* boards.createItem({
          projectId,
          title: "Queued follow-up",
          description: "",
        });
        // The Builder's turn ended; then the release-prep commit of its checkout
        // failed while it was merging.
        yield* settleTurn(world, {
          threadId: kicked.workerThreadId!,
          messageId: kicked.promptMessageId!,
          state: "completed",
        });
        const now = DateTime.formatIso(yield* DateTime.now);
        yield* store.saveItem({
          ...(yield* getItem(kicked.itemId)),
          status: "needs-you",
          attention: {
            kind: "release-commit-blocked",
            message: "Could not commit the acknowledged release checkout.",
            at: now,
          },
        });
        assert.strictEqual((yield* boards.activationGate(projectId)).blockerId, kicked.itemId);

        const requeued = yield* boards.retryItem(kicked.itemId, "end");
        assert.strictEqual(requeued.status, "queued");
        assert.strictEqual(requeued.mergePriority, true);
        assert.strictEqual(requeued.mergeResolution?.source, "release-kickback");
        // The failed commit reset its review, so the next hand-in gets a full review.
        assert.isNull(requeued.mergeResolution?.reviewedCommit ?? null);
        assert.strictEqual(
          Option.getOrThrow(yield* store.getRelease(releaseId)).status,
          "changes-requested",
        );
        assert.strictEqual((yield* boards.activationGate(projectId)).blockerId, kicked.itemId);

        const turnsBefore = turnStarts(world).length;
        yield* scheduler.drain;
        yield* scheduler.drain;
        assert.strictEqual((yield* getItem(kicked.itemId)).status, "working");
        const resumed = turnStarts(world).slice(turnsBefore);
        assert.lengthOf(resumed, 1);
        assert.match(resumed[0]!.message.text, /^MERGE RESOLUTION: "Fix auth race"/u);
        assert.include(resumed[0]!.message.text, "Retried while finishing its merge.");
        assert.strictEqual((yield* getItem(queuedOther.itemId)).status, "queued");
      }).pipe(
        Effect.provide(makeLayer(world, { realGit: true })),
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true })),
        ),
      );
    },
  );

  it.effect(
    "a priority merge waiting on a host resource keeps the board held and resumes when granted",
    () => {
      const world = newWorld();
      const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-merge-lease-"));
      const repo = NodePath.join(scratch, "repo");
      makeRepository(repo);
      world.workspaceRoot = repo;
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        yield* boards.updateBoard({
          projectId,
          maxConcurrentAgents: 3,
          releaseApproval: "manual",
          autoReleaseReview: true,
          hostResources: [{ name: "gpu", capacity: 1 }],
        });
        const gpuUser = yield* startItem(world, "Render benchmark");
        const held = yield* boards.requestResourceLease({
          threadId: gpuUser.workerThreadId!,
          resource: "gpu",
        });
        assert.strictEqual(held.status, "granted");
        const { item: kicked } = yield* kickBackFromRelease(
          world,
          "Fix auth race",
          "Re-run the GPU check.",
        );
        const queuedOther = yield* boards.createItem({
          projectId,
          title: "Queued follow-up",
          description: "",
        });

        const waiting = yield* boards.requestResourceLease({
          threadId: kicked.workerThreadId!,
          resource: "gpu",
        });
        assert.strictEqual(waiting.status, "waiting");
        assert.strictEqual((yield* getItem(kicked.itemId)).status, "waiting-resource");
        assert.strictEqual((yield* boards.activationGate(projectId)).blockerId, kicked.itemId);
        yield* scheduler.drain;
        assert.strictEqual((yield* getItem(queuedOther.itemId)).status, "queued");

        // The lease passes to the waiting priority merge, which resumes while the
        // board stays held for everything else.
        yield* boards.releaseResourceLease({ threadId: gpuUser.workerThreadId!, resource: "gpu" });
        yield* scheduler.drain;
        const resumed = yield* getItem(kicked.itemId);
        assert.strictEqual(resumed.status, "working");
        assert.strictEqual(resumed.mergePriority, true);
        assert.strictEqual((yield* getItem(queuedOther.itemId)).status, "queued");
      }).pipe(
        Effect.provide(makeLayer(world, { realGit: true })),
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true })),
        ),
      );
    },
  );

  it.effect.each([
    ["a resolved merge waits for a silent gate instead of a new review round", false],
    ["a resolved merge an older version paused goes on without a new review round", true],
  ] as const)("%s", ([, olderPause]) => {
    const world = newWorld();
    const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-merge-busy-"));
    const repo = NodePath.join(scratch, "repo");
    makeRepository(repo);
    world.workspaceRoot = repo;
    return Effect.gen(function* () {
      const runner = yield* makeBusyRunner;
      yield* Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        const store = yield* VibeStore;
        yield* boards.updateBoard({
          projectId,
          maxConcurrentAgents: 3,
          releaseApproval: "manual",
          autoReleaseReview: true,
        });
        const { item: kicked } = yield* kickBackFromRelease(
          world,
          "Fix auth race",
          "Resolve auth.txt against main.",
        );
        NodeFS.writeFileSync(NodePath.join(repo, "auth.txt"), "main guard\n");
        assert.strictEqual(runGit(repo, ["add", "auth.txt"]).exitCode, 0);
        assert.strictEqual(runGit(repo, ["commit", "-m", "main guard"]).exitCode, 0);
        const worktree = kicked.worktreePath!;
        assert.notStrictEqual(runGit(worktree, ["merge", "main"]).exitCode, 0);
        NodeFS.writeFileSync(NodePath.join(worktree, "auth.txt"), "main guard\nitem guard\n");
        assert.strictEqual(runGit(worktree, ["add", "auth.txt"]).exitCode, 0);
        assert.strictEqual(runGit(worktree, ["commit", "--no-edit"]).exitCode, 0);
        const reviews = (yield* store.listItemReviews(kicked.itemId)).length;
        yield* submitInspected({ threadId: kicked.workerThreadId!, summary: "Resolved auth.txt." });
        yield* settleTurn(world, {
          threadId: kicked.workerThreadId!,
          messageId: kicked.promptMessageId!,
          state: "completed",
        });

        runner.state.silent = true;
        yield* scheduler.drain; // sees the turn settle
        yield* TestClock.adjust(Duration.millis(VIBE_SETTLE_STABLE_MS + 1_000));
        yield* runner.throughTimeout(scheduler.drain);
        for (let passes = 0; passes < 12; passes++) {
          yield* TestClock.adjust(Duration.minutes(5));
          yield* scheduler.drain;
        }
        const waiting = yield* getItem(kicked.itemId);
        assert.strictEqual(waiting.status, "working");
        assert.isNull(waiting.attention);
        assert.strictEqual(waiting.reviewRound, kicked.reviewRound);
        assert.lengthOf(yield* store.listItemReviews(kicked.itemId), reviews);

        runner.state.silent = false;
        if (olderPause) {
          yield* store.saveItem({
            ...waiting,
            status: "needs-you",
            attention: {
              kind: "scheduler-timeout",
              message: `${VIBE_COMPUTER_BUSY_PREFIX} to check this item's verification receipts.`,
              at: waiting.updatedAt,
            },
          });
        }
        // The attempt that runs now still has to run out of time, and rest once more.
        for (let passes = 0; passes < 20; passes++) {
          yield* TestClock.adjust(Duration.minutes(1));
          yield* scheduler.drain;
          if ((yield* getItem(kicked.itemId)).status === "merging") break;
        }
        const merging = yield* getItem(kicked.itemId);
        assert.strictEqual(merging.status, "merging");
        assert.strictEqual(merging.reviewRound, kicked.reviewRound);
        assert.lengthOf(yield* store.listItemReviews(kicked.itemId), reviews);
      }).pipe(Effect.provide(makeLayer(world, { realGit: true, runnerGate: runner.gate })));
    }).pipe(
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true }))),
    );
  });

  it.effect(
    "a hand-in that only resolves the merge skips the re-review, and the hold clears when it lands",
    () => {
      const world = newWorld();
      const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-merge-land-"));
      const repo = NodePath.join(scratch, "repo");
      makeRepository(repo);
      world.workspaceRoot = repo;
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        const store = yield* VibeStore;
        yield* boards.updateBoard({
          projectId,
          maxConcurrentAgents: 3,
          releaseApproval: "manual",
          autoReleaseReview: true,
        });
        const { item: kicked, releaseId } = yield* kickBackFromRelease(
          world,
          "Fix auth race",
          "Resolve auth.txt against main.",
        );
        const queuedOther = yield* boards.createItem({
          projectId,
          title: "Queued follow-up",
          description: "",
        });

        // main moved and conflicts with the item; the Builder merges it and resolves
        // only the conflicting file, keeping both sides.
        NodeFS.writeFileSync(NodePath.join(repo, "auth.txt"), "main guard\n");
        assert.strictEqual(runGit(repo, ["add", "auth.txt"]).exitCode, 0);
        assert.strictEqual(runGit(repo, ["commit", "-m", "main guard"]).exitCode, 0);
        const worktree = kicked.worktreePath!;
        assert.notStrictEqual(runGit(worktree, ["merge", "main"]).exitCode, 0);
        NodeFS.writeFileSync(NodePath.join(worktree, "auth.txt"), "main guard\nitem guard\n");
        assert.strictEqual(runGit(worktree, ["add", "auth.txt"]).exitCode, 0);
        assert.strictEqual(runGit(worktree, ["commit", "--no-edit"]).exitCode, 0);

        const reviewsBefore = (yield* store.listItemReviews(kicked.itemId)).length;
        yield* submitInspected({
          threadId: kicked.workerThreadId!,
          summary: "Resolved auth.txt.",
        });
        yield* settleTurn(world, {
          threadId: kicked.workerThreadId!,
          messageId: kicked.promptMessageId!,
          state: "completed",
        });
        yield* drainSettled;
        const merging = yield* getItem(kicked.itemId);
        assert.strictEqual(merging.status, "merging");
        assert.strictEqual(merging.reviewRound, kicked.reviewRound);
        assert.lengthOf(yield* store.listItemReviews(kicked.itemId), reviewsBefore);
        const notes = (yield* boards.itemDetail(kicked.itemId)).notes.map((note) => note.text);
        assert.isTrue(
          notes.some(
            (text) =>
              text.startsWith("Skipped the full re-review") &&
              text.includes("with conflicts resolved in auth.txt"),
          ),
        );
        // Still held while it lands.
        assert.strictEqual((yield* boards.activationGate(projectId)).blockerId, kicked.itemId);

        // The Release Agent audits exactly the unreviewed resolution.
        yield* scheduler.drain;
        const auditing = yield* getItem(kicked.itemId);
        assert.ok(auditing.releaseThreadId);
        const auditPrompt = lastTurnStart(world).message.text;
        assert.include(auditPrompt, "UNREVIEWED MERGE RESOLUTION");
        assert.include(auditPrompt, "- auth.txt");
        yield* boards.submitReleaseDecision({
          threadId: auditing.releaseThreadId,
          verdict: "approve",
          summary: "Both guards kept.",
        });
        yield* scheduler.drain;

        const landed = yield* getItem(kicked.itemId);
        assert.strictEqual(landed.status, "done");
        assert.strictEqual(landed.mergePriority, false);
        assert.isNull(landed.mergeResolution ?? null);
        assert.strictEqual(
          NodeFS.readFileSync(NodePath.join(repo, "auth.txt"), "utf8"),
          "main guard\nitem guard\n",
        );
        assert.strictEqual(Option.getOrThrow(yield* store.getRelease(releaseId)).status, "shipped");
        assert.isNull((yield* boards.activationGate(projectId)).blockerId);
        yield* scheduler.drain;
        assert.strictEqual((yield* getItem(queuedOther.itemId)).status, "working");
      }).pipe(
        Effect.provide(makeLayer(world, { realGit: true })),
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true })),
        ),
      );
    },
  );

  it.effect(
    "a merge resolution that never held the board can go back to a normal build round",
    () => {
      const world = newWorld();
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        const store = yield* VibeStore;
        const item = yield* startItem(world, "Resolve a conflict");
        const now = DateTime.formatIso(yield* DateTime.now);
        yield* store.saveItem({
          ...item,
          status: "needs-you",
          attention: { kind: "turn-failed", message: "Provider error.", at: now },
          mergeResolution: {
            source: "merge-conflict",
            targetBranch: "main",
            conflictFiles: ["app.txt"],
            reviewedCommit: null,
            detail: null,
            since: now,
          },
        });
        const vetoRefused = yield* Effect.flip(
          boards.decideHold(
            { itemId: item.itemId, decision: "veto", expectedFailedAt: now },
            "Owner (Studio Mac, session 12345678)",
          ),
        );
        assert.include(vetoRefused.message, "does not hold the board");
        const sentBack = yield* boards.decideHold(
          { itemId: item.itemId, decision: "cancel", expectedFailedAt: now },
          "Owner (Studio Mac, session 12345678)",
        );
        assert.strictEqual(sentBack.item?.status, "queued");
        assert.isNull(sentBack.item?.mergeResolution ?? null);
        assert.include(sentBack.detail, "back to a normal build round");
        yield* scheduler.drain;
        yield* scheduler.drain;
        assert.strictEqual((yield* getItem(item.itemId)).status, "working");
        assert.notMatch(lastTurnStart(world).message.text, /^MERGE RESOLUTION/u);
      }).pipe(Effect.provide(makeLayer(world)));
    },
  );

  it.effect(
    "a resolution built on a review whose proof is bound to its commit gets a full review round",
    () => {
      const world = newWorld();
      const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-merge-proof-"));
      const repo = NodePath.join(scratch, "repo");
      makeRepository(repo);
      world.workspaceRoot = repo;
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const store = yield* VibeStore;
        yield* boards.updateBoard({
          projectId,
          releaseApproval: "manual",
          autoReleaseReview: true,
        });
        const { item: kicked } = yield* kickBackFromRelease(
          world,
          "Fix auth race",
          "Resolve against main.",
        );
        // The passed review proved a criterion with attested CI, which covers only its commit.
        const passed = Option.getOrThrow(yield* store.latestReview(kicked.itemId));
        assert.ok(passed.evidence);
        yield* store.saveReview({
          ...passed,
          evidence: {
            ...passed.evidence,
            checks: passed.evidence.checks.map((check) => ({
              ...check,
              source: "attested-ci" as const,
            })),
          },
        });
        // Advance main and merge it cleanly so checkout.head advances past reviewedCommit
        // (resolution-only) while the commit-bound proof still forces a full review round.
        NodeFS.writeFileSync(NodePath.join(repo, "unrelated.txt"), "main update\n");
        assert.strictEqual(runGit(repo, ["add", "unrelated.txt"]).exitCode, 0);
        assert.strictEqual(runGit(repo, ["commit", "-m", "main update"]).exitCode, 0);
        assert.strictEqual(
          runGit(kicked.worktreePath!, ["merge", "main", "--no-edit"]).exitCode,
          0,
        );
        const review = yield* handInAndOpenReview(world, kicked.itemId);
        assert.strictEqual(review.round, kicked.reviewRound + 1);
        const notes = (yield* boards.itemDetail(kicked.itemId)).notes.map((note) => note.text);
        assert.isTrue(
          notes.some((text) => text.startsWith("Full review: the passed review's proof is bound")),
        );
      }).pipe(
        Effect.provide(makeLayer(world, { realGit: true })),
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true })),
        ),
      );
    },
  );

  it.effect(
    "requeueing a commit-blocked deploy recovery keeps its recovery brief instead of a merge resolution",
    () => {
      const world = newWorld();
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        const store = yield* VibeStore;
        const item = yield* startItem(world, "Fix staging deploy");
        const now = DateTime.formatIso(yield* DateTime.now);
        yield* store.saveItem({
          ...item,
          status: "needs-you",
          mergePriority: true,
          deployRecovery: {
            releaseId: VibeReleaseId.make("failed-rel-1"),
            targetBranch: "main",
            deployThreadId: null,
            failedAt: now,
            manual: false,
          },
          attention: {
            kind: "review-commit-blocked",
            message: "Could not commit the reviewed checkout.",
            at: now,
          },
        });

        const requeued = yield* boards.retryItem(item.itemId, "end");
        assert.strictEqual(requeued.status, "queued");
        assert.isNull(requeued.mergeResolution ?? null);
        assert.ok(requeued.deployRecovery);

        const turnsBefore = turnStarts(world).length;
        yield* scheduler.drain;
        yield* scheduler.drain;
        assert.strictEqual((yield* getItem(item.itemId)).status, "working");
        const resumed = turnStarts(world).slice(turnsBefore);
        assert.lengthOf(resumed, 1);
        assert.notMatch(resumed[0]!.message.text, /^MERGE RESOLUTION/u);
        assert.include(resumed[0]!.message.text, "back up from where it stopped");
      }).pipe(Effect.provide(makeLayer(world)));
    },
  );

  it.effect("a hand-in that edits outside the conflicts gets a full review round", () => {
    const world = newWorld();
    const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-merge-edit-"));
    const repo = NodePath.join(scratch, "repo");
    makeRepository(repo);
    world.workspaceRoot = repo;
    return Effect.gen(function* () {
      const boards = yield* setUp;
      yield* boards.updateBoard({
        projectId,
        releaseApproval: "manual",
        autoReleaseReview: true,
      });
      const { item: kicked } = yield* kickBackFromRelease(
        world,
        "Fix auth race",
        "Guard the refresh too.",
      );
      NodeFS.writeFileSync(NodePath.join(kicked.worktreePath!, "refresh.txt"), "guarded\n");
      const review = yield* handInAndOpenReview(world, kicked.itemId);
      assert.strictEqual(review.round, kicked.reviewRound + 1);
      const notes = (yield* boards.itemDetail(kicked.itemId)).notes.map((note) => note.text);
      assert.isTrue(notes.some((text) => text.startsWith("Full review: commit")));
    }).pipe(
      Effect.provide(makeLayer(world, { realGit: true })),
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true }))),
    );
  });

  it.effect(
    "kicked-back release transitions shipping -> changes-requested -> shipping -> shipped across re-review",
    () => {
      const world = newWorld();
      const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-release-kickback-"));
      const repo = NodePath.join(scratch, "repo");
      makeRepository(repo);
      world.workspaceRoot = repo;
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        const store = yield* VibeStore;
        yield* boards.updateBoard({
          projectId,
          releaseApproval: "manual",
          autoReleaseReview: true,
        });

        const item = yield* startItem(world, "Release audit item");
        NodeFS.writeFileSync(NodePath.join(item.worktreePath!, "feature.txt"), "v1\n");
        yield* gradeAndSettle(world, yield* handInAndOpenReview(world, item.itemId), passingGrades);

        const { releaseId } = yield* boards.shipRelease({
          projectId,
          releaseVersion: "v3.1.0",
        });
        assert.strictEqual(
          Option.getOrThrow(yield* store.getRelease(releaseId)).status,
          "shipping",
        );
        yield* scheduler.drain;

        const auditing = yield* getItem(item.itemId);
        assert.ok(auditing.releaseThreadId);
        yield* boards.submitReleaseDecision({
          threadId: auditing.releaseThreadId,
          verdict: "request_changes",
          summary: "Polish before shipping.",
        });
        assert.strictEqual(
          Option.getOrThrow(yield* store.getRelease(releaseId)).status,
          "changes-requested",
        );

        // Builder fixes and passes re-review -> item resumes merging and release returns to shipping.
        yield* scheduler.drain;
        NodeFS.writeFileSync(NodePath.join(item.worktreePath!, "feature.txt"), "v2\n");
        yield* gradeAndSettle(world, yield* handInAndOpenReview(world, item.itemId), passingGrades);
        assert.strictEqual((yield* getItem(item.itemId)).status, "merging");
        assert.strictEqual(
          Option.getOrThrow(yield* store.getRelease(releaseId)).status,
          "shipping",
        );

        yield* scheduler.drain;
        const reAuditing = yield* getItem(item.itemId);
        assert.ok(reAuditing.releaseThreadId);
        yield* boards.submitReleaseDecision({
          threadId: reAuditing.releaseThreadId,
          verdict: "approve",
          summary: "Clean now.",
        });
        yield* scheduler.drain;

        const landed = yield* getItem(item.itemId);
        assert.strictEqual(landed.status, "done");
        assert.ok(landed.mergedCommit);
        const shipped = Option.getOrThrow(yield* store.getRelease(releaseId));
        assert.strictEqual(shipped.status, "shipped");
        assert.strictEqual(shipped.releaseVersion, "v3.1.0");
        assert.deepStrictEqual(shipped.landedCommits, [landed.mergedCommit]);
      }).pipe(
        Effect.provide(makeLayer(world, { realGit: true })),
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true })),
        ),
      );
    },
  );

  it.effect(
    "moveItem preserves mergePriority and open release on a kicked-back deploy-recovery item",
    () => {
      const world = newWorld();
      const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-recovery-move-"));
      const repo = NodePath.join(scratch, "repo");
      makeRepository(repo);
      world.workspaceRoot = repo;
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        const store = yield* VibeStore;
        yield* boards.updateBoard({
          projectId,
          maxConcurrentAgents: 2,
          releaseApproval: "manual",
          autoReleaseReview: true,
        });

        const recovery = yield* startItem(world, "Fix staging deploy");
        NodeFS.writeFileSync(NodePath.join(recovery.worktreePath!, "fix.txt"), "v1\n");

        // Pass review -> stage -> attach deployRecovery + mergePriority -> ship -> Release Agent kicks back.
        yield* gradeAndSettle(
          world,
          yield* handInAndOpenReview(world, recovery.itemId),
          passingGrades,
        );
        const stagedRecovery = yield* getItem(recovery.itemId);
        assert.strictEqual(stagedRecovery.status, "ready-to-release");
        yield* store.saveItem({
          ...stagedRecovery,
          mergePriority: true,
          deployRecovery: {
            releaseId: VibeReleaseId.make("failed-rel-1"),
            targetBranch: "main",
            deployThreadId: ThreadId.make("vibe-deploy:failed-rel-1"),
            failedAt: stagedRecovery.createdAt,
            manual: false,
          },
        });
        const { releaseId } = yield* boards.shipRelease({
          projectId,
          itemIds: [recovery.itemId],
          releaseVersion: "v3.2.0",
        });
        yield* scheduler.drain;

        const auditing = yield* getItem(recovery.itemId);
        assert.ok(auditing.releaseThreadId);
        yield* boards.submitReleaseDecision({
          threadId: auditing.releaseThreadId,
          verdict: "request_changes",
          summary: "Verify deploy script.",
        });
        assert.strictEqual((yield* getItem(recovery.itemId)).releaseDecision, "changes-requested");
        assert.strictEqual(
          Option.getOrThrow(yield* store.getRelease(releaseId)).status,
          "changes-requested",
        );

        const queuedOther = yield* boards.createItem({
          projectId,
          title: "Unrelated queued item",
          description: "",
        });

        // Moving the kicked-back deploy-recovery item to Queue must NOT clear mergePriority
        // or cancel its release; the deploy-recovery board hold stays active.
        const moved = yield* boards.moveItem({
          itemId: recovery.itemId,
          beforeItemId: null,
          pauseAutoDequeue: true,
        });
        assert.strictEqual(moved.status, "queued");
        assert.strictEqual(moved.mergePriority, true);
        assert.strictEqual((yield* store.activationBlocker(projectId))?.itemId, recovery.itemId);
        assert.strictEqual(
          Option.getOrThrow(yield* store.getRelease(releaseId)).status,
          "changes-requested",
        );

        const startErr = yield* Effect.flip(boards.startItem(queuedOther.itemId));
        assert.strictEqual(startErr._tag, "VibeInvalidRequestError");
        assert.include(startErr.message, `Fix staging deploy (${recovery.itemId})`);
        assert.include(startErr.message, "is a priority deploy recovery and holds this board");

        // The owner cancels the stalled blocker: its changes-requested release must settle.
        const held = yield* getItem(recovery.itemId);
        const cancelled = yield* boards.decideHold(
          {
            itemId: recovery.itemId,
            decision: "cancel",
            expectedFailedAt: held.deployRecovery!.failedAt,
          },
          "Owner (Studio Mac, session 12345678)",
        );
        assert.strictEqual(cancelled.item?.status, "queued");
        assert.isUndefined(cancelled.item?.deployRecovery);
        assert.isNull(yield* store.activationBlocker(projectId));
        assert.strictEqual(
          Option.getOrThrow(yield* store.getRelease(releaseId)).status,
          "cancelled",
        );
        assert.lengthOf(yield* store.listShippingReleases(projectId), 0);
        assert.strictEqual((yield* boards.startItem(queuedOther.itemId)).status, "working");
      }).pipe(
        Effect.provide(makeLayer(world, { realGit: true })),
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true })),
        ),
      );
    },
  );

  it.effect(
    "stops immediately in Needs you (review-cap) when a review fails only on unavailable verification evidence",
    () => {
      const world = newWorld();
      return Effect.gen(function* () {
        const boards = yield* setUp;
        yield* boards.updateBoard({ projectId, maxReviewRounds: 6 });
        const item = yield* boards.createItem({
          projectId,
          title: "Needs attested check",
          description: "## Acceptance\n- [execution] Runtime check passes",
        });
        yield* boards.startItem(item.itemId);
        const scheduler = yield* VibeScheduler;
        yield* scheduler.drain;
        yield* scheduler.drain;

        const review1 = yield* handInAndOpenReview(world, item.itemId);
        const currentItem = yield* getItem(item.itemId);
        yield* passingEvidence(review1.reviewerThreadId);
        yield* boards.submitReview({
          threadId: review1.reviewerThreadId,
          grades: [
            {
              discipline: "Testing",
              grade: "B",
              findings:
                "[Blocker - verification only] C1 requires Solla-attested execution; runner unavailable on this host.",
            },
          ],
          evidence: {
            reconciliation: "Cannot verify the reported behavior without the runner.",
            revision: reviewRevision(currentItem, review1),
            checks: [
              {
                criterion: "C1",
                source: "reviewer",
                status: "unavailable",
                kind: "execution",
                steps: "vibe_verification",
                result: "No verification runner available on this host",
                artifact: "n/a",
              },
            ],
          },
          summary: "Verification unavailable on host.",
        });
        yield* settleTurn(world, {
          threadId: review1.reviewerThreadId,
          messageId: review1.promptMessageId,
          state: "completed",
        });
        yield* drainSettled;

        const after = yield* getItem(item.itemId);
        assert.strictEqual(after.status, "needs-you");
        assert.strictEqual(after.attention?.kind, "review-cap");
      }).pipe(Effect.provide(makeLayer(world)));
    },
  );

  it.effect(
    "skips Release Agent and deployment cleanly when a reviewed worktree has no changes against targetBranch, and fast-paths owner-accepted zero-drift work",
    () => {
      const world = newWorld();
      const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-noop-accept-"));
      const repo = NodePath.join(scratch, "repo");
      makeRepository(repo);
      world.workspaceRoot = repo;

      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        yield* boards.updateBoard({
          projectId,
          releaseApproval: "auto",
          autoReleaseReview: true,
          deployMode: "auto",
          deployPrompt: "Deploy the app.",
        });

        // 1. Redundant/no-change worktree passes review -> Done, release cancelled, NO deploy triggered.
        const redundant = yield* startItem(world, "Already fixed on main");
        const redundantReview = yield* handInAndOpenReview(world, redundant.itemId);
        yield* gradeAndSettle(world, redundantReview, passingGrades);
        yield* scheduler.drain;

        const doneRedundant = yield* getItem(redundant.itemId);
        assert.strictEqual(doneRedundant.status, "done");
        assert.strictEqual(doneRedundant.releaseThreadId, null);
        const snap1 = yield* boards.snapshot(projectId);
        const redundantRelease = snap1.recentReleases.find((r) =>
          r.itemIds.includes(redundant.itemId),
        );
        assert.strictEqual(redundantRelease?.status, "cancelled");
        assert.isNull(redundantRelease?.deployStatus);
        assert.ok(
          snap1.notes.some(
            (n) => n.itemId === redundant.itemId && n.text.includes("skipped deployment"),
          ),
        );

        // 2. Owner-accepted zero-drift worktree fast-forwards straight to deploy without Release Agent.
        const acceptedWork = yield* startItem(world, "Owner accepted work");
        NodeFS.writeFileSync(NodePath.join(acceptedWork.worktreePath!, "accepted.txt"), "ok\n");
        const r1 = yield* handInAndOpenReview(world, acceptedWork.itemId);
        yield* gradeAndSettle(world, r1, [
          { discipline: "Engineering", grade: "B", findings: "Minor issue." },
        ]);
        yield* boards.acceptItem({ itemId: acceptedWork.itemId, reviewId: r1.reviewId });
        yield* scheduler.drain;

        const doneAccepted = yield* getItem(acceptedWork.itemId);
        assert.strictEqual(doneAccepted.status, "done");
        assert.strictEqual(doneAccepted.releaseThreadId, null);
        const snap2 = yield* boards.snapshot(projectId);
        const acceptedRelease = snap2.recentReleases.find((r) =>
          r.itemIds.includes(acceptedWork.itemId),
        );
        assert.strictEqual(acceptedRelease?.status, "shipped");
        assert.strictEqual(acceptedRelease?.deployStatus, "queued");
        assert.ok(
          snap2.notes.some(
            (n) =>
              n.itemId === acceptedWork.itemId &&
              n.text.includes("owner-accepted commit") &&
              n.text.includes("skipped redundant Merge Agent audit"),
          ),
        );
      }).pipe(
        Effect.provide(makeLayer(world, { realGit: true })),
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true })),
        ),
      );
    },
  );

  it.effect(
    "protects a shared builder reservation across transient errors, resume and confirmed failure",
    () => {
      const world = newWorld();
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const store = yield* VibeStore;
        const scheduler = yield* VibeScheduler;
        yield* boards.updateBoard({
          projectId,
          hostResources: [
            {
              name: "GPU",
              capacity: NonNegativeInt.make(90),
              mode: "percentage",
              kind: "preset",
              presetId: "gpu",
            },
          ],
        });
        const item = yield* startItem(world, "Shared benchmark");
        yield* useUpNudges(item.itemId);
        const threadId = item.workerThreadId!;
        yield* boards.reviseItemResourceEstimates({
          threadId,
          requiredResources: [
            { resource: "GPU", amount: NonNegativeInt.make(90), unit: "percent" },
          ],
        });
        const leases = store.listItemResourceLeases(item.itemId);
        const original = (yield* leases)[0]!;
        assert.equal(original.origin, "reserved");
        assert.equal(original.amount, 90);
        // A previous command exited while the same worker continues its matrix.
        yield* store.updateResourceLease({
          leaseId: original.leaseId,
          state: "held",
          processToken: "exited",
          holderEpoch: store.runtimeEpoch,
          processObserved: true,
          grantedAt: original.grantedAt,
        });
        const tick = Effect.gen(function* () {
          yield* scheduler.drain;
          yield* TestClock.adjust(Duration.millis(VIBE_TURN_ERROR_GRACE_MS + 1000));
          yield* scheduler.drain;
        });
        yield* settleTurn(world, {
          threadId,
          messageId: item.promptMessageId!,
          state: "error",
          lastError: null,
        });
        const failedShell = world.shells.get(threadId)!;
        const host = ThreadId.make("solla-shared:builder-test");
        const context = new SharedContextState();
        context.beginHostSession(host);
        registerSharedHostChat(host, threadId);
        const heartbeat = Date.parse(item.lastWorkerActivityAt ?? item.updatedAt) + 60000;
        registerSharedHostContext(host, context, (id) => {
          const active = context.getActiveRecord(id);
          return active
            ? {
                turnId: active.requestId,
                state: "working",
                startedAt: 0,
                workerActivityAt: heartbeat,
              }
            : undefined;
        });
        try {
          context.upsertRequest({
            chatId: threadId,
            requestId: failedShell.latestTurn!.turnId,
            workingDirectory: "/tmp/test",
            mode: "default",
            message: "test",
            followUp: false,
            timestamp: 0,
          });
          yield* tick;
          assert.equal((yield* getItem(item.itemId)).status, "working");
          assert.equal(
            (yield* getItem(item.itemId)).lastWorkerActivityAt,
            DateTime.formatIso(DateTime.makeUnsafe(heartbeat)),
          );
          assert.deepEqual(
            (yield* leases).map((l) => l.leaseId),
            [original.leaseId],
          );
          context.recordCompletedRequest(threadId);
          const at = DateTime.formatIso(yield* DateTime.now);
          world.shells.set(threadId, {
            ...failedShell,
            backgroundTasks: { count: 1, startedAt: at, lastActivityAt: at },
          });
          yield* tick;
          assert.equal((yield* getItem(item.itemId)).status, "working");
          assert.equal((yield* leases)[0]?.leaseId, original.leaseId);
          world.shells.set(threadId, failedShell);
          world.liveBuilder = threadId;
          yield* tick;
          assert.equal((yield* getItem(item.itemId)).status, "working");
          assert.deepEqual(
            (yield* leases).map((l) => l.leaseId),
            [original.leaseId],
          );
          delete world.liveBuilder;
          yield* store.saveItem({
            ...(yield* getItem(item.itemId)),
            workerActivityState: "retrying",
          });
          yield* tick;
          const failed = yield* getItem(item.itemId);
          assert.equal(failed.status, "needs-you");
          assert.equal(failed.attention?.kind, "turn-failed");
          assert.isNull(failed.workerActivityState);
          assert.lengthOf(yield* leases, 0);
          const sql = yield* SqlClient.SqlClient;
          yield* sql`UPDATE vibe_items SET worker_activity_state='retrying' WHERE item_id=${item.itemId}`;
          assert.isNull((yield* getItem(item.itemId)).workerActivityState);
          world.liveBuilder = threadId;
          yield* tick;
          const resumed = yield* getItem(item.itemId);
          assert.equal(resumed.status, "working");
          assert.equal(resumed.workerActivityState, "running");
          assert.isNull(resumed.attention);
          assert.deepEqual(
            (yield* leases).map((l) => [l.resourceKey, l.state, l.threadId, l.amount]),
            [[original.resourceKey, "held", threadId, 90]],
          );
          delete world.liveBuilder;
          yield* tick;
          assert.lengthOf(yield* leases, 0);
        } finally {
          clearSharedHost(host);
        }
      }).pipe(Effect.provide(makeLayer(world)));
    },
  );

  it.effect(
    "keeps a working builder active while shell or provider background tasks are live, and recovers needs-you on live background tasks",
    () => {
      const world = newWorld();
      return Effect.gen(function* () {
        yield* setUp;
        const scheduler = yield* VibeScheduler;
        const store = yield* VibeStore;
        const item = yield* startItem(world, "Long background benchmark");
        const workerThreadId = item.workerThreadId!;

        // 1. Builder turn finishes while a shell-projected background task is running.
        const startedAt = DateTime.formatIso(yield* DateTime.now);
        yield* settleTurn(world, {
          threadId: workerThreadId,
          messageId: item.promptMessageId!,
          state: "completed",
        });
        const existingShell = world.shells.get(workerThreadId)!;
        world.shells.set(workerThreadId, {
          ...existingShell,
          session: {
            threadId: workerThreadId,
            status: "ready",
            providerName: "claudeAgent",
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: startedAt,
          },
          backgroundTasks: {
            count: 1,
            startedAt,
            lastActivityAt: startedAt,
          },
        });
        yield* scheduler.drain;
        yield* TestClock.adjust(Duration.millis(VIBE_NO_SUBMIT_GRACE_MS + 10_000));
        yield* scheduler.drain;
        assert.strictEqual((yield* getItem(item.itemId)).status, "working");

        // 2. Even past the 30-minute shell staleness window, a live provider session
        // reporting activeBackgroundTaskCount > 0 keeps the builder working.
        world.liveBackgroundTaskThread = workerThreadId;
        yield* TestClock.adjust(Duration.minutes(45));
        yield* scheduler.drain;
        yield* TestClock.adjust(Duration.millis(VIBE_NO_SUBMIT_GRACE_MS + 10_000));
        yield* scheduler.drain;
        assert.strictEqual((yield* getItem(item.itemId)).status, "working");

        // 3. Once both background task signals end without a hand-in, the stop counts as one.
        world.liveBackgroundTaskThread = undefined;
        world.shells.set(workerThreadId, {
          ...world.shells.get(workerThreadId)!,
          backgroundTasks: null,
        });
        yield* scheduler.drain;
        yield* TestClock.adjust(Duration.millis(VIBE_NO_SUBMIT_GRACE_MS + 10_000));
        yield* scheduler.drain;
        const nudged = yield* getItem(item.itemId);
        assert.strictEqual(nudged.status, "working");
        assert.strictEqual(nudged.builderNudges, 1);
        assert.lengthOf(turnStarts(world), 2);
        yield* useUpNudges(item.itemId);
        yield* settleTurn(world, {
          threadId: workerThreadId,
          messageId: nudged.promptMessageId!,
          state: "completed",
        });
        yield* drainSettled;
        yield* TestClock.adjust(Duration.millis(VIBE_NO_SUBMIT_GRACE_MS));
        yield* scheduler.drain;
        const stalled = yield* getItem(item.itemId);
        assert.strictEqual(stalled.status, "needs-you");
        assert.strictEqual(stalled.attention?.kind, "no-submit");

        // 4. If live background tasks appear on a needs-you builder, reconcileNeedsYou resumes it.
        const resumedAt = DateTime.formatIso(yield* DateTime.now);
        world.shells.set(workerThreadId, {
          ...world.shells.get(workerThreadId)!,
          backgroundTasks: {
            count: 1,
            startedAt: resumedAt,
            lastActivityAt: resumedAt,
          },
        });
        yield* scheduler.drain;
        const recovered = Option.getOrThrow(yield* store.getItem(item.itemId));
        assert.strictEqual(recovered.status, "working");
      }).pipe(Effect.provide(makeLayer(world)));
    },
  );
});
