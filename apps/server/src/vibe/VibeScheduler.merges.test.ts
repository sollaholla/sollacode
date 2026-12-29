// @effect-diagnostics nodeBuiltinImport:off - The worktree test builds a throwaway git repository in a temp directory.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import {
  CommandId,
  NonNegativeInt,
  VibeHostResourceName,
  VibeReleaseId,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  VIBE_ADVISOR_THREAD_ID_PREFIX,
  VIBE_DEPLOY_THREAD_ID_PREFIX,
  VibeItemId,
  type ModelSelection,
  type OrchestrationThreadShell,
} from "@t3tools/contracts";
import { isVibeMergeCancelled } from "@t3tools/shared/vibe";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { VibeStore, type VibeItemRecord } from "../persistence/Services/VibeStore.ts";
import { HOST_MEMORY_CACHE_MS } from "./hostMemory.ts";
import { VIBE_PROMPT_START_STALL_MS, VibeBoards } from "./VibeBoards.ts";
import {
  VIBE_MERGE_STALL_MS,
  VIBE_MERGE_STEP_FAILURE_LIMIT,
  VIBE_MERGE_WAIT_NOTE_MS,
  VIBE_SCHEDULER_STEP_TIMEOUT_MS,
  VIBE_TURN_ERROR_GRACE_MS,
  VibeScheduler,
} from "./VibeScheduler.ts";
import {
  type World,
  deployRecoveryFixture,
  drainSettled,
  failingGrades,
  getItem,
  gradeAndSettle,
  handInAndOpenReview,
  inspectionRepairReview,
  lastTurnStart,
  launchTestDeploy,
  passingGrades,
  projectId,
  runGit,
  settleTurn,
  spaceWaitOf,
  startItem,
  turnStarts,
} from "./VibeScheduler.test-fixture.ts";

describe("VibeScheduler stuck merges and abandoned deploys", () => {
  const git = (cwd: string, ...args: Array<string>) => {
    const result = runGit(cwd, args);
    assert.strictEqual(result.exitCode, 0, result.stderr);
    return result.stdout.trim();
  };

  /** An owner-accepted item whose merge has started but not yet run a scheduler step. */
  const mergingItem = Effect.fn("test.mergingItem")(function* (world: World, title: string) {
    const boards = yield* VibeBoards;
    const item = yield* startItem(world, title);
    assert.ok(item.worktreePath);
    NodeFS.writeFileSync(NodePath.join(item.worktreePath, `${item.itemId}.txt`), `${title}\n`);
    const review = yield* handInAndOpenReview(world, item.itemId);
    yield* gradeAndSettle(world, review, failingGrades);
    const accepted = yield* boards.acceptItem({ itemId: item.itemId });
    assert.strictEqual(accepted.status, "merging");
    const merging = yield* getItem(item.itemId);
    assert.ok(merging.acceptedReleaseId);
    return { ...merging, worktreePath: item.worktreePath };
  });

  const noteTexts = (itemId: VibeItemId) =>
    Effect.gen(function* () {
      const store = yield* VibeStore;
      return (yield* store.listItemNotes(itemId, 50)).map((entry) => entry.text);
    });

  it.effect(
    "cancels a merge without touching the target, and Retry merge resumes the owner-approved merge",
    () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const scheduler = yield* VibeScheduler;
          const repo = world.workspaceRoot;
          const item = yield* mergingItem(world, "Add a footer");
          const mainBefore = git(repo, "rev-parse", "main");
          const headBefore = git(item.worktreePath, "rev-parse", "HEAD");

          const refusedDelete = yield* Effect.flip(boards.deleteItem(item.itemId));
          assert.strictEqual(refusedDelete._tag, "VibeInvalidRequestError");
          assert.include(refusedDelete.detail, "Cancel the merge first");

          const cancelled = yield* boards.cancelMerge(item.itemId, { kind: "owner" });
          assert.strictEqual(cancelled.status, "needs-you");
          assert.strictEqual(cancelled.attention?.kind, "merge-blocked");
          assert.isTrue(isVibeMergeCancelled(cancelled));
          assert.include(cancelled.attention?.message ?? "", "Nothing landed");

          // The scheduler leaves a cancelled merge alone.
          yield* scheduler.drain;
          const after = yield* getItem(item.itemId);
          assert.strictEqual(after.status, "needs-you");
          assert.strictEqual(after.acceptedReleaseId, item.acceptedReleaseId);
          assert.strictEqual(after.ownerAcceptedFingerprint, item.ownerAcceptedFingerprint);
          assert.strictEqual(after.releaseApprovedAt, item.releaseApprovedAt);
          assert.strictEqual(git(repo, "rev-parse", "main"), mainBefore);
          assert.strictEqual(git(item.worktreePath, "rev-parse", "HEAD"), headBefore);
          assert.isTrue(NodeFS.existsSync(item.worktreePath));
          const store = yield* VibeStore;
          const acceptedRelease = () =>
            store
              .getRelease(item.acceptedReleaseId as VibeReleaseId)
              .pipe(Effect.map(Option.getOrThrow));
          // Its release is parked, not left reading "Shipping…".
          assert.strictEqual((yield* acceptedRelease()).status, "changes-requested");

          const again = yield* Effect.flip(boards.cancelMerge(item.itemId, { kind: "owner" }));
          assert.strictEqual(again._tag, "VibeInvalidRequestError");
          assert.include(again.detail, "not merging");

          // Retry merge lands the same accepted work.
          const retried = yield* boards.retryItem(item.itemId, "front");
          assert.strictEqual(retried.status, "merging");
          yield* scheduler.drain;
          const done = yield* getItem(item.itemId);
          assert.strictEqual(done.status, "done");
          assert.ok(done.mergedCommit);
          assert.strictEqual(git(repo, "rev-parse", "main"), done.mergedCommit);
          assert.strictEqual((yield* acceptedRelease()).status, "shipped");
        }),
      ),
  );

  it.effect("a cancel that arrives while a merge step is running never moves the target", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const scheduler = yield* VibeScheduler;
        const repo = world.workspaceRoot;
        const item = yield* mergingItem(world, "Add a header");
        const mainBefore = git(repo, "rev-parse", "main");

        // Hold the merge step on its first Git call in the item's worktree.
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let paused = false;
        world.onGitExecute = ({ cwd }) =>
          !paused && NodePath.resolve(cwd) === NodePath.resolve(item.worktreePath)
            ? Effect.gen(function* () {
                paused = true;
                yield* Deferred.succeed(entered, undefined);
                yield* Deferred.await(release);
              })
            : Effect.void;
        const pass = yield* Effect.forkChild(scheduler.drain);
        yield* Deferred.await(entered);

        // Cancel does not wait for the merge lock the running step holds.
        const cancelled = yield* boards.cancelMerge(item.itemId, { kind: "owner" });
        assert.strictEqual(cancelled.status, "needs-you");
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(pass);
        world.onGitExecute = undefined;

        const after = yield* getItem(item.itemId);
        assert.strictEqual(after.status, "needs-you");
        assert.isTrue(isVibeMergeCancelled(after));
        assert.strictEqual(git(repo, "rev-parse", "main"), mainBefore);
      }),
    ),
  );

  it.effect(
    "a deploy that fails while a merge step is running keeps that merge off the target",
    () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const scheduler = yield* VibeScheduler;
          const repo = world.workspaceRoot;
          const deploy = yield* launchTestDeploy("v5.1.0");
          const item = yield* mergingItem(world, "Add a banner");
          const mainBefore = git(repo, "rev-parse", "main");

          // Hold the merge step on its first Git call in the item's worktree, past its hold check.
          const entered = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          let paused = false;
          world.onGitExecute = ({ cwd }) =>
            !paused && NodePath.resolve(cwd) === NodePath.resolve(item.worktreePath)
              ? Effect.gen(function* () {
                  paused = true;
                  yield* Deferred.succeed(entered, undefined);
                  yield* Deferred.await(release);
                })
              : Effect.void;
          const pass = yield* Effect.forkChild(scheduler.drain);
          yield* Deferred.await(entered);
          yield* boards.submitDeployResult({
            threadId: deploy.threadId,
            status: "failed",
            failureCategory: "build",
            summary: "Build failed.",
          });
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(pass);
          world.onGitExecute = undefined;
          yield* scheduler.drain;

          const held = yield* getItem(item.itemId);
          assert.strictEqual(held.status, "merging");
          assert.isNull(held.mergedCommit);
          assert.strictEqual(git(repo, "rev-parse", "main"), mainBefore);

          // Lifting the hold lets the same merge land.
          const recovery = (yield* boards.snapshot(projectId)).items.find(
            (entry) => entry.deployRecovery,
          );
          assert.ok(recovery);
          yield* boards.moveItem({ itemId: recovery.itemId, beforeItemId: null });
          yield* boards.reconcilePendingInterrupts;
          yield* boards.decideHold(
            {
              itemId: recovery.itemId,
              decision: "veto",
              expectedFailedAt: recovery.deployRecovery!.failedAt,
            },
            "The owner",
          );
          yield* scheduler.drain;
          const done = yield* getItem(item.itemId);
          assert.strictEqual(done.status, "done");
          assert.strictEqual(git(repo, "rev-parse", "main"), done.mergedCommit);
        }),
      ),
  );

  it.effect(
    "a release audit running when a deploy fails keeps its slot, so the repair waits for it to end",
    () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const scheduler = yield* VibeScheduler;
          const repo = world.workspaceRoot;
          const agents = boards
            .slotHolders()
            .pipe(Effect.map((holders) => holders.map((holder) => holder.itemId)));
          const passes = Effect.gen(function* () {
            yield* boards.reconcilePendingInterrupts;
            yield* scheduler.drain;
            yield* scheduler.drain;
            yield* scheduler.drain;
          });
          yield* boards.updateBoard({
            projectId,
            maxConcurrentAgents: 1,
            autoReleaseReview: true,
          });
          const deploy = yield* launchTestDeploy("v5.2.0");
          const audited = yield* mergingItem(world, "Add a sidebar");
          // Main moving on makes the merge need its Release Agent.
          git(repo, "commit", "--allow-empty", "--message", "Unrelated work");
          yield* scheduler.drain;
          const auditing = yield* getItem(audited.itemId);
          assert.strictEqual(auditing.status, "merging");
          assert.ok(auditing.releaseThreadId && auditing.releasePromptMessageId);
          const releaseThreadId = auditing.releaseThreadId;
          const mainBefore = git(repo, "rev-parse", "main");

          // The audit's prompt is sent, but its turn has not started yet. Because the only slot
          // is held by the protected release audit, the repair cannot preempt it and waits.
          const sentBefore = world.commands.length;
          yield* boards.submitDeployResult({
            threadId: deploy.threadId,
            status: "failed",
            failureCategory: "build",
            summary: "Build failed.",
          });
          yield* passes;
          const repair = (yield* boards.snapshot(projectId)).items.find(
            (item) => item.deployRecovery,
          );
          assert.ok(repair?.deployRecovery);
          assert.strictEqual(repair.status, "queued");
          assert.sameMembers(yield* agents, [audited.itemId]);
          assert.isTrue(
            (yield* noteTexts(repair.itemId)).some((text) =>
              text.includes(
                "If all agent slots are full, Vibe pauses a safely pausable running item to start it immediately",
              ),
            ),
          );

          // The turn runs on. Neither pickup nor Escalate starts a second agent.
          const shell = world.shells.get(releaseThreadId);
          assert.ok(shell);
          world.shells.set(releaseThreadId, {
            ...shell,
            latestTurn: { turnId: TurnId.make("audit-turn"), state: "running" } as never,
          });
          yield* TestClock.adjust(Duration.millis(VIBE_PROMPT_START_STALL_MS + 1));
          yield* passes;
          assert.strictEqual((yield* getItem(repair.itemId)).status, "queued");
          assert.sameMembers(yield* agents, [audited.itemId]);
          const refused = yield* Effect.flip(
            boards.decideHold(
              {
                itemId: repair.itemId,
                decision: "escalate",
                expectedFailedAt: repair.deployRecovery.failedAt,
              },
              "The owner",
            ),
          );
          assert.include(refused.message, "All 1 agent slot is currently busy");
          const during = yield* boards.snapshot(projectId);
          assert.isTrue(
            during.items.find((item) => item.itemId === audited.itemId)?.releaseAuditRunning,
          );
          const counts = (yield* boards.overview).boards.find(
            (entry) => entry.projectId === projectId,
          )?.counts;
          assert.strictEqual(counts?.merging, 1);
          assert.strictEqual(counts?.working, 0);

          // Approving does not end the turn, so the slot stays taken until the chat stops.
          yield* boards.submitReleaseDecision({
            threadId: releaseThreadId,
            verdict: "approve",
            summary: "Ready to land.",
          });
          yield* passes;
          assert.strictEqual((yield* getItem(repair.itemId)).status, "queued");
          assert.sameMembers(yield* agents, [audited.itemId]);

          // The chat stops. Its slot goes to the repair, and the approved merge still waits.
          yield* settleTurn(world, {
            threadId: releaseThreadId,
            messageId: auditing.releasePromptMessageId,
            state: "interrupted",
          });
          yield* passes;
          const fixing = yield* getItem(repair.itemId);
          assert.strictEqual(fixing.status, "working");
          assert.ok(fixing.worktreePath);
          assert.sameMembers(yield* agents, [repair.itemId]);
          assert.isUndefined(
            (yield* boards.snapshot(projectId)).items.find((item) => item.itemId === audited.itemId)
              ?.releaseAuditRunning,
          );
          assert.deepStrictEqual(
            world.commands
              .slice(sentBefore)
              .filter((command) => command.type === "thread.turn.interrupt"),
            [],
          );
          assert.strictEqual((yield* getItem(audited.itemId)).status, "merging");
          assert.strictEqual(git(repo, "rev-parse", "main"), mainBefore);

          // The repair lands first, and the approved merge lands on top of it.
          NodeFS.writeFileSync(NodePath.join(fixing.worktreePath, "deploy-fix.txt"), "Fixed\n");
          const fixReview = yield* inspectionRepairReview(world, repair.itemId);
          yield* gradeAndSettle(world, fixReview, passingGrades);
          yield* passes;
          const landed = yield* getItem(repair.itemId);
          assert.strictEqual(landed.status, "done");
          assert.ok(landed.mergedCommit);
          yield* passes;
          const merged = yield* getItem(audited.itemId);
          assert.strictEqual(merged.status, "done");
          assert.ok(merged.mergedCommit);
          assert.strictEqual(git(repo, "rev-parse", "main"), merged.mergedCommit);
          git(repo, "merge-base", "--is-ancestor", landed.mergedCommit, merged.mergedCommit);
        }),
      ),
  );

  it.effect(
    "stopping a release audit whose prompt never arrived frees its slot for the repair",
    () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const scheduler = yield* VibeScheduler;
          const sql = yield* SqlClient.SqlClient;
          yield* boards.updateBoard({
            projectId,
            maxConcurrentAgents: 1,
            autoReleaseReview: true,
          });
          const deploy = yield* launchTestDeploy("v5.4.0");
          const audited = yield* mergingItem(world, "Add a sidebar");
          git(world.workspaceRoot, "commit", "--allow-empty", "--message", "Unrelated work");
          yield* scheduler.drain;
          const { releaseThreadId, releasePromptMessageId } = yield* getItem(audited.itemId);
          assert.ok(releaseThreadId && releasePromptMessageId);
          const now = DateTime.formatIso(yield* DateTime.now);
          yield* sql`
            INSERT INTO thread_work_obligations
              (obligation_id, thread_id, source_turn_id, kind, state, provider_instance_id,
               created_at, updated_at)
            VALUES (${releasePromptMessageId}, ${releaseThreadId},
              ${`turn-start:${releasePromptMessageId}`}, 'active-turn-recovery', 'pending', 'codex',
              ${now}, ${now})
          `;
          yield* boards.submitDeployResult({
            threadId: deploy.threadId,
            status: "failed",
            failureCategory: "build",
            summary: "Build failed.",
          });
          // The delivery is still owed however long it takes, so the agent may yet start.
          yield* TestClock.adjust(Duration.millis(VIBE_PROMPT_START_STALL_MS + 1));
          yield* scheduler.drain;
          yield* scheduler.drain;
          const repair = (yield* boards.snapshot(projectId)).items.find(
            (item) => item.deployRecovery,
          );
          assert.ok(repair);
          assert.strictEqual(repair.status, "queued");

          // Stop cancels the delivery.
          yield* sql`
            UPDATE thread_work_obligations SET state = 'cancelled'
            WHERE obligation_id = ${releasePromptMessageId}
          `;
          yield* scheduler.drain;
          yield* scheduler.drain;
          assert.strictEqual((yield* getItem(repair.itemId)).status, "working");
          assert.strictEqual((yield* getItem(audited.itemId)).status, "merging");
          assert.deepStrictEqual(
            (yield* boards.slotHolders()).map((holder) => holder.itemId),
            [repair.itemId],
          );
        }),
      ),
  );

  for (const scope of ["ticket", "board"] as const) {
    it.effect(
      `switching the ${scope} model of a Builder paused on a usage limit lets the repair start`,
      () =>
        deployRecoveryFixture((world) =>
          Effect.gen(function* () {
            const boards = yield* VibeBoards;
            const scheduler = yield* VibeScheduler;
            const store = yield* VibeStore;
            const deploy = yield* launchTestDeploy("v5.3.0");
            const item = yield* startItem(world, "Add a search box");
            const running = yield* getItem(item.itemId);
            yield* store.saveItem({
              ...running,
              status: "needs-you",
              attention: {
                kind: "usage-limit",
                message: "Builder paused on a usage limit: try again later.",
                at: running.updatedAt,
              },
            });
            yield* boards.submitDeployResult({
              threadId: deploy.threadId,
              status: "failed",
              failureCategory: "build",
              summary: "Build failed.",
            });
            yield* scheduler.drain;
            yield* scheduler.drain;
            const repair = (yield* boards.snapshot(projectId)).items.find(
              (entry) => entry.deployRecovery,
            );
            assert.ok(repair);
            assert.strictEqual(repair.status, "queued");

            const model: ModelSelection = {
              instanceId: ProviderInstanceId.make("antigravity"),
              model: "gemini-4-neon",
              options: [{ id: "effort", value: "medium" }],
            };
            yield* scope === "ticket"
              ? boards.updateItem({ itemId: item.itemId, builderModelSelection: model })
              : boards.updateBoard({ projectId, modelSelection: model });
            const revived = yield* getItem(item.itemId);
            assert.strictEqual(revived.status, "queued");
            assert.isNull(revived.attention);
            yield* scheduler.drain;
            yield* scheduler.drain;
            assert.strictEqual((yield* getItem(repair.itemId)).status, "working");
            assert.strictEqual((yield* getItem(item.itemId)).status, "queued");
          }),
        ),
    );
  }

  it.effect("records a merge that landed as the owner cancelled it as landed", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const scheduler = yield* VibeScheduler;
        const store = yield* VibeStore;
        const repo = world.workspaceRoot;
        const item = yield* mergingItem(world, "Add a sidebar");

        // Hold the step at the landing's first ancestry check, after it checked
        // the worktree's status. The already-landed check before it asks its
        // ancestry questions without reading the status while nothing has landed.
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let checkedStatus = false;
        let paused = false;
        world.onGitExecute = ({ cwd, args }) => {
          if (args[0] === "status" && NodePath.resolve(cwd) === NodePath.resolve(item.worktreePath))
            checkedStatus = true;
          return !paused && checkedStatus && args[0] === "merge-base" && args[1] === "--is-ancestor"
            ? Effect.gen(function* () {
                paused = true;
                yield* Deferred.succeed(entered, undefined);
                yield* Deferred.await(release);
              })
            : Effect.void;
        };
        const pass = yield* Effect.forkChild(scheduler.drain);
        yield* Deferred.await(entered);
        yield* boards.cancelMerge(item.itemId, { kind: "owner" });
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(pass);
        world.onGitExecute = undefined;

        const done = yield* getItem(item.itemId);
        assert.strictEqual(done.status, "done");
        assert.isNull(done.attention);
        assert.ok(done.mergedCommit);
        assert.strictEqual(git(repo, "rev-parse", "main"), done.mergedCommit);
        assert.isTrue(
          (yield* noteTexts(item.itemId)).some((text) =>
            text.includes("before the cancel took effect"),
          ),
        );
        const releaseRecord = Option.getOrThrow(
          yield* store.getRelease(item.acceptedReleaseId as VibeReleaseId),
        );
        assert.deepInclude(releaseRecord.memberOutcomes ?? [], {
          itemId: item.itemId,
          status: "landed",
          commit: done.mergedCommit,
        });
      }),
    ),
  );

  /**
   * Moves main to the item's work outside Vibe's records, like a merge step that
   * landed and then timed out, failed or was cut off by a restart.
   */
  const landUnrecorded = (world: World, worktreePath: string) => {
    git(worktreePath, "add", "--all");
    git(worktreePath, "commit", "--allow-empty", "--message", "Item work");
    const head = git(worktreePath, "rev-parse", "HEAD");
    git(world.workspaceRoot, "merge", "--ff-only", head);
    return head;
  };

  /** Puts a merging item in Needs you the way a timed-out merge step does. */
  const stopMerge = (itemId: VibeItemId) =>
    Effect.gen(function* () {
      const store = yield* VibeStore;
      const merging = yield* getItem(itemId);
      assert.strictEqual(merging.status, "merging");
      yield* store.saveItem({
        ...merging,
        status: "needs-you",
        attention: {
          kind: "merge-blocked",
          message: "Merging into main did not finish within 12 minutes and was stopped.",
          at: merging.updatedAt,
        },
      });
    });

  const landedOutcome = (item: VibeItemRecord) =>
    Effect.gen(function* () {
      const store = yield* VibeStore;
      const release = Option.getOrThrow(
        yield* store.getRelease(item.acceptedReleaseId as VibeReleaseId),
      );
      return release.memberOutcomes?.find((member) => member.itemId === item.itemId);
    });

  it.effect(
    "Retry on a merge that already landed records it as merged without another audit or merge",
    () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const scheduler = yield* VibeScheduler;
          const repo = world.workspaceRoot;
          const item = yield* mergingItem(world, "Add a status bar");
          const landed = landUnrecorded(world, item.worktreePath);
          yield* stopMerge(item.itemId);

          const retried = yield* boards.retryItem(item.itemId, "front");
          assert.strictEqual(retried.status, "done");
          assert.isNull(retried.attention);
          assert.strictEqual(retried.mergedCommit, landed);
          const notes = yield* noteTexts(item.itemId);
          assert.isFalse(notes.some((text) => text.startsWith("Retrying")));
          assert.isTrue(notes.some((text) => text.includes("already landed at")));
          assert.deepStrictEqual(yield* landedOutcome(item), {
            itemId: item.itemId,
            status: "landed",
            commit: landed,
          });

          // Nothing is left for the scheduler to merge or audit.
          yield* scheduler.drain;
          const done = yield* getItem(item.itemId);
          assert.strictEqual(done.status, "done");
          assert.isNull(done.releaseThreadId);
          assert.strictEqual(git(repo, "rev-parse", "main"), landed);
        }),
      ),
  );

  it.effect(
    "Retry on an already-landed merge priority records it as merged and clears its hold and merge resolution",
    () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const store = yield* VibeStore;
          const item = yield* mergingItem(world, "Fix auth race");
          const landed = landUnrecorded(world, item.worktreePath);
          yield* stopMerge(item.itemId);
          const stopped = yield* getItem(item.itemId);
          yield* store.saveItem({
            ...stopped,
            mergePriority: true,
            mergeResolution: {
              source: "release-kickback",
              targetBranch: "main",
              conflictFiles: [],
              reviewedCommit: null,
              detail: "Merging conflicts with main.",
              since: stopped.updatedAt,
            },
          });
          assert.strictEqual((yield* boards.activationGate(projectId)).blockerId, item.itemId);

          const retried = yield* boards.retryItem(item.itemId, "front");
          assert.strictEqual(retried.status, "done");
          assert.strictEqual(retried.mergedCommit, landed);
          assert.strictEqual(retried.mergePriority, false);
          assert.isNull(retried.mergeResolution ?? null);
          const done = yield* getItem(item.itemId);
          assert.strictEqual(done.mergePriority, false);
          assert.isNull(done.mergeResolution ?? null);
          assert.isNull((yield* boards.activationGate(projectId)).blockerId);
        }),
      ),
  );

  it.effect("a merging item whose merge already landed is recorded as landed", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        const scheduler = yield* VibeScheduler;
        const repo = world.workspaceRoot;
        const item = yield* mergingItem(world, "Add a breadcrumb");
        const landed = landUnrecorded(world, item.worktreePath);

        yield* scheduler.drain;
        const done = yield* getItem(item.itemId);
        assert.strictEqual(done.status, "done");
        assert.strictEqual(done.mergedCommit, landed);
        assert.strictEqual(git(repo, "rev-parse", "main"), landed);
        // A real landing, not an empty merge that skips deployment.
        assert.deepStrictEqual(yield* landedOutcome(item), {
          itemId: item.itemId,
          status: "landed",
          commit: landed,
        });
        const notes = yield* noteTexts(item.itemId);
        assert.isTrue(notes.some((text) => text.includes("its merge landed before it stopped")));
        assert.isFalse(notes.some((text) => text.includes("skipped deployment")));
      }),
    ),
  );

  it.effect("Retry on a stopped merge that never landed still merges it", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const scheduler = yield* VibeScheduler;
        const repo = world.workspaceRoot;
        const item = yield* mergingItem(world, "Add a tooltip");
        const mainBefore = git(repo, "rev-parse", "main");
        yield* stopMerge(item.itemId);

        const retried = yield* boards.retryItem(item.itemId, "front");
        assert.strictEqual(retried.status, "merging");
        assert.strictEqual(git(repo, "rev-parse", "main"), mainBefore);
        yield* scheduler.drain;
        const done = yield* getItem(item.itemId);
        assert.strictEqual(done.status, "done");
        assert.ok(done.mergedCommit);
        assert.notStrictEqual(done.mergedCommit, mainBefore);
        assert.strictEqual(git(repo, "rev-parse", "main"), done.mergedCommit);
        assert.deepStrictEqual(yield* landedOutcome(item), {
          itemId: item.itemId,
          status: "landed",
          commit: done.mergedCommit,
        });
      }),
    ),
  );

  it.effect("an item branch only fast-forwarded to main still finishes as an empty merge", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const scheduler = yield* VibeScheduler;
        const repo = world.workspaceRoot;
        yield* boards.updateBoard({ projectId, releaseApproval: "auto" });
        const item = yield* startItem(world, "Already done by its prerequisite");
        assert.ok(item.worktreePath);
        // A prerequisite lands on main and the Builder fast-forwards to it,
        // making no commits of its own, so its branch tip is already on main.
        git(repo, "commit", "--allow-empty", "--message", "Prerequisite");
        git(item.worktreePath, "merge", "--ff-only", "main");
        const review = yield* handInAndOpenReview(world, item.itemId);
        yield* gradeAndSettle(world, review, passingGrades);

        yield* scheduler.drain;
        const done = yield* getItem(item.itemId);
        assert.strictEqual(done.status, "done");
        assert.strictEqual(done.mergedCommit, git(repo, "rev-parse", "main"));
        const notes = yield* noteTexts(item.itemId);
        assert.isTrue(notes.some((text) => text.includes("skipped deployment")));
        assert.isFalse(notes.some((text) => text.includes("its merge landed before it stopped")));
      }),
    ),
  );

  it.effect("a merge step that keeps failing goes to Needs you with the error", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        const scheduler = yield* VibeScheduler;
        const repo = world.workspaceRoot;
        const item = yield* mergingItem(world, "Add a banner");
        const mainBefore = git(repo, "rev-parse", "main");
        world.onGitExecute = ({ cwd }) =>
          NodePath.resolve(cwd) === NodePath.resolve(item.worktreePath)
            ? Effect.die(new Error("disk I/O error"))
            : Effect.void;
        for (let pass = 1; pass < VIBE_MERGE_STEP_FAILURE_LIMIT; pass++) {
          yield* scheduler.drain;
          assert.strictEqual((yield* getItem(item.itemId)).status, "merging");
        }
        yield* scheduler.drain;
        world.onGitExecute = undefined;
        const blocked = yield* getItem(item.itemId);
        assert.strictEqual(blocked.status, "needs-you");
        assert.strictEqual(blocked.attention?.kind, "merge-blocked");
        assert.include(
          blocked.attention?.message ?? "",
          `failed ${VIBE_MERGE_STEP_FAILURE_LIMIT} times in a row`,
        );
        assert.include(blocked.attention?.message ?? "", "disk I/O error");
        assert.strictEqual(git(repo, "rev-parse", "main"), mainBefore);
      }),
    ),
  );

  it.effect("a merge that cannot proceed says why, then goes to Needs you", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const scheduler = yield* VibeScheduler;
        const item = yield* mergingItem(world, "Add a toolbar");
        world.hideProject = true;
        const waitNote = (texts: ReadonlyArray<string>) =>
          texts.filter((text) => text.startsWith("Still merging:"));

        yield* scheduler.drain;
        assert.strictEqual((yield* getItem(item.itemId)).status, "merging");
        assert.deepStrictEqual(waitNote(yield* noteTexts(item.itemId)), []);

        yield* TestClock.adjust(Duration.millis(VIBE_MERGE_WAIT_NOTE_MS));
        yield* scheduler.drain;
        yield* scheduler.drain;
        const noted = waitNote(yield* noteTexts(item.itemId));
        assert.strictEqual(noted.length, 1, "one note per wait, not one per pass");
        assert.include(noted[0], "project folder could not be opened");
        assert.strictEqual((yield* getItem(item.itemId)).status, "merging");

        yield* TestClock.adjust(Duration.millis(VIBE_MERGE_STALL_MS));
        yield* scheduler.drain;
        const blocked = yield* getItem(item.itemId);
        assert.strictEqual(blocked.status, "needs-you");
        assert.strictEqual(blocked.attention?.kind, "merge-blocked");
        assert.include(blocked.attention?.message ?? "", "without progress");
        assert.include(blocked.attention?.message ?? "", "Retry merge");

        world.hideProject = false;
        yield* boards.retryItem(item.itemId, "front");
        yield* scheduler.drain;
        assert.strictEqual((yield* getItem(item.itemId)).status, "done");
      }),
    ),
  );

  it.effect(
    "a merge step that hangs goes to Needs you, and a retry during the hang is bounded too",
    () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const scheduler = yield* VibeScheduler;
          const repo = world.workspaceRoot;
          const item = yield* mergingItem(world, "Add a footer link");
          const mainBefore = git(repo, "rev-parse", "main");
          const entered = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined));
          let hung = false;
          world.onGitExecute = ({ cwd }) =>
            !hung && NodePath.resolve(cwd) === NodePath.resolve(item.worktreePath)
              ? Effect.gen(function* () {
                  hung = true;
                  yield* Deferred.succeed(entered, undefined);
                  yield* Effect.uninterruptible(Deferred.await(release));
                })
              : Effect.void;
          const pass = yield* Effect.forkChild(scheduler.drain);
          yield* Deferred.await(entered);
          yield* TestClock.adjust(Duration.millis(VIBE_SCHEDULER_STEP_TIMEOUT_MS));
          yield* Fiber.join(pass);
          const timedOut = yield* getItem(item.itemId);
          assert.strictEqual(timedOut.status, "needs-you");
          assert.include(timedOut.attention?.message ?? "", "did not finish within");

          // Retried while the stuck step still runs: the wait is named, then bounded.
          assert.strictEqual((yield* boards.retryItem(item.itemId, "front")).status, "merging");
          yield* scheduler.drain;
          yield* TestClock.adjust(Duration.millis(VIBE_MERGE_WAIT_NOTE_MS));
          yield* scheduler.drain;
          yield* scheduler.drain;
          assert.deepStrictEqual(
            (yield* noteTexts(item.itemId)).filter((text) => text.startsWith("Still merging:")),
            ["Still merging: its previous merge step has not finished yet."],
          );
          assert.strictEqual((yield* getItem(item.itemId)).status, "merging");
          yield* TestClock.adjust(Duration.millis(VIBE_MERGE_STALL_MS));
          yield* scheduler.drain;
          const bounded = yield* getItem(item.itemId);
          assert.strictEqual(bounded.status, "needs-you");
          assert.include(bounded.attention?.message ?? "", "without progress");
          assert.strictEqual(git(repo, "rev-parse", "main"), mainBefore);

          // Once the stuck step ends it sees the item stopped and leaves main alone.
          yield* Deferred.succeed(release, undefined);
          for (let i = 0; i < 6; i++) yield* Effect.yieldNow;
          world.onGitExecute = undefined;
          yield* scheduler.drain;
          assert.strictEqual(git(repo, "rev-parse", "main"), mainBefore);
          assert.strictEqual((yield* getItem(item.itemId)).status, "needs-you");
        }).pipe(Effect.scoped),
      ),
  );

  it.effect(
    "a merge waiting on the shared Release Agent chat names the item holding it and never times out",
    () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const scheduler = yield* VibeScheduler;
          yield* boards.updateBoard({ projectId, autoReleaseReview: true });
          const holder = yield* mergingItem(world, "Audit holder");
          // A moved target needs a real audit rather than a fast-forward.
          git(world.workspaceRoot, "commit", "--allow-empty", "--message", "target moved");
          const waiting = yield* mergingItem(world, "Waiting item");
          // The holder's audit is now running on the shared Release Agent chat.
          const auditing = yield* getItem(holder.itemId);
          assert.strictEqual(auditing.status, "merging");
          assert.ok(auditing.releaseThreadId);
          const sharedShell = world.shells.get(auditing.releaseThreadId);
          assert.ok(sharedShell);
          world.shells.set(auditing.releaseThreadId, {
            ...sharedShell,
            latestTurn: { state: "running" } as NonNullable<OrchestrationThreadShell["latestTurn"]>,
          });
          git(world.workspaceRoot, "commit", "--allow-empty", "--message", "target moved again");

          yield* scheduler.drain;
          yield* TestClock.adjust(Duration.millis(VIBE_MERGE_WAIT_NOTE_MS));
          yield* scheduler.drain;
          const notes = (yield* noteTexts(waiting.itemId)).filter((text) =>
            text.startsWith("Still merging:"),
          );
          assert.deepStrictEqual(notes, [
            'Still merging: the shared Merge Agent chat is auditing "Audit holder" first.',
          ]);

          yield* TestClock.adjust(Duration.millis(VIBE_MERGE_STALL_MS + 60_000));
          yield* scheduler.drain;
          assert.strictEqual((yield* getItem(waiting.itemId)).status, "merging");
          assert.strictEqual((yield* getItem(holder.itemId)).status, "merging");
        }),
      ),
  );

  it.effect(
    "the stuck recovery item from the report can be cancelled, then abandoned and deleted",
    () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const scheduler = yield* VibeScheduler;
          const store = yield* VibeStore;
          const deploy = yield* launchTestDeploy("v1.0.17");
          yield* boards.submitDeployResult({
            threadId: deploy.threadId,
            status: "failed",
            summary: "Rollout failed.",
            error: "Exit code 1",
            failureCategory: "rollout",
          });
          yield* scheduler.drain;
          yield* scheduler.drain;
          const created = (yield* boards.snapshot(projectId)).items.find(
            (entry) => entry.deployRecovery?.releaseId === deploy.releaseId,
          );
          assert.ok(created?.worktreePath);

          // As on the reported board: the owner stopped it, retried it at the end of
          // the queue (dropping merge priority), and accepted a failing round as-is.
          const running = yield* getItem(created.itemId);
          yield* store.saveItem({
            ...running,
            status: "needs-you",
            attention: { kind: "stopped", message: "Stopped.", at: running.updatedAt },
          });
          yield* boards.retryItem(created.itemId, "end");
          yield* scheduler.drain;
          yield* scheduler.drain;
          const restarted = yield* getItem(created.itemId);
          assert.strictEqual(restarted.status, "working");
          assert.isFalse(restarted.mergePriority);
          assert.ok(restarted.worktreePath);
          NodeFS.writeFileSync(NodePath.join(restarted.worktreePath, "fix.txt"), "attempt\n");
          const review = yield* inspectionRepairReview(world, created.itemId);
          yield* gradeAndSettle(world, review, failingGrades);
          const accepted = yield* boards.acceptItem({ itemId: created.itemId });
          assert.strictEqual(accepted.status, "merging");
          const acceptedReleaseId = (yield* getItem(created.itemId)).acceptedReleaseId;
          assert.ok(acceptedReleaseId);
          const mainBefore = git(world.workspaceRoot, "rev-parse", "main");

          // Way out 1: stop the merge.
          const cancelled = yield* boards.cancelMerge(created.itemId, { kind: "owner" });
          assert.strictEqual(cancelled.status, "needs-you");
          assert.lengthOf(yield* store.listDeployHolds(projectId), 1);
          assert.strictEqual(
            Option.getOrThrow(yield* store.getRelease(acceptedReleaseId)).status,
            "changes-requested",
          );
          // No longer merging, so nothing counts as shipping on the board.
          assert.isFalse(
            (yield* boards.snapshot(projectId)).items.some((entry) => entry.status === "merging"),
          );
          yield* scheduler.drain;
          assert.strictEqual(git(world.workspaceRoot, "rev-parse", "main"), mainBefore);

          // Way out 2: abandon the failed deploy and delete the item.
          const refused = yield* Effect.flip(boards.deleteItem(created.itemId));
          assert.include(refused.detail, "v1.0.17");
          yield* boards.deleteItem(created.itemId, { abandonDeploy: true });
          assert.deepStrictEqual(yield* store.listDeployHolds(projectId), []);
          assert.isNull((yield* boards.activationGate(projectId)).blockerId);
          const acceptedRelease = Option.getOrThrow(yield* store.getRelease(acceptedReleaseId));
          assert.strictEqual(acceptedRelease.status, "cancelled");
          assert.isNull(acceptedRelease.deployStatus);
          const failed = Option.getOrThrow(yield* store.getRelease(deploy.releaseId));
          assert.strictEqual(failed.deployStatus, "failed");
          assert.ok(failed.deployAbandonedAt);
          assert.strictEqual(git(world.workspaceRoot, "rev-parse", "main"), mainBefore);

          // The board is free again: a new item starts.
          const next = yield* boards.createItem({
            projectId,
            title: "Next piece of work",
            description: "[inspection] Inspect the change.",
          });
          yield* scheduler.drain;
          assert.strictEqual((yield* getItem(next.itemId)).status, "working");
        }),
      ),
  );

  it.effect(
    "deleting a recovery item that holds a failed deploy needs Abandon deploy, records why, and never redeploys",
    () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const scheduler = yield* VibeScheduler;
          const store = yield* VibeStore;
          const deploy = yield* launchTestDeploy("v1.0.17");
          yield* boards.submitDeployResult({
            threadId: deploy.threadId,
            status: "failed",
            summary: "Rollout failed.",
            error: "Exit code 1",
            failureCategory: "rollout",
          });
          yield* scheduler.drain;
          yield* scheduler.drain;
          const recovery = (yield* boards.snapshot(projectId)).items.find(
            (entry) => entry.deployRecovery?.releaseId === deploy.releaseId,
          );
          assert.ok(recovery?.worktreePath);
          assert.deepStrictEqual(
            (yield* store.listDeployHolds(projectId)).map((hold) => hold.itemId),
            [recovery.itemId],
          );

          // Acknowledging clears the alert but not the hold.
          const failed = Option.getOrThrow(yield* store.getRelease(deploy.releaseId));
          const acknowledged = yield* boards.acknowledgeDeployFailure({
            releaseId: deploy.releaseId,
            deployThreadId: deploy.threadId,
            deployCompletedAt: failed.deployCompletedAt,
          });
          assert.ok(acknowledged.deployFailureAcknowledgedAt);
          // Parked behind another item's merge, as the board's second blocker was.
          const parked = yield* getItem(recovery.itemId);
          yield* store.saveItem({ ...parked, status: "waiting-merge" });

          const refused = yield* Effect.flip(boards.deleteItem(recovery.itemId));
          assert.strictEqual(refused._tag, "VibeInvalidRequestError");
          assert.include(refused.detail, "v1.0.17");
          assert.include(refused.detail, "Abandon deploy");
          assert.include(refused.detail, "Nothing is redeployed");

          // A deploy already queued for the held release must finish first.
          yield* store.saveRelease({ ...failed, deployStatus: "queued" });
          const busy = yield* Effect.flip(
            boards.deleteItem(recovery.itemId, { abandonDeploy: true }),
          );
          assert.strictEqual(busy._tag, "VibeInvalidRequestError");
          assert.include(busy.detail, "queued");
          yield* store.saveRelease({
            ...failed,
            deployFailureAcknowledgedAt: acknowledged.deployFailureAcknowledgedAt,
          });
          assert.lengthOf(yield* store.listDeployHolds(projectId), 1);

          yield* boards.deleteItem(recovery.itemId, { abandonDeploy: true });
          yield* scheduler.drain;
          assert.isTrue(Option.isNone(yield* store.getItem(recovery.itemId)));
          assert.deepStrictEqual(yield* store.listDeployHolds(projectId), []);
          assert.isNull((yield* boards.activationGate(projectId)).blockerId);
          const abandoned = Option.getOrThrow(yield* store.getRelease(deploy.releaseId));
          assert.strictEqual(abandoned.deployStatus, "failed");
          assert.strictEqual(abandoned.deployThreadId, deploy.threadId);
          assert.strictEqual(
            abandoned.deployFailureAcknowledgedAt,
            acknowledged.deployFailureAcknowledgedAt,
          );
          assert.ok(abandoned.deployAbandonedAt);
          assert.include(abandoned.deployAbandonNote ?? "", recovery.title);
          const history = (yield* boards.snapshot(projectId)).recentReleases.find(
            (entry) => entry.releaseId === deploy.releaseId,
          );
          assert.strictEqual(history?.deployAbandonedAt, abandoned.deployAbandonedAt);
          assert.include(history?.deployAbandonNote ?? "", "Nothing was redeployed");
          // No new deploy chat was started for the abandoned release.
          assert.isFalse(
            world.commands.some(
              (command) =>
                command.type === "thread.create" &&
                command.threadId.startsWith(VIBE_DEPLOY_THREAD_ID_PREFIX) &&
                command.threadId !== deploy.threadId,
            ),
          );
        }),
      ),
  );

  describe("when the owner pauses the board", () => {
    const pause = Effect.gen(function* () {
      const boards = yield* VibeBoards;
      yield* boards.updateBoard({ projectId, status: "paused" });
    });
    const resume = Effect.gen(function* () {
      const boards = yield* VibeBoards;
      yield* boards.updateBoard({ projectId, status: "running" });
    });
    const releaseOf = (releaseId: VibeReleaseId) =>
      Effect.gen(function* () {
        const store = yield* VibeStore;
        return Option.getOrThrow(yield* store.getRelease(releaseId));
      });
    const interruptedThreads = (world: World) =>
      new Set(
        world.commands.flatMap((command) =>
          command.type === "thread.turn.interrupt" ? [command.threadId] : [],
        ),
      );

    /** Builds an item with one file and passes its review, so it waits to be shipped. */
    const readyItem = Effect.fn("test.readyItem")(function* (world: World, title: string) {
      const boards = yield* VibeBoards;
      yield* boards.updateBoard({ projectId, releaseApproval: "manual" });
      const item = yield* startItem(world, title);
      assert.ok(item.worktreePath);
      NodeFS.writeFileSync(NodePath.join(item.worktreePath, `${item.itemId}.txt`), `${title}\n`);
      const review = yield* handInAndOpenReview(world, item.itemId);
      yield* gradeAndSettle(world, review, passingGrades);
      const ready = yield* getItem(item.itemId);
      assert.strictEqual(ready.status, "ready-to-release");
      return ready;
    });

    /** Ships a ready item after main moved, so its Release Agent has to audit the merge. */
    const shipIntoAudit = Effect.fn("test.shipIntoAudit")(function* (world: World, title: string) {
      const boards = yield* VibeBoards;
      yield* boards.updateBoard({ projectId, autoReleaseReview: true });
      const ready = yield* readyItem(world, title);
      NodeFS.writeFileSync(NodePath.join(world.workspaceRoot, "drift.txt"), "main moved\n");
      git(world.workspaceRoot, "add", "--all");
      git(world.workspaceRoot, "commit", "--message", "Main moved");
      const { releaseId } = yield* boards.shipRelease({ projectId, itemIds: [ready.itemId] });
      return { itemId: ready.itemId, releaseId };
    });

    /** Runs `effect` once, right after the board lock is released with `ready` true. */
    const onceUnlocked = <E1, E2>(
      ready: Effect.Effect<boolean, E1, VibeStore>,
      effect: Effect.Effect<void, E2, VibeBoards>,
    ) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const store = yield* VibeStore;
        const withLock = boards.withLock;
        const ran = { current: false };
        const hook = Effect.gen(function* () {
          if (ran.current || !(yield* ready)) return;
          ran.current = true;
          yield* effect;
        }).pipe(
          Effect.provideService(VibeBoards, boards),
          Effect.provideService(VibeStore, store),
          Effect.orDie,
        );
        const hooked: typeof withLock = (locked) => withLock(locked).pipe(Effect.tap(() => hook));
        Object.assign(boards, { withLock: hooked });
        return ran;
      });

    /** Plays the stop arriving late, as an interrupted turn and then a provider error. */
    const lateStop = Effect.fn("test.lateStop")(function* (world: World, threadId: ThreadId) {
      yield* settleTurn(world, {
        threadId,
        messageId: `late-interrupt-${threadId}`,
        state: "interrupted",
        lastError: null,
      });
      yield* drainSettled;
      yield* settleTurn(world, {
        threadId,
        messageId: `late-error-${threadId}`,
        state: "error",
        lastError: "The provider session ended unexpectedly.",
      });
      yield* drainSettled;
    });

    it.effect("returns every active item to the front of the queue and ignores late stops", () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const scheduler = yield* VibeScheduler;
          const store = yield* VibeStore;
          const repo = world.workspaceRoot;
          const staged = yield* readyItem(world, "Staged for release");
          const audit = yield* shipIntoAudit(world, "Being released");
          yield* scheduler.drain;
          const merging = yield* getItem(audit.itemId);
          assert.strictEqual(merging.status, "merging");
          assert.ok(merging.releaseThreadId);
          yield* boards.updateBoard({ projectId, maxConcurrentAgents: 4 });
          const reviewed = yield* startItem(world, "In review");
          const review = yield* handInAndOpenReview(world, reviewed.itemId);
          const working = yield* startItem(world, "In progress");
          assert.ok(working.workerThreadId && reviewed.workerThreadId);
          const advisorThreadId = ThreadId.make(
            `${VIBE_ADVISOR_THREAD_ID_PREFIX}${working.itemId}:1`,
          );
          yield* store.saveItem({ ...working, advisorThreadId });

          yield* boards.updateBoard({ projectId, autoDequeue: false });
          const add = Effect.fn("test.addWithStatus")(function* (
            title: string,
            patch: Partial<VibeItemRecord>,
          ) {
            const { itemId } = yield* boards.createItem({ projectId, title, description: "" });
            yield* store.saveItem({ ...(yield* getItem(itemId)), ...patch });
            return itemId;
          });
          const stoppedAttention = {
            kind: "stopped" as const,
            message: "Stopped by the owner.",
            at: working.updatedAt,
          };
          const queued = yield* add("Already queued", {});
          yield* add("Waiting for a device", { status: "waiting-resource", promptSeq: 1 });
          yield* add("Waiting for a merge", { status: "waiting-merge", promptSeq: 1 });
          const done = yield* add("Finished", { status: "done" });
          const needsYou = yield* add("Stopped earlier", {
            status: "needs-you",
            attention: stoppedAttention,
          });
          const untouchedIds = [staged.itemId, done, needsYou];
          const untouched = yield* Effect.forEach(untouchedIds, getItem);
          const active = (yield* store.listItems(projectId)).filter((item) =>
            ["working", "reviewing", "waiting-resource", "waiting-merge", "merging"].includes(
              item.status,
            ),
          );
          assert.sameMembers(
            active.map((item) => item.status),
            ["working", "reviewing", "waiting-resource", "waiting-merge", "merging"],
          );
          const mainBefore = git(repo, "rev-parse", "main");

          yield* pause;

          const assertPaused = Effect.gen(function* () {
            const items = yield* store.listItems(projectId);
            assert.deepStrictEqual(
              items.filter((item) => item.status === "queued").map((item) => item.itemId),
              [...active.map((item) => item.itemId), queued],
            );
            for (const before of active) {
              const after = yield* getItem(before.itemId);
              assert.isNull(after.attention);
              assert.isNull(after.activeReviewId);
              // A cancelled review comes next, so its Builder prompt is kept as answered.
              assert.strictEqual(
                after.promptMessageId,
                before.status === "reviewing" ? before.promptMessageId : null,
              );
              assert.isNull(after.advisorThreadId);
              assert.isNull(after.releaseThreadId);
              assert.isNull(after.acceptedReleaseId ?? null);
              assert.strictEqual(after.worktreePath, before.worktreePath);
              assert.strictEqual(after.branch, before.branch);
              assert.ok(after.resumeNote);
            }
            assert.deepStrictEqual(yield* Effect.forEach(untouchedIds, getItem), untouched);
            assert.strictEqual(
              Option.getOrThrow(yield* store.getReview(review.reviewId)).status,
              "invalid",
            );
            assert.strictEqual((yield* releaseOf(audit.releaseId)).status, "cancelled");
            assert.strictEqual(git(repo, "rev-parse", "main"), mainBefore);
          });
          yield* assertPaused;
          const stoppedThreads = [
            working.workerThreadId,
            reviewed.workerThreadId,
            review.reviewerThreadId,
            merging.releaseThreadId,
          ];
          assert.includeMembers(
            [...interruptedThreads(world)],
            [...stoppedThreads, advisorThreadId],
          );

          const sent = turnStarts(world).length;
          yield* Effect.forEach(stoppedThreads, (threadId) => lateStop(world, threadId));
          yield* TestClock.adjust(VIBE_PROMPT_START_STALL_MS + VIBE_TURN_ERROR_GRACE_MS);
          yield* scheduler.drain;
          yield* assertPaused;
          assert.lengthOf(turnStarts(world), sent);
        }),
      ),
    );

    for (const [label, reviewStatus, limit, expected] of [
      ["raises a review limit that was already used up", "running", 1, 2],
      ["cancels a review that was itself paused", "paused", 5, 6],
      ["keeps an unlimited review limit unlimited", "running", 0, 0],
    ] as const) {
      it.effect(label, () =>
        deployRecoveryFixture((world) =>
          Effect.gen(function* () {
            const store = yield* VibeStore;
            const item = yield* startItem(world, "In review");
            const review = yield* handInAndOpenReview(world, item.itemId);
            yield* store.saveReview({ ...review, status: reviewStatus });
            const reviewing = yield* getItem(item.itemId);
            assert.strictEqual(reviewing.reviewRound, 1);
            yield* store.saveItem({ ...reviewing, reviewRoundLimit: limit });
            yield* pause;
            const queued = yield* getItem(item.itemId);
            assert.strictEqual(queued.status, "queued");
            assert.isNull(queued.attention);
            assert.isNull(queued.activeReviewId);
            assert.strictEqual(queued.reviewRoundLimit, expected);
            const cancelled = Option.getOrThrow(yield* store.getReview(review.reviewId));
            assert.strictEqual(cancelled.status, "invalid");
            assert.include(cancelled.summary ?? "", "The board was paused");
          }),
        ),
      );
    }

    it.effect("waits for stopped chats before resuming the work, and keeps queued steering", () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const store = yield* VibeStore;
          const scheduler = yield* VibeScheduler;
          const item = yield* startItem(world, "In progress");
          assert.ok(item.workerThreadId && item.promptMessageId);
          yield* store.saveItem({ ...item, resumeNote: "Keep the old colours." });
          world.deferInterrupts.add(item.workerThreadId);
          yield* pause;
          yield* resume;
          const sent = turnStarts(world).length;
          yield* scheduler.drain;
          yield* scheduler.drain;
          assert.strictEqual((yield* getItem(item.itemId)).status, "queued");
          assert.lengthOf(turnStarts(world), sent);

          const [stop] = yield* store.listPendingInterrupts(projectId);
          assert.strictEqual(stop?.threadId, item.workerThreadId);
          yield* settleTurn(world, {
            threadId: item.workerThreadId,
            messageId: item.promptMessageId,
            state: "interrupted",
          });
          yield* store.recordInterruptOutcome({
            threadId: stop!.threadId,
            commandId: stop!.commandId,
            stopped: true,
          });
          yield* drainSettled;
          yield* scheduler.drain;
          assert.strictEqual((yield* getItem(item.itemId)).status, "working");
          assert.lengthOf(turnStarts(world), sent + 1);
          const prompt = lastTurnStart(world);
          assert.strictEqual(prompt.threadId, item.workerThreadId);
          assert.include(prompt.message.text, "The board was paused");
          assert.include(prompt.message.text, "Keep the old colours.");
        }),
      ),
    );

    it.effect("cancels running and queued deploys without a failure, and can deploy again", () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const scheduler = yield* VibeScheduler;
          const store = yield* VibeStore;
          const cpu = VibeHostResourceName.make("CPU");
          yield* boards.updateBoard({
            projectId,
            hostResources: [{ name: cpu, mode: "percentage", capacity: NonNegativeInt.make(90) }],
            deployRequiredResources: [
              { resource: cpu, unit: "percent", amount: NonNegativeInt.make(80) },
            ],
          });
          const running = yield* launchTestDeploy("v1.0.0");
          const waiting = yield* releaseOf(running.releaseId).pipe(
            Effect.map((release) => ({
              ...release,
              releaseId: VibeReleaseId.make("release-v1.0.1"),
              releaseVersion: "v1.0.1" as typeof release.releaseVersion,
              deployStatus: null,
              deployThreadId: null,
              deployPromptMessageId: null,
              deployExecution: null,
            })),
          );
          yield* store.insertRelease(waiting);
          yield* boards.deployRelease({ releaseId: waiting.releaseId });
          assert.strictEqual((yield* releaseOf(waiting.releaseId)).deployStatus, "queued");
          assert.isNotEmpty(yield* store.listDeployReservations());
          const itemsBefore = yield* store.listItems(projectId);

          world.deferInterrupts.add(running.threadId);
          yield* pause;
          const assertCancelled = Effect.gen(function* () {
            for (const releaseId of [running.releaseId, waiting.releaseId]) {
              const release = yield* releaseOf(releaseId);
              assert.strictEqual(release.status, "shipped");
              assert.isNull(release.deployStatus);
              assert.isNull(release.deployError);
              assert.isNull(release.deployExecution ?? null);
              assert.strictEqual(release.deployStopIntent, "cancelled");
            }
            assert.isEmpty(yield* store.listDeployReservations());
            assert.deepStrictEqual(yield* store.listItems(projectId), itemsBefore);
            assert.strictEqual((yield* boards.snapshot(projectId)).activeDeployCount ?? 0, 0);
          });
          yield* assertCancelled;
          assert.isTrue(interruptedThreads(world).has(running.threadId));

          // The stopped Deploy Agent reports late: nothing may be recorded as failed.
          const refused = yield* Effect.flip(
            boards.submitDeployResult({
              threadId: running.threadId,
              status: "failed",
              summary: "Interrupted before the install finished.",
            }),
          );
          assert.strictEqual(refused._tag, "VibeInvalidRequestError");
          yield* lateStop(world, running.threadId);
          yield* TestClock.adjust(VIBE_PROMPT_START_STALL_MS + VIBE_TURN_ERROR_GRACE_MS);
          yield* scheduler.drain;
          yield* assertCancelled;

          // A new deploy shares the chat, so it waits until the old turn has stopped.
          yield* resume;
          yield* boards.deployRelease({ releaseId: running.releaseId });
          const sent = turnStarts(world).length;
          yield* scheduler.drain;
          assert.strictEqual((yield* releaseOf(running.releaseId)).deployStatus, "queued");
          assert.lengthOf(turnStarts(world), sent);
          const [stop] = yield* store.listPendingInterrupts(projectId);
          assert.strictEqual(stop?.threadId, running.threadId);
          yield* store.recordInterruptOutcome({
            threadId: stop!.threadId,
            commandId: stop!.commandId,
            stopped: true,
          });
          yield* scheduler.drain;
          assert.strictEqual((yield* releaseOf(running.releaseId)).deployStatus, "running");
          assert.lengthOf(turnStarts(world), sent + 1);
        }),
      ),
    );

    it.effect("ships a partly landed batch without queueing its automatic deploy", () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const scheduler = yield* VibeScheduler;
          const store = yield* VibeStore;
          yield* boards.updateBoard({ projectId, deployMode: "auto" });
          const first = yield* readyItem(world, "Lands first");
          const second = yield* readyItem(world, "Still merging");
          const { releaseId } = yield* boards.shipRelease({
            projectId,
            itemIds: [first.itemId, second.itemId],
          });
          assert.ok((yield* releaseOf(releaseId)).deployExecution);
          const commit = git(world.workspaceRoot, "rev-parse", "main");
          yield* boards.withLock(
            store.withTransaction(
              boards.recordLandedItem(
                yield* getItem(first.itemId),
                { targetBranch: "main", commit, redeploy: [] },
                DateTime.formatIso(yield* DateTime.now),
              ),
            ),
          );
          assert.strictEqual((yield* releaseOf(releaseId)).status, "shipping");

          yield* pause;
          yield* scheduler.drain;
          const release = yield* releaseOf(releaseId);
          assert.strictEqual(release.status, "shipped");
          assert.isNull(release.deployStatus);
          assert.isNull(release.deployExecution ?? null);
          assert.deepStrictEqual(
            release.memberOutcomes?.map((member) => [member.itemId, member.status]),
            [
              [first.itemId, "landed"],
              [second.itemId, "cancelled"],
            ],
          );
          assert.strictEqual((yield* getItem(first.itemId)).status, "done");
          assert.strictEqual((yield* getItem(second.itemId)).status, "queued");
        }),
      ),
    );

    it.effect("leaves a deploy queued on an already paused board alone", () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const { releaseId, threadId } = yield* launchTestDeploy("v1.0.0");
          yield* boards.submitDeployResult({ threadId, status: "succeeded", summary: "Done" });
          yield* pause;
          yield* boards.deployRelease({ releaseId });
          yield* pause;
          assert.strictEqual((yield* releaseOf(releaseId)).deployStatus, "queued");
          assert.isFalse(interruptedThreads(world).has(threadId));
        }),
      ),
    );

    it.effect("a merge step already running leaves the target alone and requeues the item", () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const scheduler = yield* VibeScheduler;
          const repo = world.workspaceRoot;
          const item = yield* mergingItem(world, "Add a header");
          const mainBefore = git(repo, "rev-parse", "main");
          const entered = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          let held = false;
          world.onGitExecute = ({ cwd }) =>
            !held && NodePath.resolve(cwd) === NodePath.resolve(item.worktreePath)
              ? Effect.gen(function* () {
                  held = true;
                  yield* Deferred.succeed(entered, undefined);
                  yield* Deferred.await(release);
                })
              : Effect.void;
          const pass = yield* Effect.forkChild(scheduler.drain);
          yield* Deferred.await(entered);
          yield* pause;
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(pass);
          world.onGitExecute = undefined;
          yield* scheduler.drain;

          const after = yield* getItem(item.itemId);
          assert.strictEqual(after.status, "queued");
          assert.isNull(after.attention);
          assert.strictEqual(git(repo, "rev-parse", "main"), mainBefore);
          assert.strictEqual(
            (yield* releaseOf(item.acceptedReleaseId as VibeReleaseId)).status,
            "cancelled",
          );
        }),
      ),
    );

    /** Pauses the board while `item` is landing, so its merge lands after the pause. */
    const landDuringPause = Effect.fn("test.landDuringPause")(function* (
      world: World,
      item: { readonly itemId: VibeItemId; readonly worktreePath: string },
    ) {
      const scheduler = yield* VibeScheduler;
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let checkedStatus = false;
      let held = false;
      // Hold the step at the landing's own ancestry check, as in the cancel test above.
      world.onGitExecute = ({ cwd, args }) => {
        if (args[0] === "status" && NodePath.resolve(cwd) === NodePath.resolve(item.worktreePath))
          checkedStatus = true;
        return !held && checkedStatus && args[0] === "merge-base" && args[1] === "--is-ancestor"
          ? Effect.gen(function* () {
              held = true;
              yield* Deferred.succeed(entered, undefined);
              yield* Deferred.await(release);
            })
          : Effect.void;
      };
      const pass = yield* Effect.forkChild(scheduler.drain);
      yield* Deferred.await(entered);
      yield* pause;
      assert.strictEqual((yield* getItem(item.itemId)).status, "queued");
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(pass);
      world.onGitExecute = undefined;
    });

    it.effect("keeps the owner's version on a merge that landed during the pause", () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const store = yield* VibeStore;
          const deploy = yield* launchTestDeploy("v1.0.5");
          yield* boards.submitDeployResult({
            threadId: deploy.threadId,
            status: "succeeded",
            summary: "Done",
          });
          const { itemId, worktreePath } = yield* readyItem(world, "Add a sidebar");
          assert.ok(worktreePath);
          const { releaseId } = yield* boards.shipRelease({
            projectId,
            itemIds: [itemId],
            releaseVersion: "v1.0.2",
          });
          yield* landDuringPause(world, { itemId, worktreePath });

          assert.strictEqual((yield* releaseOf(releaseId)).status, "cancelled");
          const done = yield* getItem(itemId);
          assert.strictEqual(done.status, "done");
          assert.strictEqual(done.releaseVersion, "v1.0.2");
          const landed = (yield* store.listRecentAndActiveReleases(projectId, 20)).filter(
            (entry) => entry.status === "shipped" && entry.itemIds.includes(itemId),
          );
          assert.deepStrictEqual(
            landed.map((entry) => entry.releaseVersion),
            ["v1.0.2"],
          );
        }),
      ),
    );

    it.effect("records a merge that landed during the pause, without deploying it", () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const store = yield* VibeStore;
          const repo = world.workspaceRoot;
          yield* boards.updateBoard({ projectId, deployMode: "auto" });
          const item = yield* mergingItem(world, "Add a sidebar");
          yield* landDuringPause(world, item);

          const done = yield* getItem(item.itemId);
          assert.strictEqual(done.status, "done");
          assert.isNull(done.attention);
          assert.ok(done.mergedCommit);
          assert.strictEqual(git(repo, "rev-parse", "main"), done.mergedCommit);
          assert.isTrue(
            (yield* noteTexts(item.itemId)).some((text) =>
              text.includes("before the pause took effect"),
            ),
          );
          const landed = (yield* store.listRecentAndActiveReleases(projectId, 20)).filter((entry) =>
            entry.memberOutcomes?.some(
              (member) => member.itemId === item.itemId && member.status === "landed",
            ),
          );
          assert.lengthOf(landed, 1);
          assert.strictEqual(landed[0]!.status, "shipped");
          assert.isNull(landed[0]!.deployStatus);
        }),
      ),
    );

    it.effect("keeps a merge priority's approval and lands it after the board resumes", () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const scheduler = yield* VibeScheduler;
          const store = yield* VibeStore;
          const item = yield* mergingItem(world, "Fix the sign-in race");
          yield* store.saveItem({ ...(yield* getItem(item.itemId)), mergePriority: true });
          yield* pause;
          const queued = yield* getItem(item.itemId);
          assert.strictEqual(queued.status, "queued");
          assert.isTrue(queued.mergePriority);
          assert.strictEqual(queued.releaseApprovedAt, item.releaseApprovedAt);
          assert.strictEqual(queued.acceptedReleaseId, item.acceptedReleaseId);
          const releaseId = item.acceptedReleaseId as VibeReleaseId;
          assert.strictEqual((yield* releaseOf(releaseId)).status, "changes-requested");

          yield* resume;
          yield* scheduler.drain;
          yield* scheduler.drain;
          assert.strictEqual((yield* getItem(item.itemId)).status, "working");
          const review = yield* handInAndOpenReview(world, item.itemId);
          yield* gradeAndSettle(world, review, passingGrades);
          yield* scheduler.drain;
          assert.strictEqual((yield* getItem(item.itemId)).status, "done");
          assert.strictEqual((yield* releaseOf(releaseId)).status, "shipped");
        }),
      ),
    );

    it.effect("sends no deploy prompt when the pause lands just before it", () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const scheduler = yield* VibeScheduler;
          const { releaseId, threadId } = yield* launchTestDeploy("v1.0.0");
          yield* boards.submitDeployResult({ threadId, status: "succeeded", summary: "Done" });
          yield* boards.deployRelease({ releaseId });
          const sent = turnStarts(world).length;
          const paused = yield* onceUnlocked(
            releaseOf(releaseId).pipe(Effect.map((release) => release.deployStatus === "running")),
            pause,
          );
          yield* scheduler.drain;
          assert.isTrue(paused.current);
          assert.lengthOf(turnStarts(world), sent);
          assert.isNull((yield* releaseOf(releaseId)).deployStatus);
          assert.isNull((yield* releaseOf(releaseId)).deployError);
        }),
      ),
    );

    it.effect("sends no Release Agent prompt when the pause lands just before it", () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const scheduler = yield* VibeScheduler;
          const audit = yield* shipIntoAudit(world, "Being released");
          const sent = turnStarts(world).length;
          const paused = yield* onceUnlocked(
            getItem(audit.itemId).pipe(
              Effect.map((item) => item.status === "merging" && item.releaseThreadId !== null),
            ),
            pause,
          );
          yield* scheduler.drain;
          assert.isTrue(paused.current);
          assert.lengthOf(turnStarts(world), sent);
          const after = yield* getItem(audit.itemId);
          assert.strictEqual(after.status, "queued");
          assert.isNull(after.attention);
        }),
      ),
    );
  });

  describe("queued merge-priority auto-dequeue on Manual boards", () => {
    it.effect(
      "auto-dequeues queued merge-resolution and runnable deploy-recovery holds on Manual boards while ordinary and untouched Goes-first items stay queued",
      () =>
        deployRecoveryFixture(() =>
          Effect.gen(function* () {
            const boards = yield* VibeBoards;
            const scheduler = yield* VibeScheduler;
            const store = yield* VibeStore;
            const now = DateTime.formatIso(yield* DateTime.now);
            yield* boards.updateBoard({
              projectId,
              status: "running",
              autoDequeue: false,
              maxConcurrentAgents: NonNegativeInt.make(1),
            });

            const ordinary = yield* boards.createItem({
              projectId,
              title: "Ordinary queued ticket",
              description: "",
            });
            const goesFirst = yield* boards.createItem({
              projectId,
              title: "Untouched goes-first ticket",
              description: "",
              priorityResourceAllocation: true,
            });
            yield* scheduler.drain;
            assert.strictEqual((yield* getItem(ordinary.itemId)).status, "queued");
            assert.strictEqual((yield* getItem(goesFirst.itemId)).status, "queued");

            // Fill the single slot, then queue a merge-resolution hold. Nobody frees the slot:
            // the hold pauses the ticket in it and starts, on Manual too.
            const occupant = yield* boards.createItem({
              projectId,
              title: "Occupant",
              description: "",
            });
            yield* boards.startItem(occupant.itemId);
            yield* scheduler.drain;
            assert.strictEqual((yield* getItem(occupant.itemId)).status, "working");

            const mergeBlocker = yield* boards.createItem({
              projectId,
              title: "Merge conflict hold",
              description: "",
            });
            yield* store.saveItem({
              ...(yield* getItem(mergeBlocker.itemId)),
              mergePriority: true,
              mergeResolution: {
                source: "merge-conflict",
                targetBranch: "main",
                conflictFiles: ["app.txt"],
                reviewedCommit: null,
                detail: "Resolve conflict with main.",
                since: now,
              },
            });
            yield* scheduler.drain;
            assert.strictEqual((yield* getItem(mergeBlocker.itemId)).status, "working");
            const paused = yield* getItem(occupant.itemId);
            assert.strictEqual(paused.status, "queued");
            assert.ok(paused.preemptedAt);
            assert.strictEqual((yield* getItem(ordinary.itemId)).status, "queued");
            assert.strictEqual((yield* getItem(goesFirst.itemId)).status, "queued");
            assert.isFalse((yield* boards.snapshot(projectId)).board.autoDequeue);

            // Finish the merge blocker, then fail a deploy -> runnable deploy-recovery hold
            // auto-dequeues on the same Manual board while other queued items stay queued.
            yield* store.saveItem({
              ...(yield* getItem(mergeBlocker.itemId)),
              status: "done",
              mergePriority: false,
              mergeResolution: null,
              completedAt: now,
            });
            yield* scheduler.drain;
            assert.strictEqual((yield* getItem(occupant.itemId)).status, "working");
            const failed = yield* launchTestDeploy("v1.0.0");
            yield* boards.submitDeployResult({
              threadId: failed.threadId,
              status: "failed",
              failureCategory: "rollout",
              summary: "Rollout failed.",
            });
            yield* scheduler.drain;
            const recovery = (yield* boards.snapshot(projectId)).items.find(
              (entry) => entry.deployRecovery?.releaseId === failed.releaseId,
            );
            assert.ok(recovery);
            assert.strictEqual(recovery.status, "working");
            assert.strictEqual((yield* getItem(ordinary.itemId)).status, "queued");
            assert.strictEqual((yield* getItem(goesFirst.itemId)).status, "queued");
            assert.isFalse((yield* boards.snapshot(projectId)).board.autoDequeue);
          }),
        ),
    );

    it.effect(
      "does not auto-dequeue vetoed, cancelled, merge-held, non-runnable, paused, or same-account usage-limited holds, or holds whose own chat is stopping, on Manual boards",
      () =>
        deployRecoveryFixture((world) =>
          Effect.gen(function* () {
            const boards = yield* VibeBoards;
            const scheduler = yield* VibeScheduler;
            const store = yield* VibeStore;
            const now = DateTime.formatIso(yield* DateTime.now);
            yield* boards.updateBoard({
              projectId,
              status: "running",
              autoDequeue: false,
              maxConcurrentAgents: NonNegativeInt.make(2),
            });

            // 1. Vetoed hold (mergePriority: false, holdVetoedAt set) stays queued.
            const vetoed = yield* boards.createItem({
              projectId,
              title: "Vetoed hold",
              description: "",
            });
            yield* store.saveItem({
              ...(yield* getItem(vetoed.itemId)),
              mergePriority: false,
              mergeResolution: {
                source: "release-kickback",
                targetBranch: "main",
                conflictFiles: [],
                reviewedCommit: null,
                detail: "Needs fix.",
                since: now,
                holdVetoedAt: now,
              },
            });

            // 2. Cancelled hold (mergePriority: false) stays queued.
            const cancelled = yield* boards.createItem({
              projectId,
              title: "Cancelled hold",
              description: "",
            });
            yield* store.saveItem({
              ...(yield* getItem(cancelled.itemId)),
              mergePriority: true,
              mergeResolution: {
                source: "release-kickback",
                targetBranch: "main",
                conflictFiles: [],
                reviewedCommit: null,
                detail: "Needs fix.",
                since: now,
              },
            });
            yield* boards.decideHold(
              { itemId: cancelled.itemId, decision: "cancel", expectedFailedAt: now },
              "Owner",
            );

            // 3. Merge-priority item whose merge is held on purpose does not hold the board.
            const mergeHeld = yield* boards.createItem({
              projectId,
              title: "Held merge priority",
              description: "",
            });
            yield* store.saveItem({
              ...(yield* getItem(mergeHeld.itemId)),
              mergePriority: true,
            });
            yield* store.setMergeAfter(mergeHeld.itemId, {
              condition: { kind: "release" },
              mergeWhenMet: false,
              setAt: now,
              setBy: { kind: "owner" },
            });

            yield* scheduler.drain;
            assert.strictEqual((yield* getItem(vetoed.itemId)).status, "queued");
            assert.strictEqual((yield* getItem(cancelled.itemId)).status, "queued");
            assert.strictEqual((yield* getItem(mergeHeld.itemId)).status, "queued");

            // 4. Non-runnable capacityHold deploy hold never auto-dequeues.
            const capacityHold = yield* boards.createItem({
              projectId,
              title: "Capacity hold",
              description: "",
            });
            yield* store.saveItem({
              ...(yield* getItem(capacityHold.itemId)),
              mergePriority: true,
              deployRecovery: {
                releaseId: VibeReleaseId.make("rel-capacity"),
                targetBranch: "main",
                deployThreadId: null,
                failedAt: now,
                manual: true,
                capacityHold: true,
              },
            });
            yield* scheduler.drain;
            assert.strictEqual((yield* getItem(capacityHold.itemId)).status, "queued");
            assert.isUndefined(yield* spaceWaitOf(capacityHold.itemId));
            yield* store.saveItem({
              ...(yield* getItem(capacityHold.itemId)),
              mergePriority: false,
            });

            // 5. Non-runnable targetBranch === null deploy hold never auto-dequeues.
            const noBranchHold = yield* boards.createItem({
              projectId,
              title: "No target branch hold",
              description: "",
            });
            yield* store.saveItem({
              ...(yield* getItem(noBranchHold.itemId)),
              mergePriority: true,
              deployRecovery: {
                releaseId: VibeReleaseId.make("rel-no-branch"),
                targetBranch: null,
                deployThreadId: null,
                failedAt: now,
                manual: true,
              },
            });
            yield* scheduler.drain;
            assert.strictEqual((yield* getItem(noBranchHold.itemId)).status, "queued");
            assert.isUndefined(yield* spaceWaitOf(noBranchHold.itemId));
            yield* store.saveItem({
              ...(yield* getItem(noBranchHold.itemId)),
              mergePriority: false,
            });

            // 6. Runnable hold stays queued while the board is paused, the account it needs is out
            // of usage, or its own chat is still stopping.
            const runnable = yield* boards.createItem({
              projectId,
              title: "Runnable merge hold",
              description: "",
            });
            yield* store.saveItem({
              ...(yield* getItem(runnable.itemId)),
              mergePriority: true,
              mergeResolution: {
                source: "merge-conflict",
                targetBranch: "main",
                conflictFiles: ["app.txt"],
                reviewedCommit: null,
                detail: null,
                since: now,
              },
            });

            // 6a. Paused board.
            yield* boards.updateBoard({ projectId, status: "paused" });
            yield* scheduler.drain;
            assert.strictEqual((yield* getItem(runnable.itemId)).status, "queued");

            // 6b. A ticket paused on a usage limit, on an account that cannot be told.
            const limited = yield* boards.createItem({
              projectId,
              title: "Usage paused",
              description: "",
            });
            yield* store.saveItem({
              ...(yield* getItem(limited.itemId)),
              status: "needs-you",
              attention: {
                kind: "usage-limit",
                message: "Builder paused on a usage limit.",
                at: now,
              },
            });
            yield* boards.updateBoard({ projectId, status: "running" });
            yield* scheduler.drain;
            assert.strictEqual((yield* getItem(runnable.itemId)).status, "queued");
            yield* store.saveItem({
              ...(yield* getItem(limited.itemId)),
              status: "done",
              attention: null,
              completedAt: now,
            });

            // 6c. The hold's own chat is still stopping.
            const interruptThread = ThreadId.make(`vibe-worker:${runnable.itemId}`);
            yield* store.saveItem({
              ...(yield* getItem(runnable.itemId)),
              workerThreadId: interruptThread,
            });
            const interruptCommandId = CommandId.make("vibe-pause:pending-manual-hold");
            world.deferInterrupts.add(interruptThread);
            yield* store.savePendingInterrupt({
              projectId,
              threadId: interruptThread,
              commandId: interruptCommandId,
              requestedAt: now,
            });
            yield* scheduler.drain;
            assert.isTrue((yield* boards.activationGate(projectId)).pendingInterrupts);
            assert.strictEqual((yield* getItem(runnable.itemId)).status, "queued");

            // Once interrupts clear, the runnable hold auto-dequeues while the rest stay queued.
            world.deferInterrupts.delete(interruptThread);
            for (const entry of yield* store.listPendingInterrupts(projectId)) {
              yield* store.recordInterruptOutcome({
                threadId: entry.threadId,
                commandId: entry.commandId,
                stopped: true,
              });
            }
            assert.isFalse((yield* boards.activationGate(projectId)).pendingInterrupts);
            yield* scheduler.drain;
            assert.strictEqual((yield* getItem(runnable.itemId)).status, "working");
            assert.strictEqual((yield* getItem(vetoed.itemId)).status, "queued");
            assert.strictEqual((yield* getItem(cancelled.itemId)).status, "queued");
            assert.strictEqual((yield* getItem(mergeHeld.itemId)).status, "queued");
          }),
        ),
    );

    /** A deploy recovery that can run, and ordinary work, both queued on a Manual board. */
    const queueRecoveryAndOrdinary = Effect.gen(function* () {
      const boards = yield* VibeBoards;
      const store = yield* VibeStore;
      const recovery = yield* boards.createItem({
        projectId,
        title: "Runnable deploy recovery",
        description: "",
      });
      const ordinary = yield* boards.createItem({
        projectId,
        title: "Ordinary queued item",
        description: "",
      });
      yield* store.saveItem({
        ...(yield* getItem(recovery.itemId)),
        mergePriority: true,
        deployRecovery: {
          releaseId: VibeReleaseId.make("rel-runnable"),
          targetBranch: "main",
          deployThreadId: null,
          failedAt: DateTime.formatIso(yield* DateTime.now),
          manual: false,
        },
      });
      return { recovery, ordinary };
    });

    it.effect("a full disk holds a runnable queued merge-priority hold on a Manual board", () =>
      deployRecoveryFixture(() => {
        const previousMinFree = process.env.T3CODE_VIBE_MIN_FREE_DISK_BYTES;
        return Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const scheduler = yield* VibeScheduler;
          yield* boards.updateBoard({ projectId, status: "running", autoDequeue: false });
          const { recovery, ordinary } = yield* queueRecoveryAndOrdinary;

          // The hold's card says so. Ordinary work on a Manual board waits for its owner anyway.
          process.env.T3CODE_VIBE_MIN_FREE_DISK_BYTES = String(Number.MAX_SAFE_INTEGER);
          yield* scheduler.drain;
          assert.strictEqual((yield* getItem(recovery.itemId)).status, "queued");
          assert.strictEqual((yield* getItem(ordinary.itemId)).status, "queued");
          assert.include(
            (yield* spaceWaitOf(recovery.itemId))?.message ?? "",
            "starts it automatically",
          );
          assert.isUndefined(yield* spaceWaitOf(ordinary.itemId));

          process.env.T3CODE_VIBE_MIN_FREE_DISK_BYTES = "1";
          yield* scheduler.drain;
          assert.strictEqual((yield* getItem(recovery.itemId)).status, "working");
          assert.isUndefined(yield* spaceWaitOf(recovery.itemId));
          assert.strictEqual((yield* getItem(ordinary.itemId)).status, "queued");
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (previousMinFree === undefined) {
                delete process.env.T3CODE_VIBE_MIN_FREE_DISK_BYTES;
              } else {
                process.env.T3CODE_VIBE_MIN_FREE_DISK_BYTES = previousMinFree;
              }
            }),
          ),
        );
      }),
    );

    it.effect(
      "a runnable queued merge-priority hold on a Manual board takes a running ticket's place while memory is short",
      () =>
        deployRecoveryFixture((world) =>
          Effect.gen(function* () {
            const boards = yield* VibeBoards;
            const scheduler = yield* VibeScheduler;
            yield* boards.updateBoard({
              projectId,
              status: "running",
              autoDequeue: false,
              maxConcurrentAgents: NonNegativeInt.make(2),
            });
            const running = yield* boards.createItem({
              projectId,
              title: "Running work",
              description: "",
            });
            yield* boards.startItem(running.itemId);
            yield* scheduler.drain;
            yield* scheduler.drain; // first prompt
            assert.strictEqual((yield* getItem(running.itemId)).status, "working");
            const { recovery, ordinary } = yield* queueRecoveryAndOrdinary;

            world.hostMemory = { freePercent: 5, lowPercent: 25 };
            yield* TestClock.adjust(Duration.millis(HOST_MEMORY_CACHE_MS));
            yield* scheduler.drain;
            assert.strictEqual((yield* getItem(recovery.itemId)).status, "working");
            assert.isUndefined(yield* spaceWaitOf(recovery.itemId));
            assert.ok((yield* getItem(running.itemId)).preemptedAt);
            assert.strictEqual((yield* getItem(running.itemId)).status, "queued");
            assert.strictEqual((yield* getItem(ordinary.itemId)).status, "queued");
          }),
        ),
    );

    it.effect(
      "keeps an owner-stopped mergePriority blocker parked in Queue across drains without pausing the board, until started, escalated, or released",
      () =>
        deployRecoveryFixture((world) =>
          Effect.gen(function* () {
            const boards = yield* VibeBoards;
            const scheduler = yield* VibeScheduler;
            const store = yield* VibeStore;
            const now = DateTime.formatIso(yield* DateTime.now);
            yield* boards.updateBoard({
              projectId,
              status: "running",
              autoDequeue: true,
              maxConcurrentAgents: NonNegativeInt.make(2),
            });

            // 1. Stop a running merge-resolution blocker with pauseAutoDequeue=true while
            //    unrelated work runs in the other slot.
            const unrelated = yield* startItem(world, "Unrelated running item");
            const mergeBlocker = yield* boards.createItem({
              projectId,
              title: "Active merge blocker",
              description: "",
            });
            yield* store.saveItem({
              ...(yield* getItem(mergeBlocker.itemId)),
              mergePriority: true,
              mergeResolution: {
                source: "release-kickback",
                targetBranch: "main",
                conflictFiles: [],
                reviewedCommit: null,
                detail: "Fix review finding before landing.",
                since: now,
              },
            });
            yield* scheduler.drain;
            assert.strictEqual((yield* getItem(mergeBlocker.itemId)).status, "working");

            const stopped = yield* boards.moveItem({
              itemId: mergeBlocker.itemId,
              beforeItemId: null,
              pauseAutoDequeue: true,
            });
            assert.strictEqual(stopped.status, "queued");
            assert.isTrue(stopped.mergePriority);
            assert.isDefined(stopped.mergeResolution?.holdStoppedAt);
            assert.strictEqual((yield* boards.ensureBoard(projectId)).status, "running");
            assert.isFalse((yield* boards.ensureBoard(projectId)).autoDequeue);

            // Draining (including under low memory) must leave the stopped blocker parked
            // while keeping its activation gate hold and leaving unrelated work running.
            world.hostMemory = { freePercent: 5, lowPercent: 25 };
            yield* TestClock.adjust(Duration.millis(HOST_MEMORY_CACHE_MS));
            yield* scheduler.drain;
            assert.strictEqual((yield* getItem(mergeBlocker.itemId)).status, "queued");
            assert.isUndefined(yield* spaceWaitOf(mergeBlocker.itemId));
            world.hostMemory = { freePercent: 60, lowPercent: 25 };
            yield* TestClock.adjust(Duration.millis(HOST_MEMORY_CACHE_MS));
            yield* scheduler.drain;
            assert.strictEqual((yield* getItem(mergeBlocker.itemId)).status, "queued");
            assert.strictEqual((yield* getItem(unrelated.itemId)).status, "working");
            assert.strictEqual(
              (yield* boards.activationGate(projectId)).blockerId,
              mergeBlocker.itemId,
            );
            assert.isTrue(Option.isNone(yield* store.nextQueuedItem(projectId, now)));

            // Starting it manually clears holdStoppedAt and resumes work.
            const started = yield* boards.startItem(mergeBlocker.itemId);
            assert.strictEqual(started.status, "working");
            assert.isUndefined(started.mergeResolution?.holdStoppedAt);

            // Stopping it again on an already-Manual board (pauseAutoDequeue omitted, as UI does)
            // also parks it across drains so Veto hold and Cancel blocker succeed afterwards.
            yield* boards.moveItem({ itemId: mergeBlocker.itemId, beforeItemId: null });
            yield* scheduler.drain;
            assert.strictEqual((yield* getItem(mergeBlocker.itemId)).status, "queued");
            assert.isDefined((yield* getItem(mergeBlocker.itemId)).mergeResolution?.holdStoppedAt);

            const vetoed = yield* boards.decideHold(
              { itemId: mergeBlocker.itemId, decision: "veto", expectedFailedAt: now },
              "Owner",
            );
            assert.strictEqual(vetoed.item?.mergePriority, false);
            assert.isUndefined(vetoed.item?.mergeResolution?.holdStoppedAt);
            assert.isDefined(vetoed.item?.mergeResolution?.holdVetoedAt);

            const cancelled = yield* boards.decideHold(
              { itemId: mergeBlocker.itemId, decision: "cancel", expectedFailedAt: now },
              "Owner",
            );
            assert.strictEqual(cancelled.item?.mergePriority, false);
            assert.isNull(cancelled.item?.mergeResolution ?? null);

            // 2. Stop a running deploy-recovery blocker on a Manual board -> stays parked
            //    across drains, deployRelease still works, and Escalate clears holdStoppedAt.
            const failed = yield* launchTestDeploy("v2.0.0");
            yield* boards.submitDeployResult({
              threadId: failed.threadId,
              status: "failed",
              failureCategory: "rollout",
              summary: "Rollout failed.",
            });
            yield* scheduler.drain;
            const recovery = (yield* boards.snapshot(projectId)).items.find(
              (entry) => entry.deployRecovery?.releaseId === failed.releaseId,
            );
            assert.ok(recovery?.deployRecovery);
            assert.strictEqual(recovery.status, "working");

            yield* boards.moveItem({ itemId: recovery.itemId, beforeItemId: null });
            yield* scheduler.drain;
            const parkedRecovery = yield* getItem(recovery.itemId);
            assert.strictEqual(parkedRecovery.status, "queued");
            assert.isTrue(parkedRecovery.mergePriority);
            assert.isDefined(parkedRecovery.deployRecovery?.holdStoppedAt);
            assert.strictEqual((yield* boards.ensureBoard(projectId)).status, "running");
            assert.strictEqual((yield* getItem(unrelated.itemId)).status, "working");

            // Retrying the failed deploy directly still succeeds while the recovery stays parked.
            yield* boards.deployRelease({ releaseId: failed.releaseId });
            yield* scheduler.drain;
            assert.strictEqual((yield* getItem(recovery.itemId)).status, "queued");

            // Escalating clears holdStoppedAt and starts the recovery cleanly.
            const escalated = yield* boards.decideHold(
              {
                itemId: recovery.itemId,
                decision: "escalate",
                expectedFailedAt: recovery.deployRecovery.failedAt,
              },
              "Owner",
            );
            assert.strictEqual(escalated.item?.status, "working");
            assert.isUndefined(escalated.item?.deployRecovery?.holdStoppedAt);
          }),
        ),
    );
  });

  it.effect(
    "a queued merge-priority blocker preempts the lowest-priority, newest pausable item and auto-resumes it after landing",
    () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const scheduler = yield* VibeScheduler;
          const store = yield* VibeStore;
          yield* boards.updateBoard({ projectId, maxConcurrentAgents: 2 });

          const older = yield* startItem(world, "Older medium");
          yield* TestClock.adjust(Duration.seconds(5));
          const newer = yield* startItem(world, "Newer medium");
          const blocker = yield* boards.createItem({
            projectId,
            title: "Merge priority fix",
            description: "",
          });
          const now = DateTime.formatIso(yield* DateTime.now);
          yield* store.saveItem({
            ...(yield* getItem(blocker.itemId)),
            mergePriority: true,
            mergeResolution: {
              source: "release-kickback",
              targetBranch: "main",
              conflictFiles: ["src/auth.ts"],
              reviewedCommit: git(world.workspaceRoot, "rev-parse", "main"),
              detail: "Resolve conflict with main.",
              since: now,
            },
          });

          yield* scheduler.drain;
          yield* scheduler.drain;

          assert.strictEqual((yield* getItem(blocker.itemId)).status, "working");
          assert.strictEqual((yield* getItem(older.itemId)).status, "working");
          const displaced = yield* getItem(newer.itemId);
          assert.strictEqual(displaced.status, "queued");
          assert.ok(displaced.preemptedAt);
          assert.deepStrictEqual(
            world.commands
              .filter((command) => command.type === "thread.turn.interrupt")
              .map((command) => command.threadId),
            [newer.workerThreadId],
          );
          assert.isTrue(
            (yield* noteTexts(newer.itemId)).some((text) =>
              text.startsWith(
                'Paused and returned to the front of the queue: merge-priority blocker "Merge priority fix" needed its slot.',
              ),
            ),
          );
          assert.isTrue(
            (yield* noteTexts(blocker.itemId)).some((text) =>
              text.includes(
                'Every slot was busy, so "Newer medium" was paused and went back to the queue.',
              ),
            ),
          );

          // Switching to Manual before the blocker finishes still auto-resumes the displaced item.
          yield* boards.updateBoard({ projectId, autoDequeue: false });
          const untouched = yield* boards.createItem({
            projectId,
            title: "Untouched manual queued",
            description: "",
          });
          yield* store.saveItem({
            ...(yield* getItem(blocker.itemId)),
            status: "done",
            mergePriority: false,
            mergeResolution: null,
          });
          yield* scheduler.drain;
          assert.strictEqual((yield* getItem(newer.itemId)).status, "working");
          assert.isUndefined((yield* getItem(newer.itemId)).preemptedAt);
          assert.strictEqual((yield* getItem(untouched.itemId)).status, "queued");
        }),
      ),
  );

  it.effect(
    "with a running release audit and an ordinary item filling two slots, a failed deploy leaves the audit alone and preempts only the ordinary item",
    () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const scheduler = yield* VibeScheduler;
          yield* boards.updateBoard({
            projectId,
            maxConcurrentAgents: 2,
            autoReleaseReview: true,
          });
          const deploy = yield* launchTestDeploy("v5.3.0");
          const audited = yield* mergingItem(world, "Audited merge");
          git(world.workspaceRoot, "commit", "--allow-empty", "--message", "Unrelated work");
          const building = yield* startItem(world, "Ordinary work");
          yield* scheduler.drain;
          const auditing = yield* getItem(audited.itemId);
          assert.strictEqual(auditing.status, "merging");
          assert.ok(auditing.releaseThreadId);

          const commandsBefore = world.commands.length;
          yield* boards.submitDeployResult({
            threadId: deploy.threadId,
            status: "failed",
            failureCategory: "build",
            summary: "Build failed.",
          });
          yield* scheduler.drain;
          yield* scheduler.drain;

          const repair = (yield* boards.snapshot(projectId)).items.find(
            (item) => item.deployRecovery?.releaseId === deploy.releaseId,
          );
          assert.ok(repair);
          assert.strictEqual(repair.status, "working");
          assert.strictEqual((yield* getItem(audited.itemId)).status, "merging");
          assert.strictEqual((yield* getItem(building.itemId)).status, "queued");
          assert.ok((yield* getItem(building.itemId)).preemptedAt);
          assert.deepStrictEqual(
            world.commands
              .slice(commandsBefore)
              .filter((command) => command.type === "thread.turn.interrupt")
              .map((command) => command.threadId),
            [building.workerThreadId],
          );
        }),
      ),
  );
});
