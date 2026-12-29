// @effect-diagnostics nodeBuiltinImport:off - The worktree test builds a throwaway git repository in a temp directory.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import {
  NonNegativeInt,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  VIBE_RELEASE_THREAD_ID_PREFIX,
  VibeItemId,
  type ModelSelection,
  type OrchestrationCommand,
} from "@t3tools/contracts";
import { isVibeMergeCancelled } from "@t3tools/shared/vibe";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { VibeStore, type VibeItemRecord } from "../persistence/Services/VibeStore.ts";
import { VibeBoards } from "./VibeBoards.ts";
import {
  VIBE_CHECKOUT_CHANGED_AFTER_REVIEW,
  VIBE_TURN_ERROR_GRACE_MS,
  VibeScheduler,
} from "./VibeScheduler.ts";
import {
  type World,
  deployRecoveryFixture,
  drainSettled,
  failingGrades,
  getItem,
  gitOutput,
  gradeAndSettle,
  handInAndOpenReview,
  inspectionRepairReview,
  lastTurnStart,
  launchTestDeploy,
  passingGrades,
  projectId,
  runGit,
  setUp,
  settleTurn,
  startItem,
  submitInspected,
  turnStarts,
  withReviewerEditRepo,
} from "./VibeScheduler.test-fixture.ts";

const assertReviewerEditHold = (item: VibeItemRecord, nextItemId: VibeItemId) =>
  Effect.gen(function* () {
    const boards = yield* VibeBoards;
    const scheduler = yield* VibeScheduler;
    const store = yield* VibeStore;
    const paused = yield* getItem(item.itemId);
    const pause = paused.attention?.reviewerEditPause;
    assert.strictEqual(paused.status, "needs-you");
    assert.strictEqual(paused.attention?.kind, "reviewer-edited");
    assert.ok(pause);
    yield* scheduler.drain;
    yield* scheduler.drain;
    assert.strictEqual((yield* getItem(nextItemId)).status, "queued");
    assert.lengthOf(yield* store.listActiveItems(), 0);
    const blocked = yield* Effect.all([
      Effect.result(boards.startItem(nextItemId)),
      Effect.result(boards.retryItem(item.itemId, "front")),
      Effect.result(boards.retryItem(item.itemId, "end")),
      Effect.result(boards.acceptItem({ itemId: item.itemId })),
      Effect.result(
        boards.decideReviewerEdit({ itemId: item.itemId, pauseId: "stale", decision: "cancel" }),
      ),
    ]);
    for (const result of blocked) assert.strictEqual(result._tag, "Failure");
    return pause;
  });

describe("VibeScheduler shared Release Agent chat", () => {
  const sharedChat = ThreadId.make(`${VIBE_RELEASE_THREAD_ID_PREFIX}${projectId}`);
  const releasePrompts = (world: World) =>
    turnStarts(world).filter((turn) => turn.threadId.startsWith(VIBE_RELEASE_THREAD_ID_PREFIX));

  /** Moves main, so the next merge needs a Release Agent check instead of the zero-drift path. */
  const moveMain = (world: World, file: string) => {
    NodeFS.writeFileSync(NodePath.join(world.workspaceRoot, file), `${file}\n`);
    gitOutput(world.workspaceRoot, "add", file);
    gitOutput(world.workspaceRoot, "commit", "--message", `Add ${file}`);
  };

  /**
   * Starts an item whose merge is being checked in the shared Release Agent chat.
   * With `ownerVersion` the owner ships it from Release under that version.
   */
  const startCheckedItem = Effect.fn("test.startCheckedItem")(function* (
    world: World,
    page = "help",
    ownerVersion?: NonNullable<VibeItemRecord["releaseVersion"]>,
  ) {
    const boards = yield* VibeBoards;
    const scheduler = yield* VibeScheduler;
    yield* boards.updateBoard({
      projectId,
      autoReleaseReview: true,
      releaseApproval: ownerVersion === undefined ? "auto" : "manual",
    });
    const item = yield* startItem(world, `Add a ${page} page`);
    assert.ok(item.worktreePath);
    NodeFS.writeFileSync(NodePath.join(item.worktreePath, `${page}.txt`), `${page}\n`);
    const review = yield* handInAndOpenReview(world, item.itemId);
    moveMain(world, `${page}-push.txt`);
    yield* gradeAndSettle(world, review, passingGrades);
    if (ownerVersion !== undefined) {
      yield* boards.shipRelease({
        projectId,
        itemIds: [item.itemId],
        releaseVersion: ownerVersion,
      });
    }
    yield* scheduler.drain;
    const checked = yield* getItem(item.itemId);
    assert.strictEqual(checked.status, "merging");
    assert.strictEqual(checked.releaseThreadId, sharedChat);
    assert.ok(checked.releasePromptMessageId && checked.worktreePath);
    return {
      itemId: checked.itemId,
      messageId: checked.releasePromptMessageId,
      worktreePath: checked.worktreePath,
    };
  });

  /** Fails a deploy and returns the repair that now holds the board. */
  const failDeploy = Effect.fn("test.failDeploy")(function* (
    deploy: Effect.Success<ReturnType<typeof launchTestDeploy>>,
  ) {
    const boards = yield* VibeBoards;
    yield* boards.submitDeployResult({
      threadId: deploy.threadId,
      status: "failed",
      failureCategory: "tests",
      error: "Red",
      summary: "Deploy failed.",
    });
    const repair = (yield* boards.snapshot(projectId)).items.find((item) => item.deployRecovery);
    assert.ok(repair);
    return repair.itemId;
  });

  /** Builds and passes an item while main moves again, so its merge needs a check. */
  const passItem = Effect.fn("test.passItem")(function* (
    world: World,
    itemId: VibeItemId,
    { file = "fix.txt", push = "second-push.txt" } = {},
  ) {
    const scheduler = yield* VibeScheduler;
    yield* scheduler.drain;
    yield* scheduler.drain;
    const { worktreePath } = yield* getItem(itemId);
    assert.ok(worktreePath);
    NodeFS.writeFileSync(NodePath.join(worktreePath, file), "fix\n");
    const review = yield* inspectionRepairReview(world, itemId);
    moveMain(world, push);
    yield* gradeAndSettle(world, review, passingGrades);
    yield* drainSettled;
    assert.strictEqual((yield* getItem(itemId)).status, "merging");
  });

  const approve = (summary: string) =>
    Effect.gen(function* () {
      const boards = yield* VibeBoards;
      yield* boards.submitReleaseDecision({ threadId: sharedChat, verdict: "approve", summary });
    });

  /** Marks the check's turn as running, or ends it, as the provider would report it. */
  const setCheckTurn = Effect.fn("test.setCheckTurn")(function* (
    world: World,
    messageId: string,
    state: "running" | "completed" | "interrupted",
  ) {
    const sql = yield* SqlClient.SqlClient;
    const sentAt = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
      INSERT OR IGNORE INTO projection_thread_messages
        (message_id, thread_id, role, text, is_streaming, created_at, updated_at)
      VALUES (${messageId}, ${sharedChat}, 'user', 'Check this item.', 0, ${sentAt}, ${sentAt})
    `;
    yield* sql`DELETE FROM projection_turns WHERE turn_id = ${`turn-${messageId}`}`;
    yield* settleTurn(world, { threadId: sharedChat, messageId, state });
  });

  /** Runs the blocker's check while `waiting`, which used the same chat before, needs the owner. */
  const runCheckBeside = Effect.fn("test.runCheckBeside")(function* (
    world: World,
    blockerId: VibeItemId,
    waiting: VibeItemRecord,
  ) {
    const { releasePromptMessageId } = yield* getItem(blockerId);
    assert.ok(releasePromptMessageId);
    yield* setCheckTurn(world, releasePromptMessageId, "running");
    yield* drainSettled;
    assert.deepStrictEqual(yield* getItem(waiting.itemId), waiting);
  });

  /** Approves the check now in the shared chat for `itemId`, and lands it. */
  const landChecked = Effect.fn("test.landChecked")(function* (
    world: World,
    itemId: VibeItemId,
    summary: string,
  ) {
    const checked = yield* getItem(itemId);
    assert.strictEqual(checked.releaseThreadId, sharedChat);
    assert.isNull(checked.releaseDecision);
    assert.ok(checked.releasePromptMessageId);
    yield* approve(summary);
    assert.strictEqual((yield* getItem(itemId)).releaseSummary, summary);
    yield* setCheckTurn(world, checked.releasePromptMessageId, "completed");
    yield* drainSettled;
    yield* drainSettled;
    const landed = yield* getItem(itemId);
    assert.ok(landed.mergedCommit, landed.attention?.message);
  });

  for (const check of ["approved", "silent", "stopped"] as const) {
    it.effect(`gives a repair the shared chat when the held merge's check is ${check}`, () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const scheduler = yield* VibeScheduler;
          const store = yield* VibeStore;
          const held = yield* startCheckedItem(world);
          const repair = yield* failDeploy(yield* launchTestDeploy("v1.0.0"));
          if (check === "approved") yield* approve("The help page is ready.");
          yield* setCheckTurn(
            world,
            held.messageId,
            check === "stopped" ? "interrupted" : "completed",
          );
          yield* passItem(world, repair);
          if (check === "stopped") {
            // A stopped turn gets its grace before the chat is taken.
            assert.isNull((yield* getItem(repair)).releaseThreadId);
            yield* TestClock.adjust(VIBE_TURN_ERROR_GRACE_MS);
            yield* scheduler.drain;
          }

          assert.lengthOf(releasePrompts(world), 2);
          const parked = yield* getItem(held.itemId);
          assert.strictEqual(parked.status, "merging");
          assert.isNull(parked.releaseThreadId);
          assert.isNull(parked.releaseDecision);
          assert.isNull(parked.releaseSummary);
          assert.isTrue(
            (yield* store.listItemNotes(held.itemId, 50)).some((note) =>
              note.text.includes("This item gets a fresh merge check once that lands."),
            ),
          );

          // The verdict given in the reused chat belongs to the repair alone.
          yield* landChecked(world, repair, "The repair is ready.");
          const rechecked = yield* getItem(held.itemId);
          assert.isNull(rechecked.releaseSummary);
          assert.isNull(rechecked.releaseDecision);

          // The held merge is checked again, against the branch the repair landed on.
          assert.lengthOf(releasePrompts(world), 3);
          assert.strictEqual(rechecked.releaseThreadId, sharedChat);
          assert.strictEqual(
            rechecked.releaseAudit?.targetCommit,
            gitOutput(world.workspaceRoot, "rev-parse", "main"),
          );
          assert.strictEqual(gitOutput(held.worktreePath, "show", "HEAD:fix.txt"), "fix");
          yield* landChecked(world, held.itemId, "Still ready after the repair.");
          assert.strictEqual((yield* getItem(repair)).releaseSummary, "The repair is ready.");
          assert.strictEqual(gitOutput(world.workspaceRoot, "show", "main:help.txt"), "help");
        }),
      ),
    );
  }

  it.effect("waits for a running check, keeps its verdict on its item, then takes the chat", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        const held = yield* startCheckedItem(world);
        const repair = yield* failDeploy(yield* launchTestDeploy("v1.0.0"));
        yield* setCheckTurn(world, held.messageId, "running");
        yield* passItem(world, repair);
        yield* TestClock.adjust(Duration.minutes(30));
        yield* drainSettled;

        assert.lengthOf(releasePrompts(world), 1);
        assert.isNull((yield* getItem(repair)).releaseThreadId);
        assert.isFalse(
          world.commands.some(
            (command) =>
              command.type === "thread.turn.interrupt" && command.threadId === sharedChat,
          ),
        );

        yield* approve("The help page is ready.");
        yield* drainSettled;
        const decided = yield* getItem(held.itemId);
        assert.strictEqual(decided.releaseDecision, "approved");
        assert.strictEqual(decided.releaseSummary, "The help page is ready.");
        assert.isNull((yield* getItem(repair)).releaseSummary);
        assert.lengthOf(releasePrompts(world), 1, "its turn has not ended yet");

        yield* setCheckTurn(world, held.messageId, "completed");
        yield* drainSettled;
        assert.lengthOf(releasePrompts(world), 2);
        yield* landChecked(world, repair, "The repair is ready.");
      }),
    ),
  );

  it.effect("waits for a check that was sent but has not started", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        const held = yield* startCheckedItem(world);
        const repair = yield* failDeploy(yield* launchTestDeploy("v1.0.0"));
        yield* passItem(world, repair);
        assert.lengthOf(releasePrompts(world), 1);
        assert.isNull((yield* getItem(repair)).releaseThreadId);
        assert.strictEqual((yield* getItem(held.itemId)).releaseThreadId, sharedChat);
      }),
    ),
  );

  it.effect("asks the owner about edits made during the check it gave up", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        const held = yield* startCheckedItem(world);
        const repair = yield* failDeploy(yield* launchTestDeploy("v1.0.0"));
        NodeFS.writeFileSync(NodePath.join(held.worktreePath, "stray.txt"), "unreviewed\n");
        yield* approve("The help page is ready.");
        yield* setCheckTurn(world, held.messageId, "completed");
        yield* passItem(world, repair);
        yield* landChecked(world, repair, "The repair is ready.");

        const stopped = yield* getItem(held.itemId);
        assert.strictEqual(stopped.status, "needs-you");
        assert.strictEqual(stopped.attention?.kind, "merge-blocked");
        assert.lengthOf(releasePrompts(world), 2);
        assert.notStrictEqual(
          runGit(world.workspaceRoot, ["cat-file", "-e", "main:stray.txt"]).exitCode,
          0,
        );
      }),
    ),
  );

  for (const answered of [false, true]) {
    it.effect(
      answered
        ? "keeps edits the owner accepted when the repair takes the chat"
        : "passes a merge that waits for the owner and leaves its pause alone",
      () =>
        deployRecoveryFixture((world) =>
          Effect.gen(function* () {
            const boards = yield* VibeBoards;
            const held = yield* startCheckedItem(world);
            NodeFS.writeFileSync(NodePath.join(held.worktreePath, "extra.txt"), "accepted\n");
            yield* approve("The help page is ready.");
            yield* setCheckTurn(world, held.messageId, "completed");
            yield* drainSettled;
            const paused = yield* getItem(held.itemId);
            const pauseId = paused.attention?.reviewerEditPause?.id;
            assert.ok(pauseId);
            const deploy = yield* launchTestDeploy("v1.0.0");
            const ref = { itemId: held.itemId, pauseId };
            const resume = Effect.gen(function* () {
              const { checkoutToken } = yield* boards.inspectReviewerEdit(ref);
              yield* boards.decideReviewerEdit({ ...ref, decision: "resume", checkoutToken });
            });
            if (answered) yield* resume;
            const repair = yield* failDeploy(deploy);
            yield* passItem(world, repair);
            assert.lengthOf(releasePrompts(world), 2);
            if (!answered) yield* runCheckBeside(world, repair, paused);
            yield* landChecked(world, repair, "The repair is ready.");

            if (!answered) {
              assert.deepStrictEqual(yield* getItem(held.itemId), paused);
              yield* resume;
              yield* drainSettled;
              yield* drainSettled;
            }
            assert.lengthOf(releasePrompts(world), 3);
            yield* landChecked(world, held.itemId, "Ready with the accepted edit.");
            assert.strictEqual(
              gitOutput(world.workspaceRoot, "show", "main:extra.txt"),
              "accepted",
            );
          }),
        ),
    );
  }

  it.effect("does not resume a stopped merge on the repair's check in the same chat", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        const held = yield* startCheckedItem(world);
        yield* setCheckTurn(world, held.messageId, "interrupted");
        yield* drainSettled;
        const stopped = yield* getItem(held.itemId);
        assert.strictEqual(stopped.attention?.kind, "stopped");
        assert.strictEqual(stopped.releaseThreadId, sharedChat);
        const repair = yield* failDeploy(yield* launchTestDeploy("v1.0.0"));
        yield* passItem(world, repair);
        yield* runCheckBeside(world, repair, stopped);
        // The verdict arrives while the repair's turn is still running.
        yield* approve("The repair is ready.");
        yield* drainSettled;
        const decided = yield* getItem(repair);
        assert.strictEqual(decided.releaseDecision, "approved");
        assert.strictEqual(decided.releaseSummary, "The repair is ready.");
        assert.deepStrictEqual(yield* getItem(held.itemId), stopped);
        assert.isNull(stopped.releaseDecision);
        assert.isNull(stopped.releaseSummary);
        assert.ok(decided.releasePromptMessageId);
        yield* setCheckTurn(world, decided.releasePromptMessageId, "completed");
        yield* drainSettled;
        assert.ok((yield* getItem(repair)).mergedCommit);
        assert.isNull((yield* getItem(held.itemId)).releaseSummary);
      }),
    ),
  );

  it.effect("gives a priority merge the shared chat too", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        const store = yield* VibeStore;
        const held = yield* startCheckedItem(world);
        const priority = yield* startItem(world, "Fix sign-in");
        yield* store.saveItem({ ...(yield* getItem(priority.itemId)), mergePriority: true });
        yield* setCheckTurn(world, held.messageId, "completed");
        yield* passItem(world, priority.itemId);
        assert.lengthOf(releasePrompts(world), 2);
        yield* landChecked(world, priority.itemId, "The priority merge is ready.");
        yield* landChecked(world, held.itemId, "Still ready.");
      }),
    ),
  );

  it.effect(
    "lets a running check finish before a blocker's, and says that is what it waits for",
    () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const store = yield* VibeStore;
          const held = yield* startCheckedItem(world);
          yield* setCheckTurn(world, held.messageId, "running");
          const blocker = yield* startItem(world, "Fix sign-in");
          yield* store.saveItem({ ...(yield* getItem(blocker.itemId)), mergePriority: true });
          yield* passItem(world, blocker.itemId);
          assert.lengthOf(releasePrompts(world), 1);
          const { title } = yield* getItem(held.itemId);
          assert.deepStrictEqual((yield* boards.snapshot(projectId)).blockerWait, {
            itemId: blocker.itemId,
            cause: {
              kind: "merge",
              detail: `the shared Merge Agent chat is auditing "${title}" first`,
            },
          });

          yield* setCheckTurn(world, held.messageId, "completed");
          yield* drainSettled;
          assert.isUndefined((yield* boards.snapshot(projectId)).blockerWait);
          yield* landChecked(world, blocker.itemId, "The fix is ready.");
        }),
      ),
  );

  it.effect("keeps ordinary merges in line for the shared chat", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        const held = yield* startCheckedItem(world);
        yield* approve("The help page is ready.");
        // Its turn is still ending, so the approved merge has not landed and keeps the chat.
        yield* setCheckTurn(world, held.messageId, "running");
        const next = yield* startItem(world, "Add a contact page");
        yield* passItem(world, next.itemId);
        assert.lengthOf(releasePrompts(world), 1);
        assert.isNull((yield* getItem(next.itemId)).releaseThreadId);
        assert.strictEqual((yield* getItem(held.itemId)).releaseDecision, "approved");
      }),
    ),
  );

  it.effect("hands the shared chat to a priority-scheduled ticket before older merges", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const store = yield* VibeStore;
        yield* boards.updateBoard({ projectId, maxConcurrentAgents: 3 });
        const held = yield* startCheckedItem(world);
        yield* setCheckTurn(world, held.messageId, "running");
        const older = yield* startItem(world, "Add a contact page");
        yield* passItem(world, older.itemId);
        yield* TestClock.adjust(Duration.minutes(1));
        const urgent = yield* startItem(world, "Scheduled audit");
        yield* store.saveItem({
          ...(yield* getItem(urgent.itemId)),
          schedule: { kind: "interval", everyMinutes: 600, priority: true },
        });
        yield* passItem(world, urgent.itemId, { file: "audit.txt", push: "third-push.txt" });
        // A check already under way keeps the chat.
        assert.lengthOf(releasePrompts(world), 1);

        yield* approve("The help page is ready.");
        yield* setCheckTurn(world, held.messageId, "completed");
        yield* drainSettled;
        assert.ok((yield* getItem(held.itemId)).mergedCommit);
        assert.strictEqual((yield* getItem(urgent.itemId)).releaseThreadId, sharedChat);
        assert.isNull((yield* getItem(older.itemId)).releaseThreadId);
        yield* landChecked(world, urgent.itemId, "The audit is ready.");
        yield* landChecked(world, older.itemId, "The contact page is ready.");
      }),
    ),
  );

  describe("versions of a merge that a repair overtakes", () => {
    const versionOf = (itemId: VibeItemId) =>
      Effect.map(getItem(itemId), (item) => item.releaseVersion);
    /** The releases that recorded `itemId`, whichever way they ended. */
    const releasesOf = (itemId: VibeItemId) =>
      Effect.gen(function* () {
        const store = yield* VibeStore;
        return (yield* store.listRecentAndActiveReleases(projectId, 20)).filter((release) =>
          release.itemIds.includes(itemId),
        );
      });
    const approveChecked = Effect.fn("test.approveChecked")(function* (
      world: World,
      itemId: VibeItemId,
      version: string,
    ) {
      yield* approve("Ready.");
      const approved = yield* getItem(itemId);
      assert.strictEqual(approved.releaseVersion, version);
      assert.ok(approved.releasePromptMessageId);
      yield* setCheckTurn(world, approved.releasePromptMessageId, "completed");
    });
    /** Starts a merge that holds the board and has no release of its own, up to its check. */
    const startPriorityMerge = Effect.fn("test.startPriorityMerge")(function* (world: World) {
      const boards = yield* VibeBoards;
      const store = yield* VibeStore;
      yield* boards.updateBoard({ projectId, autoReleaseReview: true, releaseApproval: "auto" });
      const { itemId } = yield* startItem(world, "Fix sign-in");
      yield* store.saveItem({ ...(yield* getItem(itemId)), mergePriority: true });
      yield* passItem(world, itemId, { file: "sign-in.txt", push: "first-push.txt" });
      assert.strictEqual((yield* getItem(itemId)).releaseThreadId, sharedChat);
      assert.lengthOf(yield* releasesOf(itemId), 0);
      return itemId;
    });

    it.effect("moves a held release past the version its repair used", () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const held = yield* startCheckedItem(world);
          const deploy = yield* launchTestDeploy("v1.0.0");
          const repair = yield* failDeploy(deploy);
          yield* approveChecked(world, held.itemId, "v1.0.1");
          yield* passItem(world, repair);
          yield* landChecked(world, repair, "The repair is ready.");
          assert.strictEqual(yield* versionOf(repair), "v1.0.1");
          assert.lengthOf(yield* releasesOf(repair), 0, "the repair has no release of its own");

          const { text } = lastTurnStart(world).message;
          assert.include(text, 'the latest merged Vibe version on `main` was "v1.0.1"');
          assert.notInclude(text, "the user requested version");
          yield* landChecked(world, held.itemId, "Still ready after the repair.");
          assert.strictEqual(yield* versionOf(held.itemId), "v1.0.2");
          assert.deepStrictEqual(
            (yield* releasesOf(held.itemId)).map((release) => release.releaseVersion),
            ["v1.0.2"],
          );
        }),
      ),
    );

    it.effect("moves a held merge without a release when it is checked again", () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const store = yield* VibeStore;
          const deploy = yield* launchTestDeploy("v1.0.0");
          const itemId = yield* startPriorityMerge(world);
          const { worktreePath } = yield* getItem(itemId);
          assert.ok(worktreePath);
          NodeFS.writeFileSync(NodePath.join(worktreePath, "extra.txt"), "accepted\n");
          yield* approveChecked(world, itemId, "v1.0.1");
          yield* drainSettled;
          const paused = yield* getItem(itemId);
          const pauseId = paused.attention?.reviewerEditPause?.id;
          assert.ok(pauseId);
          // Stands in for an approved merge that has neither a hold nor a release of its own,
          // so a repair can go first. The board refuses a veto while an edit is undecided.
          yield* store.saveItem({ ...paused, mergePriority: false });

          const repair = yield* failDeploy(deploy);
          yield* passItem(world, repair);
          yield* landChecked(world, repair, "The repair is ready.");
          assert.strictEqual(yield* versionOf(repair), "v1.0.1");

          const ref = { itemId, pauseId };
          const { checkoutToken } = yield* boards.inspectReviewerEdit(ref);
          yield* boards.decideReviewerEdit({ ...ref, decision: "resume", checkoutToken });
          yield* drainSettled;
          yield* drainSettled;
          assert.notInclude(
            lastTurnStart(world).message.text,
            "the user requested version",
            "Vibe chose the earlier version, not the owner",
          );
          yield* landChecked(world, itemId, "Ready with the accepted edit.");
          assert.strictEqual(yield* versionOf(itemId), "v1.0.2");
        }),
      ),
    );

    it.effect("moves an approved merge without a release that lands without a new check", () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const deploy = yield* launchTestDeploy("v1.0.0");
          const itemId = yield* startPriorityMerge(world);
          // The owner's uncommitted copy of the same file stops the approved merge.
          const local = NodePath.join(world.workspaceRoot, "sign-in.txt");
          NodeFS.writeFileSync(local, "local edit\n");
          yield* approveChecked(world, itemId, "v1.0.1");
          yield* drainSettled;
          const blocked = yield* getItem(itemId);
          assert.strictEqual(blocked.attention?.kind, "merge-blocked");
          assert.strictEqual(blocked.releaseDecision, "approved");
          NodeFS.rmSync(local);

          const repair = yield* failDeploy(deploy);
          yield* passItem(world, repair);
          yield* landChecked(world, repair, "The repair is ready.");
          assert.strictEqual(yield* versionOf(repair), "v1.0.1");

          const checks = releasePrompts(world).length;
          yield* boards.retryItem(itemId, "front");
          yield* drainSettled;
          yield* drainSettled;
          const landed = yield* getItem(itemId);
          assert.ok(landed.mergedCommit, landed.attention?.message);
          assert.lengthOf(releasePrompts(world), checks, "it lands on its earlier approval");
          assert.strictEqual(landed.releaseVersion, "v1.0.2");
        }),
      ),
    );

    it.effect("keeps the version the owner asked for", () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const deploy = yield* launchTestDeploy("v1.0.0");
          const held = yield* startCheckedItem(world, "help", "v1.0.1");
          const repair = yield* failDeploy(deploy);
          yield* approveChecked(world, held.itemId, "v1.0.1");
          yield* passItem(world, repair);
          yield* landChecked(world, repair, "The repair is ready.");
          assert.strictEqual(yield* versionOf(repair), "v1.0.2");

          assert.include(lastTurnStart(world).message.text, 'the user requested version "v1.0.1"');
          yield* landChecked(world, held.itemId, "Still ready after the repair.");
          assert.strictEqual(yield* versionOf(held.itemId), "v1.0.1");
          assert.deepStrictEqual(
            (yield* releasesOf(held.itemId)).map((release) => release.releaseVersion),
            ["v1.0.1"],
          );
        }),
      ),
    );

    it.effect("gives no version to a held merge that has nothing left to land", () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const held = yield* startCheckedItem(world);
          const repair = yield* failDeploy(yield* launchTestDeploy("v1.0.0"));
          yield* approveChecked(world, held.itemId, "v1.0.1");
          yield* passItem(world, repair);
          yield* landChecked(world, repair, "The repair is ready.");
          // Main already has the same page from someone else's commit.
          NodeFS.writeFileSync(NodePath.join(world.workspaceRoot, "help.txt"), "help\n");
          gitOutput(world.workspaceRoot, "add", "help.txt");
          gitOutput(world.workspaceRoot, "commit", "--message", "Add the same help page");
          yield* landChecked(world, held.itemId, "Nothing left to merge.");

          const done = yield* getItem(held.itemId);
          assert.strictEqual(done.status, "done", done.attention?.message);
          assert.isNull(done.releaseVersion);
          assert.deepStrictEqual(
            (yield* releasesOf(held.itemId)).map((release) => release.status),
            ["cancelled"],
          );
        }),
      ),
    );
  });

  describe("after a stopped check, on a board without a hold", () => {
    /** Checks an item in the shared chat, then stops that check so the item needs the owner. */
    const startStoppedItem = Effect.fn("test.startStoppedItem")(function* (
      world: World,
      page: string,
    ) {
      const { itemId, messageId } = yield* startCheckedItem(world, page);
      yield* setCheckTurn(world, messageId, "interrupted");
      yield* drainSettled;
      const stopped = yield* getItem(itemId);
      assert.strictEqual(stopped.status, "needs-you");
      assert.strictEqual(stopped.attention?.kind, "stopped");
      assert.strictEqual(stopped.releaseThreadId, sharedChat);
      return stopped;
    });

    /** Checks a later item in the chat a stopped item used, with that check's turn running. */
    const runLaterCheck = Effect.fn("test.runLaterCheck")(function* (world: World) {
      const later = yield* startCheckedItem(world, "contact");
      assert.isFalse((yield* getItem(later.itemId)).mergePriority, "nothing holds the board");
      yield* setCheckTurn(world, later.messageId, "running");
      return later;
    });

    /** What the board shows for an item: its status, and whether it is listed as needing you. */
    const shownAs = Effect.fn("test.shownAs")(function* (itemId: VibeItemId) {
      const boards = yield* VibeBoards;
      const { items } = yield* boards.snapshot(projectId);
      const { attentionItems } = (yield* boards.overview).boards[0] ?? {};
      return {
        status: items.find((item) => item.itemId === itemId)?.status,
        needsYou: (attentionItems ?? []).some((item) => item.itemId === itemId),
      };
    });

    /** The stopped item is untouched in the store and still asks for the owner on the board. */
    const assertStillStopped = Effect.fn("test.assertStillStopped")(function* (
      stopped: VibeItemRecord,
    ) {
      yield* drainSettled;
      assert.deepStrictEqual(yield* getItem(stopped.itemId), stopped);
      assert.deepStrictEqual(yield* shownAs(stopped.itemId), {
        status: "needs-you",
        needsYou: true,
      });
    });

    it.effect("a later item's check never resumes it, and the verdict stays on that item", () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const stopped = yield* startStoppedItem(world, "help");
          const later = yield* runLaterCheck(world);
          yield* assertStillStopped(stopped);

          yield* approve("The contact page is ready.");
          const decided = yield* getItem(later.itemId);
          assert.strictEqual(decided.releaseDecision, "approved");
          assert.strictEqual(decided.releaseSummary, "The contact page is ready.");
          yield* assertStillStopped(stopped);

          yield* setCheckTurn(world, later.messageId, "completed");
          yield* drainSettled;
          assert.ok((yield* getItem(later.itemId)).mergedCommit);
          yield* assertStillStopped(stopped);
        }),
      ),
    );

    it.effect("saving it while the approved check's turn is ending does not resume it", () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const store = yield* VibeStore;
          const stopped = yield* startStoppedItem(world, "help");
          yield* runLaterCheck(world);
          yield* approve("The contact page is ready.");
          yield* TestClock.adjust("1 second");
          const edited = { ...stopped, updatedAt: DateTime.formatIso(yield* DateTime.now) };
          yield* store.saveItem(edited);
          yield* assertStillStopped(edited);
        }),
      ),
    );

    it.effect("only the item checked last resumes when both checks were stopped", () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const stopped = yield* startStoppedItem(world, "help");
          const later = yield* runLaterCheck(world);
          yield* setCheckTurn(world, later.messageId, "interrupted");
          yield* drainSettled;
          assert.strictEqual((yield* getItem(later.itemId)).status, "needs-you");

          yield* setCheckTurn(world, later.messageId, "running");
          yield* assertStillStopped(stopped);
          assert.strictEqual((yield* getItem(later.itemId)).status, "merging");
          yield* approve("The contact page is ready.");
          assert.strictEqual(
            (yield* getItem(later.itemId)).releaseSummary,
            "The contact page is ready.",
          );
          yield* assertStillStopped(stopped);
        }),
      ),
    );

    it.effect("a check that sent its item back does not resume it while its turn is ending", () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const store = yield* VibeStore;
          const stopped = yield* startStoppedItem(world, "help");
          const later = yield* runLaterCheck(world);
          yield* boards.submitReleaseDecision({
            threadId: sharedChat,
            verdict: "request_changes",
            summary: "The contact page needs a title.",
          });
          const sentBack = yield* getItem(later.itemId);
          assert.strictEqual(sentBack.status, "working");
          assert.strictEqual(sentBack.releaseDecision, "changes-requested");
          // The sent-back item holds the board. Without the hold, only the chat's owner decides.
          yield* store.saveItem({ ...sentBack, mergePriority: false });
          yield* assertStillStopped(stopped);
        }),
      ),
    );

    for (const deleted of [false, true]) {
      it.effect(
        deleted
          ? "deleting a cancelled item while its check is ending does not resume it"
          : "a cancelled merge's late verdict lands nowhere, and Retry merge checks it again",
        () =>
          deployRecoveryFixture((world) =>
            Effect.gen(function* () {
              const boards = yield* VibeBoards;
              const stopped = yield* startStoppedItem(world, "help");
              const later = yield* runLaterCheck(world);
              yield* boards.cancelMerge(later.itemId, { kind: "owner" });
              if (deleted) yield* boards.deleteItem(later.itemId);
              // The provider has not stopped the turn yet, so its verdict can still arrive.
              yield* assertStillStopped(stopped);
              const refused = yield* Effect.flip(approve("The contact page is ready."));
              assert.include(String(refused.detail), "This merge audit is already closed");
              yield* assertStillStopped(stopped);

              yield* setCheckTurn(world, later.messageId, "interrupted");
              yield* assertStillStopped(stopped);
              if (deleted) return;
              const cancelled = yield* getItem(later.itemId);
              assert.strictEqual(cancelled.status, "needs-you");
              assert.isTrue(isVibeMergeCancelled(cancelled));
              assert.isNull(cancelled.releaseSummary);

              yield* boards.retryItem(later.itemId, "front");
              yield* drainSettled;
              assert.notStrictEqual(
                (yield* getItem(later.itemId)).releasePromptMessageId,
                later.messageId,
              );
              yield* landChecked(world, later.itemId, "The contact page is still ready.");
              yield* assertStillStopped(stopped);
            }),
          ),
      );
    }

    it.effect("pausing the board while a later check is ending still shows it as stopped", () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const stopped = yield* startStoppedItem(world, "help");
          const later = yield* runLaterCheck(world);
          world.deferInterrupts.add(sharedChat);
          yield* boards.updateBoard({ projectId, status: "paused" });
          const paused = yield* getItem(later.itemId);
          assert.strictEqual(paused.status, "queued");
          assert.isNull(paused.releaseThreadId);
          yield* assertStillStopped(stopped);
        }),
      ),
    );

    it.effect("its own check working again resumes it, though landed items used the chat", () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const landed = yield* startCheckedItem(world, "contact");
          yield* landChecked(world, landed.itemId, "The contact page is ready.");
          assert.strictEqual((yield* getItem(landed.itemId)).releaseThreadId, sharedChat);
          const stopped = yield* startStoppedItem(world, "help");
          yield* assertStillStopped(stopped);

          assert.ok(stopped.releasePromptMessageId);
          yield* setCheckTurn(world, stopped.releasePromptMessageId, "running");
          assert.deepStrictEqual(yield* shownAs(stopped.itemId), {
            status: "merging",
            needsYou: false,
          });
          yield* drainSettled;
          const resumed = yield* getItem(stopped.itemId);
          assert.strictEqual(resumed.status, "merging");
          assert.isNull(resumed.attention);
          yield* landChecked(world, stopped.itemId, "The help page is ready.");
        }),
      ),
    );
  });

  it.effect("resets stale shared Merge Agent chat titles on reuse", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const sql = yield* SqlClient.SqlClient;
        const staleTitle = "Release Agent (Vibe project)";
        const expectedTitle = "Merge Agent (Vibe project)";
        const updatedModel: ModelSelection = {
          instanceId: ProviderInstanceId.make("provider-b"),
          model: "merge-model-v2",
        };
        const latestModel: ModelSelection = {
          instanceId: ProviderInstanceId.make("provider-c"),
          model: "merge-model-v3",
        };
        const sharedCreates = () =>
          world.commands.filter(
            (command) => command.type === "thread.create" && command.threadId === sharedChat,
          );
        const sharedMetaUpdates = () =>
          world.commands.filter(
            (command): command is Extract<OrchestrationCommand, { type: "thread.meta.update" }> =>
              command.type === "thread.meta.update" && command.threadId === sharedChat,
          );
        const setStaleTitle = Effect.gen(function* () {
          const shell = world.shells.get(sharedChat);
          assert.ok(shell);
          world.shells.set(sharedChat, { ...shell, title: staleTitle });
          yield* sql`
            UPDATE projection_threads
            SET title = ${staleTitle}
            WHERE thread_id = ${sharedChat}
          `;
        });
        const projectedTitle = Effect.gen(function* () {
          const rows = yield* sql<{ readonly title: string }>`
            SELECT title FROM projection_threads WHERE thread_id = ${sharedChat}
          `;
          return rows[0]?.title;
        });

        const first = yield* startCheckedItem(world, "help");
        assert.lengthOf(sharedCreates(), 1);
        assert.lengthOf(sharedMetaUpdates(), 0);
        assert.strictEqual(world.shells.get(sharedChat)?.title, expectedTitle);
        yield* landChecked(world, first.itemId, "The help page is ready.");

        // 1. Stale title with unchanged model resets the title without a model update.
        yield* setStaleTitle;
        const second = yield* startCheckedItem(world, "pricing");
        assert.lengthOf(sharedCreates(), 1);
        assert.lengthOf(sharedMetaUpdates(), 1);
        const titleOnlyUpdate = sharedMetaUpdates().at(-1);
        assert.ok(titleOnlyUpdate);
        assert.strictEqual(titleOnlyUpdate.title, expectedTitle);
        assert.isUndefined(titleOnlyUpdate.modelSelection);
        assert.strictEqual(world.shells.get(sharedChat)?.title, expectedTitle);
        assert.strictEqual(yield* projectedTitle, expectedTitle);
        yield* landChecked(world, second.itemId, "The pricing page is ready.");

        // 2. Already current title with unchanged model dispatches no meta update.
        const third = yield* startCheckedItem(world, "about");
        assert.lengthOf(sharedCreates(), 1);
        assert.lengthOf(sharedMetaUpdates(), 1);
        yield* landChecked(world, third.itemId, "The about page is ready.");

        // 3. Current title with a changed model updates only modelSelection.
        yield* boards.updateBoard({ projectId, releaseModelSelection: updatedModel });
        const fourth = yield* startCheckedItem(world, "faq");
        assert.lengthOf(sharedCreates(), 1);
        assert.lengthOf(sharedMetaUpdates(), 2);
        const modelOnlyUpdate = sharedMetaUpdates().at(-1);
        assert.ok(modelOnlyUpdate);
        assert.isUndefined(modelOnlyUpdate.title);
        assert.deepStrictEqual(modelOnlyUpdate.modelSelection, updatedModel);
        assert.strictEqual(world.shells.get(sharedChat)?.title, expectedTitle);
        assert.deepStrictEqual(world.shells.get(sharedChat)?.modelSelection, updatedModel);
        yield* landChecked(world, fourth.itemId, "The faq page is ready.");

        // 4. Stale title with a changed model updates both fields in a single meta update.
        yield* setStaleTitle;
        yield* boards.updateBoard({ projectId, releaseModelSelection: latestModel });
        const fifth = yield* startCheckedItem(world, "status");
        assert.lengthOf(sharedCreates(), 1);
        assert.lengthOf(sharedMetaUpdates(), 3);
        const combinedUpdate = sharedMetaUpdates().at(-1);
        assert.ok(combinedUpdate);
        assert.strictEqual(combinedUpdate.title, expectedTitle);
        assert.deepStrictEqual(combinedUpdate.modelSelection, latestModel);
        assert.strictEqual(world.shells.get(sharedChat)?.title, expectedTitle);
        assert.strictEqual(yield* projectedTitle, expectedTitle);
        assert.deepStrictEqual(world.shells.get(sharedChat)?.modelSelection, latestModel);
        yield* landChecked(world, fifth.itemId, "The status page is ready.");
      }),
    ),
  );
});

describe("VibeScheduler reviewer-edited decisions", () => {
  for (const outcome of [
    "passed",
    "failed",
    "ungraded",
    "cancel",
    "legacy",
    "commit-fails",
    "changed-after-resume",
    "failed-changed-after-resume",
    "changed-after-inspection",
  ] as const) {
    it.effect(`holds a review slot and handles a ${outcome} attempt in place`, () =>
      withReviewerEditRepo((world) =>
        Effect.gen(function* () {
          const boards = yield* setUp;
          const scheduler = yield* VibeScheduler;
          const store = yield* VibeStore;
          yield* boards.updateBoard({
            projectId,
            maxConcurrentAgents: NonNegativeInt.make(1),
            releaseApproval: "manual",
          });
          const item = yield* startItem(world, "First item");
          assert.ok(item.worktreePath && item.workerThreadId);
          const next = yield* boards.createItem({
            projectId,
            title: "Second item",
            description: "Waiting in queue.",
          });
          const review = yield* handInAndOpenReview(world, item.itemId);
          NodeFS.writeFileSync(NodePath.join(item.worktreePath, "app.txt"), "edited by reviewer\n");
          const grades =
            outcome === "failed" || outcome === "failed-changed-after-resume"
              ? failingGrades
              : passingGrades;
          if (outcome === "ungraded") {
            yield* settleTurn(world, {
              threadId: review.reviewerThreadId,
              messageId: review.promptMessageId,
              state: "completed",
            });
            yield* drainSettled;
          } else {
            yield* gradeAndSettle(world, review, grades);
          }
          let pauseId = (yield* assertReviewerEditHold(item, next.itemId)).id;
          const paused = yield* getItem(item.itemId);
          const saved = Option.getOrThrow(yield* store.getReview(review.reviewId));
          assert.strictEqual(paused.activeReviewId, review.reviewId);
          assert.strictEqual(saved.status, "paused");
          assert.deepEqual(saved.grades, outcome === "ungraded" ? [] : grades);
          // The round's original target applies even if the board policy changed while paused.
          if (outcome === "passed") yield* boards.updateBoard({ projectId, targetGrade: "A+" });
          if (outcome === "legacy") {
            assert.ok(paused.attention);
            const { reviewerEditPause: _, ...legacyAttention } = paused.attention;
            yield* store.saveItem({ ...paused, attention: legacyAttention });
            yield* store.saveReview({
              ...saved,
              status: "invalid",
              completedAt: legacyAttention.at,
            });
            pauseId = legacyAttention.at;
          }
          const shell = world.shells.get(item.workerThreadId);
          assert.ok(shell?.latestTurn);
          world.shells.set(item.workerThreadId, {
            ...shell,
            latestTurn: { ...shell.latestTurn, state: "running" },
          });
          yield* scheduler.drain;
          assert.strictEqual((yield* getItem(item.itemId)).attention?.kind, "reviewer-edited");
          world.shells.set(item.workerThreadId, shell);

          const ref = { itemId: item.itemId, pauseId };
          const preview = yield* boards.inspectReviewerEdit(ref);
          const input =
            outcome === "cancel"
              ? { ...ref, decision: "cancel" as const }
              : { ...ref, decision: "resume" as const, checkoutToken: preview.checkoutToken };
          if (outcome === "changed-after-inspection") {
            NodeFS.writeFileSync(NodePath.join(item.worktreePath, "app.txt"), "unseen revision\n");
            NodeFS.writeFileSync(NodePath.join(item.worktreePath, "unseen.txt"), "new file\n");
            const decision = yield* Effect.result(boards.decideReviewerEdit(input));
            assert.strictEqual(decision._tag, "Failure");
            if (decision._tag === "Failure")
              assert.strictEqual(decision.failure._tag, "VibeReviewerEditStaleError");
            yield* assertReviewerEditHold(item, next.itemId);
            assert.strictEqual(gitOutput(item.worktreePath, "show", "HEAD:app.txt"), "base");
            const fresh = yield* boards.inspectReviewerEdit(ref);
            assert.notEqual(fresh.checkoutToken, preview.checkoutToken);
            assert.include(fresh.diff, "+unseen revision");
            yield* boards.decideReviewerEdit({
              ...ref,
              decision: "resume",
              checkoutToken: fresh.checkoutToken,
            });
            yield* scheduler.drain;
            assert.strictEqual((yield* getItem(item.itemId)).status, "working");
            assert.strictEqual(
              gitOutput(item.worktreePath, "show", "HEAD:app.txt"),
              "unseen revision",
            );
            return;
          }
          const resumed = yield* boards.decideReviewerEdit(input);
          assert.strictEqual(
            resumed.status,
            outcome === "cancel" ? "needs-you" : outcome === "ungraded" ? "working" : "reviewing",
          );
          assert.strictEqual(
            (yield* Effect.result(boards.decideReviewerEdit(input)))._tag,
            "Failure",
          );
          const hook = NodePath.join(world.workspaceRoot, ".git", "hooks", "pre-commit");
          if (outcome === "commit-fails") {
            NodeFS.writeFileSync(hook, "#!/bin/sh\necho 'review commit rejected' >&2\nexit 1\n", {
              mode: 0o755,
            });
          }
          if (outcome === "failed-changed-after-resume") {
            // Delay Builder dispatch while its chat shell is temporarily unprojected.
            const sql = yield* SqlClient.SqlClient;
            world.shells.delete(item.workerThreadId);
            world.acceptedCommandIds.delete(`vibe-thread:${item.workerThreadId}`);
            yield* sql`DELETE FROM projection_threads WHERE thread_id = ${item.workerThreadId}`;
            yield* scheduler.drain;
            world.shells.set(item.workerThreadId, shell);
            assert.strictEqual((yield* getItem(item.itemId)).status, "working");
            assert.isNull((yield* getItem(item.itemId)).promptMessageId);
          }
          if (outcome === "changed-after-resume" || outcome === "failed-changed-after-resume") {
            NodeFS.writeFileSync(
              NodePath.join(item.worktreePath, "app.txt"),
              "changed after acknowledgement\n",
            );
          }
          yield* scheduler.drain;
          yield* scheduler.drain;
          const after = yield* getItem(item.itemId);
          assert.strictEqual(after.worktreePath, item.worktreePath);
          assert.strictEqual(after.workerThreadId, item.workerThreadId);
          if (outcome === "cancel") {
            assert.strictEqual(after.attention?.kind, "reviewer-edit-cancelled");
            assert.strictEqual(after.activeReviewId, null);
            assert.strictEqual(
              Option.getOrThrow(yield* store.getReview(review.reviewId)).status,
              "invalid",
            );
            const overview = yield* boards.overview;
            const boardOverview = overview.boards.find((b) => b.projectId === projectId);
            assert.strictEqual(boardOverview?.counts.needsYou ?? 0, 0);
            assert.lengthOf(boardOverview?.attentionItems ?? [], 0);
            assert.strictEqual((yield* getItem(next.itemId)).status, "working");
            assert.strictEqual(
              NodeFS.readFileSync(NodePath.join(item.worktreePath, "app.txt"), "utf8"),
              "edited by reviewer\n",
            );
            assert.strictEqual((yield* boards.retryItem(item.itemId, "front")).status, "queued");
          } else if (outcome === "failed" || outcome === "ungraded") {
            assert.strictEqual(after.status, "working");
            assert.strictEqual((yield* getItem(next.itemId)).status, "queued");
            assert.include(
              lastTurnStart(world).message.text,
              outcome === "failed" ? failingGrades[1]!.findings : "verify the work again",
            );
          } else if (outcome === "commit-fails") {
            assert.strictEqual(after.attention?.kind, "review-commit-blocked");
            assert.include(after.attention?.message ?? "", "review commit rejected");
            assert.strictEqual(gitOutput(item.worktreePath, "show", "HEAD:app.txt"), "base");
            assert.strictEqual((yield* getItem(next.itemId)).status, "queued");
            assert.lengthOf(yield* store.listActiveItems(), 0);
            const waiting = yield* getItem(next.itemId);
            // Model an already occupied board, such as a limit lowered while another item was running.
            yield* store.saveItem({ ...waiting, status: "working" });
            const busy = yield* Effect.result(boards.retryItem(item.itemId, "front"));
            assert.strictEqual(busy._tag, "Failure");
            if (busy._tag === "Failure") assert.include(busy.failure.message, "currently busy");
            assert.strictEqual(
              (yield* getItem(item.itemId)).attention?.kind,
              "review-commit-blocked",
            );
            assert.lengthOf(yield* store.listActiveItems(), 1);
            yield* store.saveItem(waiting);
            NodeFS.unlinkSync(hook);
            assert.strictEqual((yield* boards.retryItem(item.itemId, "front")).status, "reviewing");
            yield* scheduler.drain;
            assert.strictEqual((yield* getItem(item.itemId)).status, "working");
            assert.strictEqual(
              gitOutput(item.worktreePath, "show", "HEAD:app.txt"),
              "edited by reviewer",
            );
          } else if (
            outcome === "changed-after-resume" ||
            outcome === "failed-changed-after-resume"
          ) {
            assert.strictEqual(after.attention?.kind, "reviewer-edited");
            assert.notEqual(after.attention?.reviewerEditPause?.id, pauseId);
            assert.strictEqual(gitOutput(item.worktreePath, "show", "HEAD:app.txt"), "base");
            assert.strictEqual((yield* getItem(next.itemId)).status, "queued");
          } else {
            assert.strictEqual(after.status, "working");
            assert.strictEqual(
              Option.getOrThrow(yield* store.getReview(review.reviewId)).status,
              "invalid",
            );
            assert.strictEqual(
              gitOutput(item.worktreePath, "show", "HEAD:app.txt"),
              "edited by reviewer",
            );
            yield* drainSettled;
            assert.equal((yield* getItem(item.itemId)).status, "working");
            const updated = yield* getItem(item.itemId);
            assert.ok(updated.workerThreadId && updated.promptMessageId);
            yield* submitInspected({
              threadId: updated.workerThreadId,
              summary: "Rechecked the edited file",
            });
            yield* settleTurn(world, {
              threadId: updated.workerThreadId,
              messageId: updated.promptMessageId,
              state: "completed",
              reply: "Rechecked.\nAGENT_STOP",
            });
            yield* drainSettled;
            const fresh = Option.getOrThrow(yield* store.latestReview(item.itemId));
            assert.notEqual(fresh.reviewId, review.reviewId);
            assert.strictEqual(fresh.status, "running");
            assert.strictEqual(
              fresh.reviewedCommit,
              gitOutput(item.worktreePath, "rev-parse", "HEAD"),
            );
          }
        }),
      ),
    );
  }

  it.effect(
    "pauses an unverified passing review with verificationFailed when checkout is unreadable",
    () =>
      withReviewerEditRepo((world) =>
        Effect.gen(function* () {
          const boards = yield* setUp;
          const store = yield* VibeStore;
          yield* boards.updateBoard({ projectId, maxConcurrentAgents: NonNegativeInt.make(1) });
          const item = yield* startItem(world, "Unreadable passing item");
          assert.ok(item.worktreePath);
          const next = yield* boards.createItem({
            projectId,
            title: "Queued work",
            description: "Must wait while unreadable passing review is paused",
          });
          const review = yield* handInAndOpenReview(world, item.itemId);
          // Break Git metadata in the worktree so snapshotVibeCheckout fails on an unverified passing review.
          NodeFS.unlinkSync(NodePath.join(item.worktreePath, ".git"));
          yield* gradeAndSettle(world, review, passingGrades);
          const paused = yield* getItem(item.itemId);
          assert.strictEqual(paused.status, "needs-you");
          assert.strictEqual(paused.attention?.kind, "reviewer-edited");
          assert.strictEqual(paused.attention?.reviewerEditPause?.verificationFailed, true);
          assert.strictEqual(
            Option.getOrThrow(yield* store.getReview(review.reviewId)).status,
            "paused",
          );
          const acceptPaused = yield* Effect.result(
            boards.acceptItem({ itemId: item.itemId, reviewId: review.reviewId }),
          );
          assert.strictEqual(acceptPaused._tag, "Failure");
          assert.strictEqual((yield* getItem(next.itemId)).status, "queued");
        }),
      ),
  );

  it.effect("allows moving a commit-blocked item to the end of the queue to free its slot", () =>
    withReviewerEditRepo((world) =>
      Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        yield* boards.updateBoard({ projectId, maxConcurrentAgents: NonNegativeInt.make(1) });
        const item = yield* startItem(world, "Blocked commit item");
        assert.ok(item.worktreePath);
        const next = yield* boards.createItem({
          projectId,
          title: "Waiting item",
          description: "Should start once commit-blocked item moves to queue",
        });
        const review = yield* handInAndOpenReview(world, item.itemId);
        NodeFS.writeFileSync(NodePath.join(item.worktreePath, "app.txt"), "edited by reviewer\n");
        yield* gradeAndSettle(world, review, passingGrades);
        const pauseId = (yield* assertReviewerEditHold(item, next.itemId)).id;
        const hook = NodePath.join(world.workspaceRoot, ".git", "hooks", "pre-commit");
        NodeFS.writeFileSync(hook, "#!/bin/sh\necho 'blocked hook' >&2\nexit 1\n", { mode: 0o755 });
        const preview = yield* boards.inspectReviewerEdit({ itemId: item.itemId, pauseId });
        yield* boards.decideReviewerEdit({
          itemId: item.itemId,
          pauseId,
          decision: "resume",
          checkoutToken: preview.checkoutToken,
        });
        yield* scheduler.drain;
        assert.strictEqual((yield* getItem(item.itemId)).attention?.kind, "review-commit-blocked");
        assert.strictEqual((yield* getItem(next.itemId)).status, "queued");
        // Move the commit-blocked item to the end of the queue to release its reserved slot.
        const requeued = yield* boards.retryItem(item.itemId, "end");
        assert.strictEqual(requeued.status, "queued");
        assert.isNull(requeued.attention);
        const store = yield* VibeStore;
        assert.strictEqual(
          Option.getOrThrow(yield* store.getReview(review.reviewId)).status,
          "invalid",
        );
        yield* scheduler.drain;
        assert.strictEqual((yield* getItem(next.itemId)).status, "working");
      }),
    ),
  );

  for (const outcome of [
    "resume",
    "cancel",
    "delete",
    "cancel-active",
    "changed-after-resume",
    "changed-after-inspection",
    "target-moved",
    "commit-fails",
    "commit-fails-requeue",
  ] as const) {
    it.effect(`holds a Release Agent slot and handles ${outcome}`, () =>
      withReviewerEditRepo((world) =>
        Effect.gen(function* () {
          const boards = yield* setUp;
          const scheduler = yield* VibeScheduler;
          const store = yield* VibeStore;
          yield* boards.updateBoard({
            projectId,
            maxConcurrentAgents: NonNegativeInt.make(1),
            releaseApproval: "manual",
          });
          const item = yield* startItem(world, "First item");
          assert.ok(item.worktreePath);
          const checkout = item.worktreePath;
          NodeFS.writeFileSync(NodePath.join(checkout, "app.txt"), "builder changes\n");
          const review = yield* handInAndOpenReview(world, item.itemId);
          yield* gradeAndSettle(world, review, passingGrades);
          const release = yield* boards.shipRelease({ projectId });
          yield* scheduler.drain;
          const auditing = yield* getItem(item.itemId);
          assert.ok(auditing.releaseThreadId);
          const next = yield* boards.createItem({
            projectId,
            title: "Second item",
            description: "Waiting in queue.",
          });
          NodeFS.writeFileSync(NodePath.join(checkout, "app.txt"), "staged audit change\n");
          gitOutput(checkout, "add", "app.txt");
          NodeFS.writeFileSync(
            NodePath.join(checkout, "app.txt"),
            "staged and unstaged audit changes\n",
          );
          NodeFS.writeFileSync(NodePath.join(checkout, "audit.txt"), "untracked audit change\n");
          assert.ok(auditing.releasePromptMessageId);
          const shell = world.shells.get(auditing.releaseThreadId);
          assert.ok(shell);
          if (outcome === "cancel-active") {
            world.shells.set(auditing.releaseThreadId, {
              ...shell,
              latestTurn: { turnId: TurnId.make("release-running"), state: "running" } as never,
            });
          }
          yield* boards.submitReleaseDecision({
            threadId: auditing.releaseThreadId,
            verdict: "approve",
            summary: "Release approved.",
            releaseVersion: "v1.2.3",
          });
          yield* scheduler.drain;
          if (outcome === "cancel-active") {
            assert.strictEqual(
              (yield* getItem(item.itemId)).status,
              "merging",
              "still-active release cannot pause",
            );
            // Model a pause persisted by a previous version while its turn was still active.
            const current = yield* getItem(item.itemId);
            yield* store.saveItem({
              ...current,
              status: "needs-you",
              attention: {
                kind: "reviewer-edited",
                message: "Pending decision",
                at: current.updatedAt,
                reviewerEditPause: { id: "legacy-active", source: "release" },
              },
            });
            const commandsBefore = world.commands.length;
            const waiting = yield* boards.decideReviewerEdit({
              itemId: item.itemId,
              pauseId: "legacy-active",
              decision: "cancel",
            });
            assert.strictEqual(waiting.attention?.reviewerEditPause?.cancelling, true);
            assert.isTrue(
              world.commands
                .slice(commandsBefore)
                .some(
                  (command) =>
                    command.type === "thread.turn.interrupt" &&
                    command.threadId === auditing.releaseThreadId,
                ),
            );
            yield* scheduler.drain;
            assert.strictEqual((yield* getItem(next.itemId)).status, "queued");
            yield* settleTurn(world, {
              threadId: auditing.releaseThreadId,
              messageId: auditing.releasePromptMessageId,
              state: "interrupted",
            });
            yield* scheduler.drain;
            assert.strictEqual(
              (yield* getItem(item.itemId)).attention?.kind,
              "reviewer-edit-cancelled",
            );
            assert.strictEqual((yield* getItem(next.itemId)).status, "working");
            assert.strictEqual(
              Option.getOrThrow(yield* store.getRelease(release.releaseId)).status,
              "cancelled",
            );
            assert.isTrue(NodeFS.existsSync(checkout));
            return;
          }
          const { id: pauseId, source } = yield* assertReviewerEditHold(item, next.itemId);
          assert.strictEqual(source, "release");
          assert.strictEqual((yield* getItem(item.itemId)).releaseDecision, "approved");

          if (outcome === "delete" || outcome === "cancel") {
            if (outcome === "delete") yield* boards.deleteItem(item.itemId);
            else
              yield* boards.decideReviewerEdit({
                itemId: item.itemId,
                pauseId,
                decision: "cancel",
              });
            yield* scheduler.drain;
            assert.strictEqual((yield* getItem(next.itemId)).status, "working");
            const abandoned = Option.getOrThrow(yield* store.getRelease(release.releaseId));
            assert.strictEqual(abandoned.status, "cancelled");
            assert.deepEqual(abandoned.itemIds, [item.itemId]);
            assert.deepEqual(abandoned.itemTitles, [item.title]);
            assert.deepEqual(abandoned.memberOutcomes, [
              { itemId: item.itemId, status: outcome === "delete" ? "removed" : "cancelled" },
            ]);
            assert.strictEqual(NodeFS.existsSync(checkout), outcome !== "delete");
            if (outcome === "delete")
              assert.isTrue(Option.isNone(yield* store.getItem(item.itemId)));
            else {
              const cancelled = yield* getItem(item.itemId);
              assert.strictEqual(cancelled.attention?.kind, "reviewer-edit-cancelled");
              assert.strictEqual(cancelled.releaseDecision, null);
              assert.strictEqual(cancelled.releaseThreadId, null);
              assert.strictEqual((yield* boards.retryItem(item.itemId, "front")).status, "queued");
            }
            return;
          }

          const ref = { itemId: item.itemId, pauseId };
          let { checkoutToken } = yield* boards.inspectReviewerEdit(ref);
          if (outcome === "changed-after-inspection") {
            NodeFS.writeFileSync(NodePath.join(checkout, "app.txt"), "unseen tracked edit\n");
            NodeFS.writeFileSync(NodePath.join(checkout, "audit.txt"), "unseen untracked edit\n");
            const stale = yield* Effect.result(
              boards.decideReviewerEdit({ ...ref, decision: "resume", checkoutToken }),
            );
            assert.strictEqual(stale._tag, "Failure");
            if (stale._tag === "Failure")
              assert.strictEqual(stale.failure._tag, "VibeReviewerEditStaleError");
            yield* assertReviewerEditHold(item, next.itemId);
            assert.strictEqual(gitOutput(world.workspaceRoot, "show", "main:app.txt"), "base");
            assert.notStrictEqual(
              runGit(world.workspaceRoot, ["show", "main:audit.txt"]).exitCode,
              0,
            );
            const fresh = yield* boards.inspectReviewerEdit(ref);
            assert.notEqual(fresh.checkoutToken, checkoutToken);
            assert.include(fresh.diff, "+unseen untracked edit");
            checkoutToken = fresh.checkoutToken;
          }
          const resumed = yield* boards.decideReviewerEdit({
            ...ref,
            decision: "resume",
            checkoutToken,
          });
          assert.strictEqual(resumed.status, "merging");
          assert.strictEqual(resumed.releaseVersion, "v1.2.3");
          if (outcome === "changed-after-resume") {
            NodeFS.writeFileSync(
              NodePath.join(checkout, "audit.txt"),
              "untracked file changed again\n",
            );
          }
          if (outcome === "target-moved") {
            gitOutput(
              world.workspaceRoot,
              "commit",
              "--allow-empty",
              "-m",
              "Advance target during audit",
            );
          }
          const hook = NodePath.join(world.workspaceRoot, ".git", "hooks", "pre-commit");
          if (outcome === "commit-fails" || outcome === "commit-fails-requeue") {
            NodeFS.writeFileSync(
              hook,
              "#!/bin/sh\necho 'fixture hook rejected this commit' >&2\nexit 1\n",
              { mode: 0o755 },
            );
          }
          yield* scheduler.drain;
          const after = yield* getItem(item.itemId);
          if (outcome === "changed-after-resume") {
            assert.strictEqual(after.attention?.kind, "reviewer-edited");
            assert.notEqual(after.attention?.reviewerEditPause?.id, pauseId);
            assert.strictEqual((yield* getItem(next.itemId)).status, "queued");
            assert.strictEqual(gitOutput(world.workspaceRoot, "show", "main:app.txt"), "base");
          } else if (outcome === "target-moved") {
            assert.strictEqual(after.status, "merging");
            assert.strictEqual(after.releaseDecision, null);
            yield* scheduler.drain;
            const fresh = yield* getItem(item.itemId);
            assert.ok(fresh.releasePromptMessageId && fresh.releaseThreadId);
            assert.notEqual(fresh.releasePromptMessageId, auditing.releasePromptMessageId);
            gitOutput(
              world.workspaceRoot,
              "commit",
              "--allow-empty",
              "-m",
              "Move target during fresh audit",
            );
            const newestTarget = gitOutput(world.workspaceRoot, "rev-parse", "main");
            yield* boards.submitReleaseDecision({
              threadId: fresh.releaseThreadId,
              verdict: "approve",
              summary: "Approved.",
            });
            yield* scheduler.drain;
            assert.strictEqual((yield* getItem(item.itemId)).status, "done");
            assert.notEqual(gitOutput(world.workspaceRoot, "rev-parse", "main"), newestTarget);
            assert.strictEqual(
              gitOutput(world.workspaceRoot, "show", "main:audit.txt"),
              "untracked audit change",
            );
          } else if (outcome === "commit-fails-requeue") {
            assert.strictEqual(after.attention?.kind, "release-commit-blocked");
            assert.strictEqual((yield* getItem(next.itemId)).status, "queued");
            const requeued = yield* boards.retryItem(item.itemId, "end");
            assert.strictEqual(requeued.status, "queued");
            assert.strictEqual(requeued.mergePriority, false);
            assert.strictEqual(requeued.releaseThreadId, null);
            assert.strictEqual(requeued.releaseApprovedAt, null);
            assert.strictEqual(requeued.releaseDecision, null);
            assert.strictEqual(requeued.releaseSummary, null);
            assert.strictEqual(requeued.releaseVersion, null);
            assert.isNull((yield* getItem(item.itemId)).submittedAt);
            const settledRelease = Option.getOrThrow(yield* store.getRelease(release.releaseId));
            assert.strictEqual(settledRelease.status, "cancelled");
            assert.deepEqual(settledRelease.memberOutcomes, [
              { itemId: item.itemId, status: "cancelled" },
            ]);
            yield* scheduler.drain;
            assert.strictEqual((yield* getItem(next.itemId)).status, "working");
            assert.strictEqual((yield* getItem(item.itemId)).status, "queued");
          } else if (outcome === "commit-fails") {
            assert.strictEqual(after.attention?.kind, "release-commit-blocked");
            assert.include(after.attention?.message ?? "", "fixture hook rejected this commit");
            assert.strictEqual(gitOutput(world.workspaceRoot, "show", "main:app.txt"), "base");
            assert.isTrue(NodeFS.existsSync(NodePath.join(checkout, "audit.txt")));
            assert.strictEqual((yield* getItem(next.itemId)).status, "queued");
            assert.lengthOf(yield* store.listActiveItems(), 0);
            const waiting = yield* getItem(next.itemId);
            yield* store.saveItem({ ...waiting, status: "working" });
            const busy = yield* Effect.result(boards.retryItem(item.itemId, "front"));
            assert.strictEqual(busy._tag, "Failure");
            assert.strictEqual(
              (yield* getItem(item.itemId)).attention?.kind,
              "release-commit-blocked",
            );
            assert.lengthOf(yield* store.listActiveItems(), 1);
            yield* store.saveItem(waiting);
            NodeFS.unlinkSync(hook);
            assert.strictEqual((yield* boards.retryItem(item.itemId, "front")).status, "merging");
            yield* scheduler.drain;
            assert.strictEqual((yield* getItem(item.itemId)).status, "done");
            assert.strictEqual(
              gitOutput(world.workspaceRoot, "show", "main:app.txt"),
              "staged and unstaged audit changes",
            );
            assert.strictEqual(
              gitOutput(world.workspaceRoot, "show", "main:audit.txt"),
              "untracked audit change",
            );
          } else {
            assert.strictEqual(after.status, "done", after.attention?.message);
            assert.isTrue(after.releaseAudit == null);
            assert.strictEqual(
              gitOutput(world.workspaceRoot, "show", "main:app.txt"),
              outcome === "changed-after-inspection"
                ? "unseen tracked edit"
                : "staged and unstaged audit changes",
            );
            assert.strictEqual(
              gitOutput(world.workspaceRoot, "show", "main:audit.txt"),
              outcome === "changed-after-inspection"
                ? "unseen untracked edit"
                : "untracked audit change",
            );
            const shipped = Option.getOrThrow(yield* store.getRelease(release.releaseId));
            assert.strictEqual(shipped.status, "shipped");
            assert.ok(after.mergedCommit);
            assert.deepEqual(shipped.landedCommits, [after.mergedCommit]);
          }
        }),
      ),
    );
  }

  it.effect(
    "pauses a Release Agent request_changes kickback on checkout edits and resumes into working preserving feedback",
    () =>
      withReviewerEditRepo((world) =>
        Effect.gen(function* () {
          const boards = yield* setUp;
          const scheduler = yield* VibeScheduler;
          yield* boards.updateBoard({
            projectId,
            maxConcurrentAgents: NonNegativeInt.make(1),
            releaseApproval: "manual",
          });
          const item = yield* startItem(world, "Kickback edit item");
          assert.ok(item.worktreePath);
          const checkout = item.worktreePath;
          NodeFS.writeFileSync(NodePath.join(checkout, "app.txt"), "builder changes\n");
          const review = yield* handInAndOpenReview(world, item.itemId);
          yield* gradeAndSettle(world, review, passingGrades);
          yield* boards.shipRelease({ projectId });
          yield* scheduler.drain;
          const auditing = yield* getItem(item.itemId);
          assert.ok(auditing.releaseThreadId);
          const next = yield* boards.createItem({
            projectId,
            title: "Waiting item",
            description: "Should stay queued.",
          });
          NodeFS.writeFileSync(NodePath.join(checkout, "app.txt"), "release agent edit\n");
          yield* boards.submitReleaseDecision({
            threadId: auditing.releaseThreadId,
            verdict: "request_changes",
            summary: "Fix regression.",
            issues: "Restore API compatibility.",
          });
          yield* scheduler.drain;
          const { id: pauseId, source } = yield* assertReviewerEditHold(auditing, next.itemId);
          assert.strictEqual(source, "release");
          const paused = yield* getItem(item.itemId);
          assert.strictEqual(paused.releaseDecision, "changes-requested");
          assert.include(paused.promptText ?? "", "Restore API compatibility.");

          const inspection = yield* boards.inspectReviewerEdit({ itemId: item.itemId, pauseId });
          yield* boards.decideReviewerEdit({
            itemId: item.itemId,
            pauseId,
            decision: "resume",
            checkoutToken: inspection.checkoutToken,
          });
          yield* scheduler.drain;
          const resumed = yield* getItem(item.itemId);
          assert.strictEqual(resumed.status, "working");
          assert.include(resumed.promptText ?? "", "Restore API compatibility.");
          assert.isTrue(resumed.reviewAcknowledgment == null);
          assert.isNull(resumed.releaseThreadId);
          assert.isNull(resumed.releaseDecision);
          assert.isNull(resumed.releaseWorkspaceFingerprint);
          assert.isTrue(resumed.releaseAudit == null);
          assert.strictEqual((yield* getItem(next.itemId)).status, "queued");

          // A subsequent review round that re-pauses in verifyRevisionCheckout must stay
          // source="review" with the review diff baseline (never misclassified as source="release").
          const secondReview = yield* handInAndOpenReview(world, item.itemId);
          NodeFS.writeFileSync(NodePath.join(checkout, "app.txt"), "reviewer edit round 2\n");
          yield* gradeAndSettle(world, secondReview, failingGrades);
          const secondPause = yield* assertReviewerEditHold(resumed, next.itemId);
          assert.strictEqual(secondPause.source, "review");
          const reviewInspection = yield* boards.inspectReviewerEdit({
            itemId: item.itemId,
            pauseId: secondPause.id,
          });
          assert.strictEqual(reviewInspection.against, "check-start");
          yield* boards.decideReviewerEdit({
            itemId: item.itemId,
            pauseId: secondPause.id,
            decision: "resume",
            checkoutToken: reviewInspection.checkoutToken,
          });
          NodeFS.writeFileSync(
            NodePath.join(checkout, "app.txt"),
            "post-resume edit before builder dispatch\n",
          );
          yield* scheduler.drain;
          const repaused = yield* getItem(item.itemId);
          assert.strictEqual(repaused.status, "needs-you");
          assert.strictEqual(repaused.attention?.kind, "reviewer-edited");
          assert.strictEqual(repaused.attention?.reviewerEditPause?.source, "review");
          const repauseInspection = yield* boards.inspectReviewerEdit({
            itemId: item.itemId,
            pauseId: repaused.attention!.reviewerEditPause!.id,
          });
          assert.strictEqual(repauseInspection.against, "check-start");
          assert.include(repauseInspection.diff, "post-resume edit before builder dispatch");
        }),
      ),
  );

  it.effect(
    "pauses a Release Agent audit that settles without a decision after edits and commits acknowledged changes on resume",
    () =>
      withReviewerEditRepo((world) =>
        Effect.gen(function* () {
          const boards = yield* setUp;
          const scheduler = yield* VibeScheduler;
          yield* boards.updateBoard({
            projectId,
            maxConcurrentAgents: NonNegativeInt.make(1),
            releaseApproval: "manual",
          });
          const item = yield* startItem(world, "Interrupted audit item");
          assert.ok(item.worktreePath);
          const checkout = item.worktreePath;
          NodeFS.writeFileSync(NodePath.join(checkout, "app.txt"), "builder changes\n");
          const review = yield* handInAndOpenReview(world, item.itemId);
          yield* gradeAndSettle(world, review, passingGrades);
          yield* boards.shipRelease({ projectId });
          yield* scheduler.drain;
          const auditing = yield* getItem(item.itemId);
          assert.ok(auditing.releaseThreadId);
          const next = yield* boards.createItem({
            projectId,
            title: "Waiting item",
            description: "Should stay queued.",
          });
          NodeFS.writeFileSync(NodePath.join(checkout, "audit-no-decision.txt"), "edited\n");
          assert.ok(auditing.releasePromptMessageId);
          yield* settleTurn(world, {
            threadId: auditing.releaseThreadId,
            messageId: auditing.releasePromptMessageId,
            state: "interrupted",
          });
          yield* drainSettled;
          const { id: pauseId, source } = yield* assertReviewerEditHold(auditing, next.itemId);
          assert.strictEqual(source, "release");
          assert.isNull((yield* getItem(item.itemId)).releaseDecision);

          const inspection = yield* boards.inspectReviewerEdit({ itemId: item.itemId, pauseId });
          yield* boards.decideReviewerEdit({
            itemId: item.itemId,
            pauseId,
            decision: "resume",
            checkoutToken: inspection.checkoutToken,
          });
          yield* scheduler.drain;
          const restarted = yield* getItem(item.itemId);
          assert.strictEqual(restarted.status, "merging");
          assert.ok(restarted.releasePromptMessageId);
          assert.notEqual(restarted.releasePromptMessageId, auditing.releasePromptMessageId);
          assert.strictEqual(gitOutput(checkout, "show", "HEAD:audit-no-decision.txt"), "edited");
          assert.strictEqual((yield* getItem(next.itemId)).status, "queued");
        }),
      ),
  );

  for (const missingMember of [false, true])
    it.effect(
      missingMember
        ? "settles a cancelled release when another member is missing"
        : "cancels one release item and ships the remaining batch members",
      () =>
        withReviewerEditRepo((world) =>
          Effect.gen(function* () {
            const boards = yield* setUp;
            const scheduler = yield* VibeScheduler;
            const store = yield* VibeStore;
            yield* boards.updateBoard({
              projectId,
              maxConcurrentAgents: NonNegativeInt.make(1),
              releaseApproval: "manual",
              reuseChats: false,
            });
            const first = yield* startItem(world, "First release item");
            assert.ok(first.worktreePath);
            NodeFS.writeFileSync(NodePath.join(first.worktreePath, "first.txt"), "first item\n");
            yield* gradeAndSettle(
              world,
              yield* handInAndOpenReview(world, first.itemId),
              passingGrades,
            );
            const second = yield* startItem(world, "Second release item");
            assert.ok(second.worktreePath);
            NodeFS.writeFileSync(NodePath.join(second.worktreePath, "second.txt"), "second item\n");
            yield* gradeAndSettle(
              world,
              yield* handInAndOpenReview(world, second.itemId),
              passingGrades,
            );
            const { releaseId } = yield* boards.shipRelease({ projectId });
            yield* scheduler.drain;

            const auditing = yield* getItem(first.itemId);
            assert.ok(auditing.releaseThreadId);
            NodeFS.writeFileSync(NodePath.join(first.worktreePath, "first.txt"), "audit edit\n");
            yield* boards.submitReleaseDecision({
              threadId: auditing.releaseThreadId,
              verdict: "approve",
              summary: "Approved.",
            });
            yield* scheduler.drain;
            const pauseId = (yield* getItem(first.itemId)).attention?.reviewerEditPause?.id;
            assert.ok(pauseId, (yield* getItem(first.itemId)).attention?.message);
            if (missingMember) yield* store.deleteItem(second.itemId);
            yield* boards.decideReviewerEdit({ itemId: first.itemId, pauseId, decision: "cancel" });
            const shipping = Option.getOrThrow(yield* store.getRelease(releaseId));
            assert.deepEqual(shipping.itemIds, [first.itemId, second.itemId]);
            assert.deepEqual(shipping.itemTitles, ["First release item", "Second release item"]);
            if (missingMember) {
              assert.strictEqual(shipping.status, "cancelled");
              assert.deepEqual(shipping.memberOutcomes, [
                { itemId: first.itemId, status: "cancelled" },
                { itemId: second.itemId, status: "removed" },
              ]);
              return;
            }
            assert.strictEqual(shipping.status, "shipping");
            assert.deepEqual(shipping.memberOutcomes, [
              { itemId: first.itemId, status: "cancelled" },
            ]);

            const secondAudit = yield* getItem(second.itemId);
            assert.ok(secondAudit.releaseThreadId);
            yield* boards.submitReleaseDecision({
              threadId: secondAudit.releaseThreadId,
              verdict: "approve",
              summary: "Approved.",
            });
            yield* scheduler.drain;
            const landed = yield* getItem(second.itemId);
            assert.ok(landed.mergedCommit);
            const shipped = Option.getOrThrow(yield* store.getRelease(releaseId));
            assert.strictEqual(shipped.status, "shipped");
            assert.deepEqual(shipped.landedCommits, [landed.mergedCommit]);
            assert.strictEqual(
              gitOutput(world.workspaceRoot, "show", "main:second.txt"),
              "second item",
            );
            assert.strictEqual(
              runGit(world.workspaceRoot, ["show", "main:first.txt"]).exitCode,
              128,
            );
          }),
        ),
    );
});

describe("release gate after the release-prep merge", () => {
  const fallbackModel: ModelSelection = {
    instanceId: ProviderInstanceId.make("provider-b"),
    model: "gemini-4-neon",
  };
  const advanceMain = (world: World, file: string) => {
    NodeFS.writeFileSync(NodePath.join(world.workspaceRoot, file), `${file} landed\n`);
    gitOutput(world.workspaceRoot, "add", "--all");
    gitOutput(world.workspaceRoot, "commit", "--message", `main: ${file}`);
  };
  const isMergeCommit = (checkout: string) =>
    gitOutput(checkout, "rev-list", "--parents", "-n", "1", "HEAD").split(" ").length === 3;
  const builderTurns = (world: World, threadId: ThreadId | null) =>
    turnStarts(world).filter((command) => command.threadId === threadId).length;

  /** Builds and passes an item, then lets `main` move so review has a real merge to prepare. */
  const passReview = Effect.fn("test.passReview")(function* (world: World) {
    const item = yield* startItem(world, "Release-prep merge item");
    assert.ok(item.worktreePath);
    NodeFS.writeFileSync(NodePath.join(item.worktreePath, "feature.txt"), "reviewed work\n");
    const review = yield* handInAndOpenReview(world, item.itemId);
    advanceMain(world, "main.txt");
    yield* gradeAndSettle(world, review, passingGrades);
    return { item, worktree: item.worktreePath, review };
  });

  /** Runs the scheduler until the Release Agent audit holds a prompt on the prepared merge. */
  const auditPrepared = Effect.fn("test.auditPrepared")(function* (
    itemId: VibeItemId,
    worktree: string,
  ) {
    const scheduler = yield* VibeScheduler;
    yield* scheduler.drain;
    yield* scheduler.drain;
    const auditing = yield* getItem(itemId);
    assert.strictEqual(auditing.status, "merging", auditing.attention?.message);
    assert.ok(auditing.releaseThreadId && auditing.releasePromptMessageId);
    assert.isTrue(isMergeCommit(worktree), "release prep merged main into the worktree");
    return auditing;
  });

  /** Approves the current audit and lands the item on main. */
  const approveAndLand = Effect.fn("test.approveAndLand")(function* (
    world: World,
    itemId: VibeItemId,
  ) {
    const boards = yield* VibeBoards;
    const scheduler = yield* VibeScheduler;
    const auditing = yield* getItem(itemId);
    assert.strictEqual(auditing.status, "merging", auditing.attention?.message);
    assert.ok(auditing.releaseThreadId);
    yield* boards.submitReleaseDecision({
      threadId: auditing.releaseThreadId,
      verdict: "approve",
      summary: "Release approved.",
    });
    yield* scheduler.drain;
    const done = yield* getItem(itemId);
    assert.strictEqual(done.status, "done", done.attention?.message);
    assert.strictEqual(gitOutput(world.workspaceRoot, "rev-parse", "main"), done.mergedCommit);
    return done;
  });

  /** The Release Agent hits a usage limit and the owner switches its model. */
  const pauseOnUsageAndSwitchModel = Effect.fn("test.pauseOnUsageAndSwitchModel")(function* (
    world: World,
    itemId: VibeItemId,
  ) {
    const boards = yield* VibeBoards;
    const auditing = yield* getItem(itemId);
    assert.ok(auditing.releaseThreadId && auditing.releasePromptMessageId);
    yield* settleTurn(world, {
      threadId: auditing.releaseThreadId,
      messageId: auditing.releasePromptMessageId,
      state: "error",
      lastError: "You've hit your usage limit. Resets at 5pm.",
    });
    yield* drainSettled;
    const paused = yield* getItem(itemId);
    assert.strictEqual(paused.attention?.kind, "usage-limit");
    assert.match(paused.attention?.message ?? "", /^Merge Agent paused/u);
    yield* boards.updateBoard({ projectId, releaseModelSelection: fallbackModel });
    const revived = yield* getItem(itemId);
    assert.strictEqual(revived.status, "merging");
    assert.isNull(revived.releaseThreadId, "the audit restarts from admission");
    assert.isNull(revived.releaseAudit ?? null);
  });

  /** Puts the item where the previous release gate left it: paused, its passing round invalidated. */
  const legacyPause = Effect.fn("test.legacyPause")(function* (itemId: VibeItemId) {
    const store = yield* VibeStore;
    const current = yield* getItem(itemId);
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* store.saveItem({
      ...current,
      status: "needs-you",
      releaseThreadId: null,
      releaseDecision: null,
      releasePromptMessageId: null,
      releasePromptDispatchedAt: null,
      releasePromptAttempts: NonNegativeInt.make(0),
      releaseWorkspaceFingerprint: null,
      releaseAudit: null,
      reviewInvalidatedThroughRound: NonNegativeInt.make(current.reviewRound),
      attention: {
        kind: "merge-blocked",
        message: "Retest before release. The checkout no longer matches the reviewed revision",
        at: now,
      },
      updatedAt: now,
    });
  });

  it.effect("C1: a model change after the release-prep merge re-audits instead of pausing", () =>
    withReviewerEditRepo((world) =>
      Effect.gen(function* () {
        yield* setUp;
        const scheduler = yield* VibeScheduler;
        const { item, worktree } = yield* passReview(world);
        const first = yield* auditPrepared(item.itemId, worktree);
        yield* pauseOnUsageAndSwitchModel(world, item.itemId);

        yield* scheduler.drain;
        yield* scheduler.drain;
        const reaudit = yield* getItem(item.itemId);
        assert.strictEqual(reaudit.status, "merging", reaudit.attention?.message);
        assert.isNull(reaudit.attention);
        assert.ok(reaudit.releasePromptMessageId);
        assert.notStrictEqual(reaudit.releasePromptMessageId, first.releasePromptMessageId);
        assert.isNull(reaudit.reviewInvalidatedThroughRound ?? null, "the passing review stands");

        const done = yield* approveAndLand(world, item.itemId);
        assert.strictEqual(
          gitOutput(world.workspaceRoot, "show", `${done.mergedCommit}:feature.txt`),
          "reviewed work",
        );
      }),
    ),
  );

  it.effect("C2: Retry on an item the old gate paused lands without a new Builder round", () =>
    withReviewerEditRepo((world) =>
      Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        const { item, worktree } = yield* passReview(world);
        yield* auditPrepared(item.itemId, worktree);
        yield* legacyPause(item.itemId);
        const builderTurnsBefore = builderTurns(world, item.workerThreadId);

        const retried = yield* boards.retryItem(item.itemId, "front");
        assert.strictEqual(retried.status, "merging");
        yield* scheduler.drain;
        yield* scheduler.drain;
        const reaudit = yield* getItem(item.itemId);
        assert.strictEqual(reaudit.status, "merging", reaudit.attention?.message);
        assert.ok(reaudit.releaseThreadId);

        yield* approveAndLand(world, item.itemId);
        assert.strictEqual(builderTurns(world, item.workerThreadId), builderTurnsBefore);
      }),
    ),
  );

  it.effect("C3: Accept as-is on an item the old gate paused lands it without pausing again", () =>
    withReviewerEditRepo((world) =>
      Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        const { item, worktree } = yield* passReview(world);
        yield* auditPrepared(item.itemId, worktree);
        yield* legacyPause(item.itemId);

        // The passing round is invalidated, so clients accept the checkout without a reviewId.
        const accepted = yield* boards.acceptItem({ itemId: item.itemId });
        assert.strictEqual(accepted.status, "merging");
        yield* scheduler.drain;
        yield* scheduler.drain;
        const next = yield* getItem(item.itemId);
        assert.notStrictEqual(next.status, "needs-you", next.attention?.message);
        if (next.status !== "done") yield* approveAndLand(world, item.itemId);
        assert.strictEqual((yield* getItem(item.itemId)).status, "done");
      }),
    ),
  );

  for (const releaseApproval of ["auto", "manual"] as const) {
    it.effect(
      `C3/C4: a real edit after review pauses with a way out, and Accept as-is ships it (${releaseApproval})`,
      () =>
        withReviewerEditRepo((world) =>
          Effect.gen(function* () {
            const boards = yield* setUp;
            const scheduler = yield* VibeScheduler;
            yield* boards.updateBoard({ projectId, releaseApproval });
            const { item, worktree } = yield* passReview(world);
            if (releaseApproval === "manual") {
              assert.strictEqual((yield* getItem(item.itemId)).status, "ready-to-release");
              // Shipping a passed item from Release is not an override: the edit still stops it.
              NodeFS.writeFileSync(NodePath.join(worktree, "feature.txt"), "edited after review\n");
              yield* boards.shipRelease({ projectId });
              yield* scheduler.drain;
            } else {
              yield* auditPrepared(item.itemId, worktree);
              yield* pauseOnUsageAndSwitchModel(world, item.itemId);
              // An edit on top of the release-prep merge is still an edit.
              NodeFS.writeFileSync(NodePath.join(worktree, "stray.txt"), "untracked edit\n");
              yield* scheduler.drain;
            }
            const paused = yield* getItem(item.itemId);
            assert.strictEqual(paused.status, "needs-you");
            assert.strictEqual(paused.attention?.kind, "merge-blocked");
            assert.strictEqual(paused.attention?.message, VIBE_CHECKOUT_CHANGED_AFTER_REVIEW);
            assert.include(paused.attention?.message ?? "", "Move to end of queue");
            assert.include(paused.attention?.message ?? "", "Accept as Staged");

            // Retry cannot clear it while the edit is still there.
            yield* boards.retryItem(item.itemId, "front");
            yield* scheduler.drain;
            assert.strictEqual(
              (yield* getItem(item.itemId)).attention?.message,
              VIBE_CHECKOUT_CHANGED_AFTER_REVIEW,
            );

            // Accept as Staged ships exactly the checkout the owner accepted.
            const accepted = yield* boards.acceptItem({ itemId: item.itemId });
            if (releaseApproval === "manual") {
              assert.strictEqual(accepted.status, "ready-to-release");
              yield* boards.shipRelease({ projectId });
            }
            yield* scheduler.drain;
            yield* scheduler.drain;
            const next = yield* getItem(item.itemId);
            assert.notStrictEqual(next.status, "needs-you", next.attention?.message);
            const done = next.status === "done" ? next : yield* approveAndLand(world, item.itemId);
            const shipped =
              releaseApproval === "manual"
                ? gitOutput(world.workspaceRoot, "show", `${done.mergedCommit}:feature.txt`)
                : gitOutput(world.workspaceRoot, "show", `${done.mergedCommit}:stray.txt`);
            assert.strictEqual(
              shipped,
              releaseApproval === "manual" ? "edited after review" : "untracked edit",
            );
          }),
        ),
    );
  }

  for (const releaseApproval of ["auto", "manual"] as const) {
    it.effect(
      `C4: Accept as-is covers only the accepted checkout, not a later edit (${releaseApproval})`,
      () =>
        withReviewerEditRepo((world) =>
          Effect.gen(function* () {
            const boards = yield* setUp;
            const scheduler = yield* VibeScheduler;
            yield* boards.updateBoard({ projectId, releaseApproval });
            const { item, worktree } = yield* passReview(world);
            const edited = NodePath.join(worktree, "feature.txt");
            if (releaseApproval === "manual") {
              NodeFS.writeFileSync(edited, "edited after review\n");
              yield* boards.shipRelease({ projectId });
            } else {
              yield* auditPrepared(item.itemId, worktree);
              yield* pauseOnUsageAndSwitchModel(world, item.itemId);
              NodeFS.writeFileSync(edited, "edited after review\n");
            }
            yield* scheduler.drain;
            assert.strictEqual(
              (yield* getItem(item.itemId)).attention?.message,
              VIBE_CHECKOUT_CHANGED_AFTER_REVIEW,
            );

            yield* boards.acceptItem({ itemId: item.itemId });
            assert.ok((yield* getItem(item.itemId)).ownerAcceptedFingerprint);
            // A change after the owner accepted is neither reviewed nor accepted.
            NodeFS.writeFileSync(edited, "edited after acceptance\n");
            if (releaseApproval === "manual") yield* boards.shipRelease({ projectId });
            yield* scheduler.drain;
            const paused = yield* getItem(item.itemId);
            assert.strictEqual(paused.status, "needs-you");
            assert.strictEqual(paused.attention?.message, VIBE_CHECKOUT_CHANGED_AFTER_REVIEW);

            // Retry merge keeps the acceptance but still refuses the unaccepted edit.
            yield* boards.retryItem(item.itemId, "front");
            yield* scheduler.drain;
            assert.strictEqual(
              (yield* getItem(item.itemId)).attention?.message,
              VIBE_CHECKOUT_CHANGED_AFTER_REVIEW,
            );
            assert.strictEqual(
              gitOutput(world.workspaceRoot, "ls-tree", "--name-only", "main", "feature.txt"),
              "",
              "nothing from the item reached main",
            );
          }),
        ),
    );
  }

  it.effect("C4: reverting the edit lets Retry continue, and requeue sends it to the Builder", () =>
    withReviewerEditRepo((world) =>
      Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        yield* boards.updateBoard({ projectId, releaseApproval: "manual" });
        const { item, worktree } = yield* passReview(world);
        const edited = NodePath.join(worktree, "feature.txt");
        NodeFS.writeFileSync(edited, "edited after review\n");
        yield* boards.shipRelease({ projectId });
        yield* scheduler.drain;
        assert.strictEqual(
          (yield* getItem(item.itemId)).attention?.message,
          VIBE_CHECKOUT_CHANGED_AFTER_REVIEW,
        );

        NodeFS.writeFileSync(edited, "reviewed work\n");
        yield* boards.retryItem(item.itemId, "front");
        yield* scheduler.drain;
        yield* scheduler.drain;
        const resumed = yield* getItem(item.itemId);
        assert.strictEqual(resumed.status, "merging", resumed.attention?.message);
        assert.ok(resumed.releaseThreadId, "the release audit started");

        // The same pause, then Move to end of queue: back to the Builder.
        yield* pauseOnUsageAndSwitchModel(world, item.itemId);
        NodeFS.writeFileSync(edited, "edited again\n");
        yield* scheduler.drain;
        assert.strictEqual(
          (yield* getItem(item.itemId)).attention?.message,
          VIBE_CHECKOUT_CHANGED_AFTER_REVIEW,
        );
        assert.strictEqual((yield* boards.retryItem(item.itemId, "end")).status, "queued");
        const requeued = yield* getItem(item.itemId);
        assert.isNull(requeued.releaseApprovedAt);
        assert.include(requeued.resumeNote ?? "", "changed after the passing review");
      }),
    ),
  );

  for (const path of ["approved audit", "Accept as-is"] as const) {
    it.effect(`a fast round's item lands through the release-prep gate (${path})`, () =>
      withReviewerEditRepo((world) =>
        Effect.gen(function* () {
          const boards = yield* setUp;
          const scheduler = yield* VibeScheduler;
          yield* boards.updateBoard({ projectId, fastMode: true });
          const { item, worktree, review } = yield* passReview(world);
          assert.isTrue(review.fastMode, "the passing round was a fast round");
          yield* auditPrepared(item.itemId, worktree);
          if (path === "Accept as-is") {
            yield* legacyPause(item.itemId);
            const accepted = yield* boards.acceptItem({ itemId: item.itemId });
            assert.strictEqual(accepted.status, "merging");
            yield* scheduler.drain;
            yield* scheduler.drain;
            const next = yield* getItem(item.itemId);
            assert.notStrictEqual(next.status, "needs-you", next.attention?.message);
            if (next.status !== "done") yield* approveAndLand(world, item.itemId);
          } else {
            yield* approveAndLand(world, item.itemId);
          }
          const done = yield* getItem(item.itemId);
          assert.strictEqual(done.status, "done", done.attention?.message);
          assert.strictEqual(
            gitOutput(world.workspaceRoot, "show", `${done.mergedCommit}:feature.txt`),
            "reviewed work",
          );
        }),
      ),
    );
  }
});
